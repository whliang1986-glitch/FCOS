"""FCOS 命令行入口（本地开发、配置校验与 v2.1 量化 Shadow 运维统一入口）。"""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from typing import Annotated, Literal

import typer
from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import Session, sessionmaker

import domain.models.governance  # noqa: F401
import domain.models.ingestion  # noqa: F401
import domain.models.intelligence  # noqa: F401
import domain.models.market_forecast  # noqa: F401
import domain.models.universe  # noqa: F401
from app.bridge_exporter import export_fcos_state_to_bridge, sync_qts_bars_to_fcos
from app.config_service import ConfigService, QuantExperimentsConfig
from app.disaster_recovery import (
    get_dr_schema_blueprint,
    provision_notion_dr_databases,
    run_obsidian_dr_selftest,
    sync_notion_dr,
    sync_obsidian_dr_vault,
)
from app.portable_migration import (
    AiTerminalStore,
    export_portable_migration_bundle,
    import_portable_migration_bundle,
)
from app.settings import settings
from app.worker_runner import WorkerRunner, enqueue_premarket_jobs
from domain.models.governance import ConfigVersion
from domain.models.market_forecast import Evaluation, MarketObservation, Outcome, Prediction
from domain.models.universe import Security
from evals.run_eval import evaluate_predictions, load_golden_dataset, load_predictions
from forecast.calibration import run_purged_calibration_experiment
from forecast.evaluation_protocol import (
    LabeledForecastSample,
    check_calibration_readiness,
)
from importers.graph_seed import import_seed_graph
from importers.universe_importer import commit_universe_import
from infra.backup import (
    PgDumpConfig,
    export_logical_snapshot,
    restore_logical_snapshot,
    run_pg_dump,
    verify_restore_integrity,
)
from pipeline.orchestrator import build_universe_context_prompt
from pipeline.spread_dynamics import PricePoint, estimate_spread_dynamics

DEFAULT_CONFIG_PATH = (
    Path(__file__).resolve().parent.parent / "configs" / "default" / "fcos_default.yaml"
)
DEFAULT_GOLDEN_PATH = Path(__file__).resolve().parent.parent / "evals" / "golden_50.jsonl"

app = typer.Typer(name="fcos", help="FCOS 金融认知操作系统 CLI")
quant_app = typer.Typer(help="v2.1 量化 Shadow 观测、价差平稳性检验与校准门控诊断")
config_app = typer.Typer(help="配置中心强类型校验与版本治理")
worker_app = typer.Typer(help="任务队列 Worker 消费与盘前调度入队")
eval_app = typer.Typer(help="Golden Seed 50 分类与锚点回归评测")
backup_app = typer.Typer(help="跨平台数据库快照备份、恢复与完整性校验")
bridge_app = typer.Typer(help="FCOS Python 后端 ↔ QTS 双向只读桥接与行情回流")
data_app = typer.Typer(help="统一内嵌数据中心与无凭据跨设备完整迁移")
dr_app = typer.Typer(help="可选第三方容灾备份（Obsidian / Notion）与标准建库")
app.add_typer(quant_app, name="quant")
app.add_typer(config_app, name="config")
app.add_typer(worker_app, name="worker")
app.add_typer(eval_app, name="eval")
app.add_typer(backup_app, name="backup")
app.add_typer(bridge_app, name="bridge")
app.add_typer(data_app, name="data")
app.add_typer(dr_app, name="dr")


@contextmanager
def _open_session(db_url: str | None) -> Iterator[Session]:
    resolved_url = db_url or settings.effective_database_url
    if resolved_url.startswith("sqlite:///") and resolved_url != "sqlite:///:memory:":
        Path(resolved_url.removeprefix("sqlite:///")).parent.mkdir(parents=True, exist_ok=True)
    engine = create_engine(resolved_url, future=True)
    factory = sessionmaker(bind=engine, expire_on_commit=False)
    try:
        with factory() as session:
            yield session
    finally:
        engine.dispose()


@app.command()
def info() -> None:
    """显示当前本地运行环境与基础配置状态。"""
    typer.echo(f"FCOS Env      : {settings.env}")
    typer.echo(f"Timezone      : {settings.timezone}")
    db_masked = settings.database_url.split("@")[-1] if "@" in settings.database_url else "local"
    typer.echo(f"Database Host : {db_masked}")


