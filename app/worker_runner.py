"""FCOS 可执行 Worker 守护循环与盘前调度入队器（打通 scheduler -> worker -> pipeline 闭环）。"""

from __future__ import annotations

import time
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import func, select
from sqlalchemy.orm import Session, sessionmaker

from app.bridge_exporter import export_fcos_state_to_bridge, sync_qts_bars_to_fcos
from app.config_service import ConfigService, QuantExperimentsConfig
from app.disaster_recovery import sync_obsidian_dr_vault
from app.portable_migration import export_portable_migration_bundle
from app.providers.base import SearchProvider
from app.scheduler import enqueue_idempotent_job, is_trading_day, to_eastern
from app.worker import acquire_lease, complete_job, fail_job, reclaim_expired_leases
from connectors.edgar import EdgarConnector
from connectors.fred import FREDConnector
from connectors.market_data import (
    CompositeMarketDataProvider,
    FallbackMarketDataAdapter,
    MarketIngestionService,
    PolygonMarketDataAdapter,
)
from connectors.rss import RSSConnector
from connectors.search_adapters import (
    BraveSearchAdapter,
    ExaSearchAdapter,
    SearchIngestionConnector,
    TavilySearchAdapter,
)
from domain.models.governance import ConfigVersion, JobRun
from domain.models.market_forecast import Evaluation, MarketObservation, Outcome, Prediction
from domain.models.universe import Security
from evals.run_eval import evaluate_predictions, load_golden_dataset, load_predictions
from forecast.calibration import run_purged_calibration_experiment
from forecast.engine import MarketObservationInput
from forecast.equity_forecaster import EquityEventContext, EquityEventForecaster
from forecast.evaluation_protocol import LabeledForecastSample, check_calibration_readiness
from importers.graph_seed import import_seed_graph
from importers.universe_importer import commit_universe_import
from pipeline.orchestrator import (
    RawIntelligenceDoc,
    build_llm_router_from_settings,
    run_intelligence_pipeline,
)
from pipeline.spread_dynamics import PricePoint, estimate_spread_dynamics

JobHandler = Callable[[Session, dict[str, Any]], dict[str, Any]]

DEFAULT_CONFIG_YAML_PATH = (
    Path(__file__).resolve().parent.parent / "configs" / "default" / "fcos_default.yaml"
)


class WorkerCycleSummary(BaseModel):
    """单次 Worker 轮询周期的执行统计。"""

    model_config = ConfigDict(extra="forbid")

    worker_id: str
    reclaimed_count: int = Field(ge=0)
    processed_count: int = Field(ge=0)
    succeeded_count: int = Field(ge=0)
    failed_count: int = Field(ge=0)
    processed_job_ids: list[int] = Field(default_factory=list)
    results: dict[int, dict[str, Any]] = Field(default_factory=dict)


class PremarketEnqueueSummary(BaseModel):
    """盘前定时任务幂等入队结果。"""

    model_config = ConfigDict(extra="forbid")

    trading_date_et: str
    is_trading_day: bool
    skipped: bool
    enqueued_jobs: list[str] = Field(default_factory=list)
    deduplicated_jobs: list[str] = Field(default_factory=list)


def _handle_config_validate(_db: Session, payload: dict[str, Any]) -> dict[str, Any]:
    raw_path = payload.get("path")
    target = Path(str(raw_path)) if raw_path else DEFAULT_CONFIG_YAML_PATH
    cfg = ConfigService.load_yaml(target)
    return {
        "ok": True,
        "version": cfg.version,
        "beta_estimator": cfg.quant_experiments.beta_estimator,
        "shadow_mode_enabled": cfg.quant_experiments.shadow_mode_enabled,
    }


def _handle_quant_shadow_check(db: Session, _payload: dict[str, Any]) -> dict[str, Any]:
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
    return readiness.model_dump(mode="json")


def _handle_quant_spread_check(db: Session, payload: dict[str, Any]) -> dict[str, Any]:
    ticker_a = str(payload.get("ticker_a", "")).strip().upper()
    ticker_b = str(payload.get("ticker_b", "")).strip().upper()
    if not ticker_a or not ticker_b:
        raise ValueError("quant_spread_check requires non-empty ticker_a and ticker_b")
    lookback = int(payload.get("lookback_window", 120))
    cutoff = datetime.now(UTC)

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

    res = estimate_spread_dynamics(
        ticker_a=ticker_a,
        ticker_b=ticker_b,
        series_a=_load(ticker_a),
        series_b=_load(ticker_b),
        as_of_time=cutoff,
        lookback_window=lookback,
    )
    return res.model_dump(mode="json")