@config_app.command("validate")
def config_validate(
    path: Annotated[
        Path,
        typer.Option("--path", "-p", help="待校验的 FCOS YAML 配置文件路径"),
    ] = DEFAULT_CONFIG_PATH,
) -> None:
    """按 Pydantic v2 根 Schema 严格校验 FCOS YAML 配置文件。"""
    cfg = ConfigService.load_yaml(path)
    q = cfg.quant_experiments
    typer.echo(f"Config OK     : {path}")
    typer.echo(f"Version       : {cfg.version}")
    typer.echo(f"Shadow Mode   : {q.shadow_mode_enabled}")
    typer.echo(f"Beta Estimator: {q.beta_estimator} (min_obs={q.beta_min_observations})")
    typer.echo(
        f"Calibration   : min_ess={q.calibration_min_ess}, "
        f"min_total={q.calibration_min_total_samples}"
    )


@quant_app.command("shadow-status")
def quant_shadow_status(
    db_url: Annotated[
        str | None,
        typer.Option("--db-url", help="可选覆盖数据库连接串"),
    ] = None,
) -> None:
    """查看当前 Shadow 量化观测记录、Beta 灰度配置与校准器 ESS 就绪度。"""
    with _open_session(db_url) as db:
        active_cfg = db.scalar(
            select(ConfigVersion)
            .where(ConfigVersion.status == "active")
            .order_by(ConfigVersion.activated_at.desc(), ConfigVersion.id.desc())
            .limit(1)
        )
        quant_cfg = QuantExperimentsConfig()
        if active_cfg is not None and isinstance(active_cfg.payload, dict):
            raw_q = active_cfg.payload.get("quant_experiments")
            if isinstance(raw_q, dict):
                quant_cfg = QuantExperimentsConfig.model_validate(raw_q)

        shadow_cfg = db.scalar(
            select(ConfigVersion)
            .where(ConfigVersion.status == "shadow")
            .order_by(ConfigVersion.updated_at.desc(), ConfigVersion.id.desc())
            .limit(1)
        )

        settled_rows = db.execute(
            select(Prediction, Security.ticker, Outcome, Evaluation)
            .join(Security, Security.id == Prediction.security_id)
            .join(Outcome, Outcome.prediction_id == Prediction.id)
            .join(Evaluation, Evaluation.prediction_id == Prediction.id)
            .order_by(Prediction.observed_at.asc(), Prediction.id.asc())
        ).all()

        samples: list[LabeledForecastSample] = []
        for pred, ticker, outcome, ev in settled_rows:
            rdir = outcome.realized_direction
            norm_dir: Literal["up", "down", "flat"] = (
                "up" if rdir == "up" else ("down" if rdir == "down" else "flat")
            )
            regime_label = "normal"
            if isinstance(pred.feature_snapshot_json, dict):
                raw_reg = pred.feature_snapshot_json.get("vol_quantile_regime")
                if isinstance(raw_reg, str) and raw_reg:
                    regime_label = raw_reg
            samples.append(
                LabeledForecastSample(
                    sample_id=pred.prediction_key,
                    ticker=ticker,
                    as_of_time=pred.observed_at,
                    target_at=pred.target_at,
                    realized_direction=norm_dir,
                    is_hit=ev.is_hit,
                    raw_probability=max(0.0, min(1.0, float(pred.probability))),
                    realized_return=float(outcome.realized_return),
                    regime_label=regime_label,
                )
            )

        readiness = check_calibration_readiness(
            samples,
            min_ess=quant_cfg.calibration_min_ess,
            min_total_samples=quant_cfg.calibration_min_total_samples,
        )
        shadow_pred_count = int(
            db.scalar(
                select(func.count(Prediction.id)).where(Prediction.shadow_outputs_json.is_not(None))
            )
            or 0
        )

    typer.echo(f"Active Beta Estimator : {quant_cfg.beta_estimator}")
    typer.echo(
        f"Shadow Config Version : "
        f"{f'v{shadow_cfg.version}' if shadow_cfg is not None else 'none'}"
    )
    typer.echo(f"Shadow Snapshots      : {shadow_pred_count}")
    typer.echo(
        f"Calibration Readiness : {'READY' if readiness.is_ready else 'LOCKED'} "
        f"(total={readiness.total_samples}/{readiness.min_total_samples}, "
        f"ESS={readiness.effective_sample_size:.1f}/{readiness.min_ess})"
    )
    for blocker in readiness.blockers:
        typer.echo(f"  - Blocker: {blocker}")


@quant_app.command("spread-check")
def quant_spread_check(
    ticker_a: Annotated[str, typer.Argument(help="标的 A 代码（如 NVDA）")],
    ticker_b: Annotated[str, typer.Argument(help="标的 B 代码（如 TSM）")],
    lookback: Annotated[int, typer.Option("--lookback", help="历史回看交易日窗口")] = 120,
    db_url: Annotated[
        str | None,
        typer.Option("--db-url", help="可选覆盖数据库连接串"),
    ] = None,
) -> None:
    """检验两标的日频价差的协整平稳性与 OU 回归半衰期（严格防前视）。"""
    cutoff = datetime.now(UTC)
    norm_a = ticker_a.strip().upper()
    norm_b = ticker_b.strip().upper()

    with _open_session(db_url) as db:

        def _load(tkr: str) -> list[PricePoint]:
            rows = db.scalars(
                select(MarketObservation)
                .join(Security, Security.id == MarketObservation.security_id)
                .where(
                    func.upper(Security.ticker) == tkr,
                    MarketObservation.timeframe == "1d",
                    MarketObservation.observed_at <= cutoff,
                )
                .order_by(MarketObservation.effective_at.asc())
            ).all()
            return [
                PricePoint(
                    effective_date=row.effective_at.date(),
                    close_price=float(row.close_price),
                    observed_at=row.observed_at,
                )
                for row in rows
            ]

        result = estimate_spread_dynamics(
            ticker_a=norm_a,
            ticker_b=norm_b,
            series_a=_load(norm_a),
            series_b=_load(norm_b),
            as_of_time=cutoff,
            lookback_window=lookback,
        )

    typer.echo(result.model_dump_json(indent=2))


@worker_app.command("enqueue-premarket")
def worker_enqueue_premarket(
    force: Annotated[bool, typer.Option("--force", help="非交易日也强制入队")] = False,
    db_url: Annotated[
        str | None,
        typer.Option("--db-url", help="可选覆盖数据库连接串"),
    ] = None,
) -> None:
    """按 XNYS 交易日历幂等入队当日盘前校验与 Shadow 观测任务。"""
    with _open_session(db_url) as db:
        summary = enqueue_premarket_jobs(db, force=force)
        db.commit()
    typer.echo(summary.model_dump_json(indent=2))


@worker_app.command("run")
def worker_run(
    once: Annotated[bool, typer.Option("--once", help="仅执行单个消费周期后退出")] = True,
    worker_id: Annotated[
        str,
        typer.Option("--worker-id", help="Worker 实例标识"),
    ] = "fcos-worker-1",
    max_jobs: Annotated[int, typer.Option("--max-jobs", help="单周期最多消费任务数")] = 20,
    poll_seconds: Annotated[float, typer.Option("--poll-seconds", help="常驻模式轮询间隔秒")] = 5.0,
    db_url: Annotated[
        str | None,
        typer.Option("--db-url", help="可选覆盖数据库连接串"),
    ] = None,
) -> None:
    """启动 FCOS 任务队列消费 Worker（回收过期租约 + 领取并执行队列任务）。"""
    resolved_url = db_url or settings.database_url
    engine = create_engine(resolved_url, future=True)
    factory = sessionmaker(bind=engine, expire_on_commit=False)
    runner = WorkerRunner(worker_id=worker_id)

    try:
        if once:
            with factory() as db:
                summary = runner.run_once(db, max_jobs=max_jobs)
            typer.echo(summary.model_dump_json(indent=2))
            return

        runner.run_loop(factory, poll_interval_seconds=poll_seconds, max_jobs_per_cycle=max_jobs)
    finally:
        engine.dispose()


@app.command("init-seed")
def init_seed(
    db_url: Annotated[
        str | None,
        typer.Option("--db-url", help="可选覆盖数据库连接串"),
    ] = None,
) -> None:
    """幂等初始化 109 只种子资产宇宙与 T1 核心供应链关系图谱。"""
    with _open_session(db_url) as db:
        uni = commit_universe_import(db)
        graph = import_seed_graph(db)
        db.commit()
        ctx_preview = build_universe_context_prompt(db, limit=5)

    typer.echo(
        f"Universe OK   : {uni.universe_id} "
        f"(entities +{uni.entities_created}, securities +{uni.securities_created})"
    )
    typer.echo(
        f"Seed Graph OK : total={graph.total_seed_relations} "
        f"(created={graph.relations_created}, unchanged={graph.relations_unchanged})"
    )
    typer.echo(f"Context Head  :\n{ctx_preview}")