def _load_settled_forecast_samples(db: Session) -> list[LabeledForecastSample]:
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
    return samples


def _handle_seed_init(db: Session, payload: dict[str, Any]) -> dict[str, Any]:
    seed_path = payload.get("seed_path")
    taxonomy_path = payload.get("taxonomy_path")
    graph_path = payload.get("graph_path")

    uni_res = (
        commit_universe_import(
            db,
            seed_path=Path(str(seed_path)),
            taxonomy_path=Path(str(taxonomy_path)),
        )
        if seed_path and taxonomy_path
        else commit_universe_import(db)
    )
    graph_res = (
        import_seed_graph(db, seed_path=Path(str(graph_path)))
        if graph_path
        else import_seed_graph(db)
    )
    return {
        "universe_id": uni_res.universe_id,
        "entities_created": uni_res.entities_created,
        "securities_created": uni_res.securities_created,
        "relations_created": graph_res.relations_created,
        "total_seed_relations": graph_res.total_seed_relations,
    }


def _handle_ingest_edgar(db: Session, payload: dict[str, Any]) -> dict[str, Any]:
    raw_ciks = payload.get("ciks") or []
    if not isinstance(raw_ciks, list) or not raw_ciks:
        raise ValueError("ingest_edgar requires non-empty 'ciks' list")
    user_agent = payload.get("user_agent")
    synced: list[dict[str, Any]] = []
    with EdgarConnector(user_agent=str(user_agent) if user_agent else None) as conn:
        for cik in raw_ciks:
            res = conn.sync_cik(db, cik=str(cik))
            synced.append(
                {
                    "cik": res.cik,
                    "inserted": res.inserted,
                    "updated": res.updated,
                    "skipped_duplicate": res.skipped_duplicate,
                }
            )
    return {"synced_count": len(synced), "results": synced}


def _handle_ingest_fred(db: Session, payload: dict[str, Any]) -> dict[str, Any]:
    series_id = str(payload.get("series_id", "")).strip().upper()
    if not series_id:
        raise ValueError("ingest_fred requires non-empty 'series_id'")
    now_utc = datetime.now(UTC)
    lookback_days = int(payload.get("lookback_days", 90))
    start_dt = now_utc - timedelta(days=max(1, lookback_days))
    conn = FREDConnector()
    res = conn.ingest_series(
        db,
        series_id=series_id,
        start=start_dt,
        end=now_utc,
        indicator_name=str(payload.get("indicator_name") or series_id),
    )
    return {
        "series_id": res.series_id,
        "fetched_count": res.fetched_count,
        "inserted_count": res.inserted_count,
        "skipped_count": res.skipped_count,
    }


def _handle_ingest_rss(db: Session, payload: dict[str, Any]) -> dict[str, Any]:
    source_id = int(payload["source_id"])
    feed_url = str(payload.get("feed_url", "")).strip()
    if not feed_url:
        raise ValueError("ingest_rss requires non-empty 'feed_url'")
    conn = RSSConnector()
    res = conn.ingest_feed(db, source_id=source_id, feed_url=feed_url)
    return {
        "source_id": res.source_id,
        "ok": res.ok,
        "health_status": res.health_status,
        "inserted_count": res.inserted_count,
        "skipped_count": res.skipped_count,
        "error": res.error,
    }


def _handle_ingest_search(db: Session, payload: dict[str, Any]) -> dict[str, Any]:
    source_id = int(payload["source_id"])
    raw_queries = payload.get("queries") or []
    if not isinstance(raw_queries, list) or not raw_queries:
        raise ValueError("ingest_search requires non-empty 'queries' list")
    provider_key = str(payload.get("provider", "tavily")).strip().lower()
    provider: SearchProvider
    if provider_key == "exa":
        provider = ExaSearchAdapter()
    elif provider_key == "brave":
        provider = BraveSearchAdapter()
    else:
        provider = TavilySearchAdapter()
    max_items = int(payload.get("max_items_per_run", 30))
    conn = SearchIngestionConnector(provider, max_items_per_run=max_items)
    res = conn.ingest_queries(
        db,
        source_id=source_id,
        queries=[str(q) for q in raw_queries],
        recency_hours=int(payload.get("recency_hours", 24)),
    )
    return {
        "provider": res.provider_name,
        "fetched_count": res.fetched_count,
        "inserted_count": res.inserted_count,
        "skipped_count": res.skipped_count,
    }