@quant_app.command("calibrate")
def quant_calibrate(
    min_ess: Annotated[int, typer.Option("--min-ess", help="最低有效样本量门槛")] = 120,
    min_total: Annotated[int, typer.Option("--min-total", help="最低总结算样本门槛")] = 150,
    db_url: Annotated[
        str | None,
        typer.Option("--db-url", help="可选覆盖数据库连接串"),
    ] = None,
) -> None:
    """运行受 ESS 门控的 Purged Walk-Forward 概率校准实验并输出报告。"""
    with _open_session(db_url) as db:
        settled_rows = db.execute(
            select(Prediction, Security.ticker, Outcome, Evaluation)
            .join(Security, Security.id == Prediction.security_id)
            .join(Outcome, Outcome.prediction_id == Prediction.id)
            .join(Evaluation, Evaluation.prediction_id == Prediction.id)
            .order_by(Prediction.observed_at.asc(), Prediction.id.asc())
        ).all()

        samples: list[LabeledForecastSample] = []
        for pred, ticker, outcome, ev in settled_rows:
            rdir = outcome.realized_direction
            norm_dir: Literal["up", "down", "flat"] = (
                "up" if rdir == "up" else ("down" if rdir == "down" else "flat")
            )
            regime_label = "normal"
            if isinstance(pred.feature_snapshot_json, dict):
                raw_reg = pred.feature_snapshot_json.get("vol_quantile_regime")
                if isinstance(raw_reg, str) and raw_reg:
                    regime_label = raw_reg
            samples.append(
                LabeledForecastSample(
                    sample_id=pred.prediction_key,
                    ticker=ticker,
                    as_of_time=pred.observed_at,
                    target_at=pred.target_at,
                    realized_direction=norm_dir,
                    is_hit=ev.is_hit,
                    raw_probability=max(0.0, min(1.0, float(pred.probability))),
                    realized_return=float(outcome.realized_return),
                    regime_label=regime_label,
                )
            )

    report = run_purged_calibration_experiment(
        samples,
        min_ess=min_ess,
        min_total_samples=min_total,
    )
    typer.echo(report.model_dump_json(indent=2))


@eval_app.command("golden")
def eval_golden(
    predictions: Annotated[
        Path,
        typer.Option("--predictions", "-p", help="待评估预测结果 JSONL 文件路径"),
    ],
    golden: Annotated[
        Path,
        typer.Option("--golden", "-g", help="Golden Seed 50 JSONL 数据集路径"),
    ] = DEFAULT_GOLDEN_PATH,
) -> None:
    """运行 Golden Seed 50 分类与段落锚点回归评测。"""
    goldens = load_golden_dataset(golden)
    preds = load_predictions(predictions)
    report = evaluate_predictions(goldens, preds)
    typer.echo(report.model_dump_json(indent=2))
    if not report.passed:
        raise typer.Exit(code=1)


@backup_app.command("snapshot")
def backup_snapshot(
    output: Annotated[Path, typer.Option("--output", "-o", help="逻辑 JSON 快照输出路径")],
    db_url: Annotated[
        str | None,
        typer.Option("--db-url", help="可选覆盖数据库连接串"),
    ] = None,
) -> None:
    """导出全库 33 张表的拓扑有序逻辑 JSON 快照与 SHA-256 校验清单。"""
    with _open_session(db_url) as db:
        manifest = export_logical_snapshot(db, output)
    typer.echo(manifest.model_dump_json(indent=2))


@backup_app.command("restore")
def backup_restore(
    input_path: Annotated[Path, typer.Option("--input", "-i", help="逻辑 JSON 快照输入路径")],
    db_url: Annotated[
        str | None,
        typer.Option("--db-url", help="可选覆盖数据库连接串"),
    ] = None,
) -> None:
    """将逻辑 JSON 快照校验 SHA-256 后按外键拓扑顺序恢复到目标库。"""
    with _open_session(db_url) as db:
        result = restore_logical_snapshot(db, input_path)
        db.commit()
    typer.echo(result.model_dump_json(indent=2))


@backup_app.command("verify")
def backup_verify(
    db_url: Annotated[
        str | None,
        typer.Option("--db-url", help="可选覆盖数据库连接串"),
    ] = None,
) -> None:
    """校验全部 33 张核心表存在性、外键完整性及历史 Prediction 只读可读性。"""
    with _open_session(db_url) as db:
        report = verify_restore_integrity(db)
    typer.echo(report.model_dump_json(indent=2))
    if not report.passed:
        raise typer.Exit(code=1)


@backup_app.command("pg-dump")
def backup_pg_dump(
    output: Annotated[Path, typer.Option("--output", "-o", help="pg_dump 备份文件输出路径")],
    db_url: Annotated[
        str | None,
        typer.Option("--db-url", help="Postgres 连接串（默认使用 settings.database_url）"),
    ] = None,
) -> None:
    """跨平台调用 pg_dump 生成 Postgres 归档备份（自动脱敏命令行密码）。"""
    cfg = PgDumpConfig(database_url=db_url or settings.database_url, output_path=output)
    res = run_pg_dump(cfg)
    typer.echo(res.model_dump_json(indent=2))
    if not res.succeeded:
        raise typer.Exit(code=res.returncode or 1)


@bridge_app.command("export")
def bridge_export(
    bridge_dir: Annotated[
        Path | None,
        typer.Option("--bridge-dir", help="可选覆盖 FCOS-QTS-Bridge 目录路径"),
    ] = None,
    db_url: Annotated[
        str | None,
        typer.Option("--db-url", help="可选覆盖数据库连接串"),
    ] = None,
) -> None:
    """将 FCOS 数据库中的 SCIIE 关系、公开研究自选与活跃预测按 Protocol v1.1 导出至 QTS Outbox。"""
    with _open_session(db_url) as db:
        summary = export_fcos_state_to_bridge(db, bridge_dir=bridge_dir)
    typer.echo(summary.model_dump_json(indent=2))


@bridge_app.command("sync-bars")
def bridge_sync_bars(
    tickers: Annotated[
        str,
        typer.Option("--tickers", "-t", help="逗号分隔标的代码（如 SPY,NVDA,TSM）"),
    ],
    qts_url: Annotated[
        str,
        typer.Option("--qts-url", help="QTS apid 地址"),
    ] = "http://127.0.0.1:8730",
    token: Annotated[
        str,
        typer.Option("--token", envvar="QTS_API_TOKEN", help="QTS 只读 Bearer Token"),
    ] = "",
    lookback_days: Annotated[int, typer.Option("--lookback-days", help="回溯交易日数")] = 180,
    db_url: Annotated[
        str | None,
        typer.Option("--db-url", help="可选覆盖数据库连接串"),
    ] = None,
) -> None:
    """从 QTS `/v1/market/bars` 只读回流行情日线至 FCOS `MarketObservation`（幂等防前视）。"""
    ticker_list = [s.strip().upper() for s in tickers.replace("，", ",").split(",") if s.strip()]
    with _open_session(db_url) as db:
        summary = sync_qts_bars_to_fcos(
            db,
            tickers=ticker_list,
            qts_base_url=qts_url,
            bearer_token=token,
            lookback_days=lookback_days,
        )
        db.commit()
    typer.echo(summary.model_dump_json(indent=2))


@data_app.command("status")
def data_status() -> None:
    """查看 FCOS 统一内嵌数据目录、主库模式与 AI 终端对话计数。"""
    import json as _json

    store = AiTerminalStore(settings.ai_terminal_db_path)
    info = {
        "data_dir": str(settings.resolved_data_dir),
        "db_backend": settings.db_backend,
        "effective_database_url": settings.effective_database_url,
        "embedded_sqlite_exists": settings.embedded_sqlite_path.is_file(),
        "ai_terminal_db": str(store.db_path),
        "ai_terminal_turns": store.count_turns(),
    }
    typer.echo(_json.dumps(info, ensure_ascii=False, indent=2))


@data_app.command("export-bundle")
def data_export_bundle(
    output: Annotated[Path, typer.Option("--output", "-o", help="输出迁移包 .zip 路径")],
    qts_data_dir: Annotated[
        Path | None,
        typer.Option("--qts-data-dir", help="可选 QTS 本地数据目录（自动排除 api.db 等敏感库）"),
    ] = None,
    include_lake: Annotated[
        bool,
        typer.Option("--include-lake", help="是否连同 QTS 原始行情湖一并打包"),
    ] = False,
    db_url: Annotated[
        str | None,
        typer.Option("--db-url", help="可选覆盖数据库连接串"),
    ] = None,
) -> None:
    """导出零凭据跨设备完整迁移包（FCOS 33 表 + AI 对话库 + QTS 内嵌库 + 工作区）。"""
    with _open_session(db_url) as db:
        report = export_portable_migration_bundle(
            db,
            output_zip=output,
            qts_data_dir=qts_data_dir,
            include_market_lake=include_lake,
        )
    typer.echo(report.model_dump_json(indent=2))