def _handle_ingest_market_data(db: Session, payload: dict[str, Any]) -> dict[str, Any]:
    raw_tickers = payload.get("tickers") or []
    if not isinstance(raw_tickers, list) or not raw_tickers:
        raise ValueError("ingest_market_data requires non-empty 'tickers' list")
    lookback_days = int(payload.get("lookback_days", 30))
    interval = str(payload.get("interval", "1d"))
    now_utc = datetime.now(UTC)
    start_dt = now_utc - timedelta(days=max(1, lookback_days))

    primary = PolygonMarketDataAdapter()
    fallback = FallbackMarketDataAdapter()
    try:
        composite = CompositeMarketDataProvider(primary=primary, fallback=fallback)
        svc = MarketIngestionService(provider=composite, session=db)
        summaries: list[dict[str, Any]] = []
        for raw_tkr in raw_tickers:
            tkr = str(raw_tkr).strip().upper()
            sec = db.scalar(select(Security).where(func.upper(Security.ticker) == tkr))
            if sec is None:
                continue
            res = svc.ingest_security_bars(sec, start_dt, now_utc, interval=interval)
            summaries.append(
                {
                    "ticker": res.ticker,
                    "bars_fetched": res.bars_fetched,
                    "inserted": res.inserted,
                    "updated": res.updated,
                }
            )
    finally:
        primary.close()
        fallback.close()
    return {"ingested_count": len(summaries), "results": summaries}


def _handle_intelligence_pipeline(db: Session, payload: dict[str, Any]) -> dict[str, Any]:
    raw_docs = payload.get("docs") or []
    if not isinstance(raw_docs, list):
        raise ValueError("intelligence_pipeline requires 'docs' list")
    docs = [RawIntelligenceDoc.model_validate(d) for d in raw_docs]
    preferred = str(payload.get("preferred_provider", "anthropic")).strip().lower()
    provider_choice: Literal["anthropic", "openai"] = (
        "openai" if preferred == "openai" else "anthropic"
    )
    router = build_llm_router_from_settings(preferred_provider=provider_choice)
    res = run_intelligence_pipeline(
        db,
        docs,
        router=router,
        run_id=str(payload.get("run_id", "worker-intelligence-pipeline")),
        scope_key=str(payload.get("scope_key", "global_universe")),
    )
    return {
        "run_id": res.run_id,
        "raw_count": res.raw_count,
        "dedup_skipped_count": res.dedup_skipped_count,
        "clustered_count": res.clustered_count,
        "briefing_item_count": len(res.briefing.items),
    }


def _handle_forecast_t1_equity(db: Session, payload: dict[str, Any]) -> dict[str, Any]:
    event_data = payload.get("event")
    if not isinstance(event_data, dict):
        raise ValueError("forecast_t1_equity requires 'event' dict")
    event = EquityEventContext.model_validate(event_data)
    raw_as_of = payload.get("as_of_time")
    as_of_time = (
        datetime.fromisoformat(str(raw_as_of)) if raw_as_of else datetime.now(UTC)
    )
    if as_of_time.tzinfo is None:
        as_of_time = as_of_time.replace(tzinfo=UTC)

    obs_rows = db.execute(
        select(MarketObservation, Security.ticker)
        .join(Security, Security.id == MarketObservation.security_id)
        .where(
            MarketObservation.timeframe == "1d",
            MarketObservation.observed_at <= as_of_time,
        )
        .order_by(MarketObservation.effective_at.asc())
    ).all()
    market_obs = [
        MarketObservationInput(
            security_id=obs.security_id,
            ticker=tkr,
            effective_at=obs.effective_at,
            observed_at=obs.observed_at,
            close_price=float(obs.close_price),
        )
        for obs, tkr in obs_rows
    ]
    forecaster = EquityEventForecaster(db)
    raw_targets = payload.get("target_tickers")
    targets = [str(t) for t in raw_targets] if isinstance(raw_targets, list) else None
    result = forecaster.generate_t1_forecasts(
        as_of_time,
        event=event,
        target_tickers=targets,
        horizon_days=int(payload.get("horizon_days", 1)),
        market_observations=market_obs,
        persist=bool(payload.get("persist", False)),
    )
    return {
        "forecast_count": len(result.forecasts),
        "tickers": [f.ticker for f in result.forecasts],
    }


def _handle_quant_calibrate(db: Session, payload: dict[str, Any]) -> dict[str, Any]:
    samples = _load_settled_forecast_samples(db)
    report = run_purged_calibration_experiment(
        samples,
        min_ess=int(payload.get("min_ess", 120)),
        min_total_samples=int(payload.get("min_total_samples", 150)),
    )
    return report.model_dump(mode="json")


def _handle_golden_eval(_db: Session, payload: dict[str, Any]) -> dict[str, Any]:
    golden_path = Path(str(payload.get("golden_path", "evals/golden_50.jsonl")))
    pred_path_raw = payload.get("predictions_path")
    if not pred_path_raw:
        raise ValueError("golden_eval requires 'predictions_path'")
    goldens = load_golden_dataset(golden_path)
    preds = load_predictions(Path(str(pred_path_raw)))
    report = evaluate_predictions(goldens, preds)
    return report.model_dump(mode="json")


def _handle_bridge_export(db: Session, payload: dict[str, Any]) -> dict[str, Any]:
    raw_dir = payload.get("bridge_dir")
    bridge_dir = Path(str(raw_dir)) if raw_dir else None
    summary = export_fcos_state_to_bridge(db, bridge_dir=bridge_dir)
    return summary.model_dump(mode="json")


def _handle_bridge_sync_qts_bars(db: Session, payload: dict[str, Any]) -> dict[str, Any]:
    raw_tickers = payload.get("tickers") or []
    if not isinstance(raw_tickers, list) or not raw_tickers:
        raise ValueError("bridge_sync_qts_bars requires non-empty 'tickers' list")
    summary = sync_qts_bars_to_fcos(
        db,
        tickers=[str(t) for t in raw_tickers],
        qts_base_url=str(payload.get("qts_base_url", "http://127.0.0.1:8730")),
        bearer_token=str(payload.get("bearer_token", "")),
        lookback_days=int(payload.get("lookback_days", 180)),
    )
    return summary.model_dump(mode="json")


def _handle_portable_migration_export(db: Session, payload: dict[str, Any]) -> dict[str, Any]:
    raw_out = payload.get("output_zip")
    if not raw_out:
        raise ValueError("portable_migration_export requires 'output_zip'")
    raw_qts = payload.get("qts_data_dir")
    report = export_portable_migration_bundle(
        db,
        output_zip=Path(str(raw_out)),
        qts_data_dir=Path(str(raw_qts)) if raw_qts else None,
        include_market_lake=bool(payload.get("include_market_lake", False)),
    )
    return report.model_dump(mode="json")


def _handle_dr_obsidian_sync(db: Session, payload: dict[str, Any]) -> dict[str, Any]:
    raw_vault = payload.get("vault_dir")
    if not raw_vault:
        raise ValueError("dr_obsidian_sync requires 'vault_dir'")
    res = sync_obsidian_dr_vault(db, vault_dir=Path(str(raw_vault)))
    return res.model_dump(mode="json")


def build_default_handlers() -> dict[str, JobHandler]:
    """返回 FCOS 内置全链路任务处理器注册表（采集/编排/预测/量化/评测/桥接/迁移/容灾）。"""
    return {
        "config_validate": _handle_config_validate,
        "quant_shadow_check": _handle_quant_shadow_check,
        "quant_spread_check": _handle_quant_spread_check,
        "seed_init": _handle_seed_init,
        "ingest_edgar": _handle_ingest_edgar,
        "ingest_fred": _handle_ingest_fred,
        "ingest_rss": _handle_ingest_rss,
        "ingest_search": _handle_ingest_search,
        "ingest_market_data": _handle_ingest_market_data,
        "intelligence_pipeline": _handle_intelligence_pipeline,
        "forecast_t1_equity": _handle_forecast_t1_equity,
        "quant_calibrate": _handle_quant_calibrate,
        "golden_eval": _handle_golden_eval,
        "bridge_export": _handle_bridge_export,
        "bridge_sync_qts_bars": _handle_bridge_sync_qts_bars,
        "portable_migration_export": _handle_portable_migration_export,
        "dr_obsidian_sync": _handle_dr_obsidian_sync,
    }