@data_app.command("import-bundle")
def data_import_bundle(
    bundle: Annotated[Path, typer.Option("--bundle", "-i", help="待导入迁移包 .zip 路径")],
    qts_restore_dir: Annotated[
        Path | None,
        typer.Option("--qts-restore-dir", help="可选 QTS 数据恢复目标目录"),
    ] = None,
    db_url: Annotated[
        str | None,
        typer.Option("--db-url", help="可选覆盖数据库连接串"),
    ] = None,
) -> None:
    """校验 SHA-256 与零凭据红线后，从迁移包完整恢复数据并执行完整性校验。"""
    with _open_session(db_url) as db:
        report = import_portable_migration_bundle(
            db,
            bundle_zip=bundle,
            qts_restore_dir=qts_restore_dir,
        )
    typer.echo(report.model_dump_json(indent=2))
    if not report.passed:
        raise typer.Exit(code=1)


@dr_app.command("schema")
def dr_schema() -> None:
    """输出 FCOS × QTS 第三方容灾库（Obsidian / Notion）标准 4 表结构定义。"""
    import json as _json

    typer.echo(
        _json.dumps(
            [c.model_dump() for c in get_dr_schema_blueprint()],
            ensure_ascii=False,
            indent=2,
        )
    )


@dr_app.command("obsidian-sync")
def dr_obsidian_sync(
    vault_dir: Annotated[Path, typer.Option("--vault-dir", help="目标 Obsidian Vault 目录")],
    selftest_only: Annotated[
        bool,
        typer.Option("--selftest-only", help="仅初始化目录并执行读写连通性测试"),
    ] = False,
    db_url: Annotated[
        str | None,
        typer.Option("--db-url", help="可选覆盖数据库连接串"),
    ] = None,
) -> None:
    """同步或自检 Obsidian 标准 5 目录第三方容灾库。"""
    if selftest_only:
        st = run_obsidian_dr_selftest(vault_dir)
        typer.echo(st.model_dump_json(indent=2))
        if not st.ok:
            raise typer.Exit(code=1)
        return
    with _open_session(db_url) as db:
        res = sync_obsidian_dr_vault(db, vault_dir=vault_dir)
    typer.echo(res.model_dump_json(indent=2))
    if not res.ok:
        raise typer.Exit(code=1)


@dr_app.command("notion-provision")
def dr_notion_provision(
    parent_page: Annotated[
        str,
        typer.Option("--parent-page", help="已授权的 Notion 父页面 URL/ID"),
    ],
    token: Annotated[
        str,
        typer.Option("--token", envvar="NOTION_TOKEN", help="Notion Integration Token（不落盘）"),
    ],
) -> None:
    """在已授权的 Notion 父页面下自动创建 4 张标准容灾数据库。"""
    res = provision_notion_dr_databases(notion_token=token, parent_page_id=parent_page)
    typer.echo(res.model_dump_json(indent=2))
    if not res.ok:
        raise typer.Exit(code=1)


@dr_app.command("notion-sync")
def dr_notion_sync(
    db_ids_json: Annotated[
        str,
        typer.Option("--db-ids-json", help="4 张容灾库 JSON 映射（含各 database_id）"),
    ],
    token: Annotated[
        str,
        typer.Option("--token", envvar="NOTION_TOKEN", help="Notion Integration Token（不落盘）"),
    ],
    db_url: Annotated[
        str | None,
        typer.Option("--db-url", help="可选覆盖数据库连接串"),
    ] = None,
) -> None:
    """按游标幂等增量同步数据至 Notion 四张容灾库。"""
    import json as _json

    db_map = _json.loads(db_ids_json)
    cursor_file = settings.resolved_data_dir / "notion_dr_cursor.json"
    with _open_session(db_url) as db:
        res = sync_notion_dr(
            db,
            notion_token=token,
            database_ids=db_map,
            cursor_path=cursor_file,
        )
    typer.echo(res.model_dump_json(indent=2))
    if not res.ok:
        raise typer.Exit(code=1)


if __name__ == "__main__":
    app()