def enqueue_premarket_jobs(
    session: Session,
    *,
    now: datetime | None = None,
    force: bool = False,
) -> PremarketEnqueueSummary:
    """按 XNYS 交易日历幂等入队当日盘前校验与 Shadow 观测任务。"""
    now_utc = now if now is not None else datetime.now(UTC)
    et_now = to_eastern(now_utc)
    trading_date = et_now.strftime("%Y-%m-%d")
    trading_day = is_trading_day(et_now)

    if not trading_day and not force:
        return PremarketEnqueueSummary(
            trading_date_et=trading_date,
            is_trading_day=False,
            skipped=True,
        )

    jobs_to_schedule: list[tuple[str, str, dict[str, Any]]] = [
        ("config_validate", f"premarket:{trading_date}:config_validate", {}),
        ("quant_shadow_check", f"premarket:{trading_date}:quant_shadow_check", {}),
    ]
    enqueued: list[str] = []
    deduped: list[str] = []
    for job_type, idem_key, payload in jobs_to_schedule:
        _, created = enqueue_idempotent_job(
            session,
            job_type=job_type,
            idempotency_key=idem_key,
            payload=payload,
        )
        if created:
            enqueued.append(idem_key)
        else:
            deduped.append(idem_key)

    session.flush()
    return PremarketEnqueueSummary(
        trading_date_et=trading_date,
        is_trading_day=trading_day,
        skipped=False,
        enqueued_jobs=enqueued,
        deduplicated_jobs=deduped,
    )


class WorkerRunner:
    """可独立运行的任务队列消费引擎（支持单次执行与常驻轮询）。"""

    def __init__(
        self,
        *,
        worker_id: str = "fcos-worker-1",
        lease_seconds: int = 120,
        handlers: dict[str, JobHandler] | None = None,
    ) -> None:
        self.worker_id = worker_id
        self.lease_seconds = lease_seconds
        self._handlers: dict[str, JobHandler] = (
            dict(handlers) if handlers is not None else build_default_handlers()
        )

    def register_handler(self, job_type: str, handler: JobHandler) -> None:
        self._handlers[job_type] = handler

    def run_once(
        self,
        session: Session,
        *,
        max_jobs: int = 20,
        now: datetime | None = None,
    ) -> WorkerCycleSummary:
        """先回收超时租约，再顺序领取并执行最多 max_jobs 个就绪任务。"""
        reclaimed = reclaim_expired_leases(session, now=now)
        processed_ids: list[int] = []
        results: dict[int, dict[str, Any]] = {}
        succeeded = 0
        failed = 0

        for _ in range(max_jobs):
            job: JobRun | None = acquire_lease(
                session,
                worker_id=self.worker_id,
                lease_seconds=self.lease_seconds,
                now=now,
            )
            if job is None:
                break

            processed_ids.append(job.id)
            handler = self._handlers.get(job.job_type)
            if handler is None:
                fail_job(
                    session,
                    job,
                    error=f"No handler registered for job_type={job.job_type!r}",
                    worker_id=self.worker_id,
                    now=now,
                )
                failed += 1
                continue

            try:
                out = handler(session, dict(job.payload or {}))
            except Exception as exc:
                fail_job(
                    session,
                    job,
                    error=f"{type(exc).__name__}: {exc}",
                    worker_id=self.worker_id,
                    now=now,
                )
                failed += 1
            else:
                complete_job(session, job, worker_id=self.worker_id)
                results[job.id] = out
                succeeded += 1

        session.commit()
        return WorkerCycleSummary(
            worker_id=self.worker_id,
            reclaimed_count=len(reclaimed),
            processed_count=len(processed_ids),
            succeeded_count=succeeded,
            failed_count=failed,
            processed_job_ids=processed_ids,
            results=results,
        )

    def run_loop(
        self,
        session_factory: sessionmaker[Session],
        *,
        poll_interval_seconds: float = 5.0,
        max_jobs_per_cycle: int = 20,
        max_cycles: int | None = None,
    ) -> list[WorkerCycleSummary]:
        """常驻轮询消费循环；设置 max_cycles 可用于有界执行或测试。"""
        summaries: list[WorkerCycleSummary] = []
        cycle = 0
        while max_cycles is None or cycle < max_cycles:
            cycle += 1
            with session_factory() as session:
                summary = self.run_once(session, max_jobs=max_jobs_per_cycle)
                summaries.append(summary)
            if max_cycles is not None and cycle >= max_cycles:
                break
            if summary.processed_count == 0 and poll_interval_seconds > 0.0:
                time.sleep(poll_interval_seconds)
        return summaries
