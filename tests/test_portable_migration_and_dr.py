"""统一内嵌 SQLite 主库、无凭据跨设备迁移与 Obsidian/Notion 第三方容灾回归测试。"""

from __future__ import annotations

import json
import sqlite3
import zipfile
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import httpx
import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker
from typer.testing import CliRunner

import domain.models.governance  # noqa: F401
import domain.models.ingestion  # noqa: F401
import domain.models.intelligence  # noqa: F401
import domain.models.market_forecast  # noqa: F401
import domain.models.universe  # noqa: F401
from app.cli import app as cli_app
from app.disaster_recovery import (
    extract_notion_page_id,
    provision_notion_dr_databases,
    run_notion_dr_selftest,
    run_obsidian_dr_selftest,
    sync_notion_dr,
    sync_obsidian_dr_vault,
)
from app.portable_migration import (
    AiConversationTurn,
    AiTerminalStore,
    export_portable_migration_bundle,
    import_portable_migration_bundle,
)
from app.scheduler import enqueue_idempotent_job
from app.settings import Settings
from app.worker_runner import WorkerRunner
from domain.models.base import Base
from domain.models.market_forecast import Prediction
from domain.models.universe import Security
from importers.universe_importer import commit_universe_import


def _make_memory_db() -> tuple[Any, Any]:
    engine = create_engine("sqlite:///:memory:", future=True)
    Base.metadata.create_all(engine)
    return engine, sessionmaker(bind=engine, expire_on_commit=False)


def test_settings_embedded_sqlite_default_and_postgres_pro_switch(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """桌面端默认使用独立数据目录下的内嵌 SQLite 主库，专业版可无痛切换 PostgreSQL。"""
    monkeypatch.setenv("FCOS_DATA_DIR", str(tmp_path / "fcos_data"))
    cfg_default = Settings(_env_file=None)
    assert cfg_default.db_backend == "sqlite"
    assert cfg_default.effective_database_url.startswith("sqlite:///")
    assert "fcos_core.sqlite" in cfg_default.effective_database_url

    cfg_pro = Settings(_env_file=None, db_backend="postgresql")
    assert cfg_pro.effective_database_url.startswith("postgresql+psycopg://")


def test_portable_migration_export_import_and_zero_credentials(tmp_path: Path) -> None:
    """全量迁移包应打包 FCOS+AI+QTS+桥接+工作区，零凭据泄漏并完整恢复验真。"""
    engine_src, factory_src = _make_memory_db()
    engine_dst, factory_dst = _make_memory_db()
    as_of = datetime(2026, 6, 16, 12, 0, tzinfo=UTC)

    try:
        # 准备 AI 终端内嵌对话库（故意混入模拟密钥检验自动脱敏）
        src_data = tmp_path / "src_data"
        ai_src = AiTerminalStore(src_data / "ai_terminal.sqlite")
        ai_src.append_turn(
            AiConversationTurn(
                turn_id="turn-001",
                session_id="sess-a",
                source="cockpit",
                role="user",
                content="请分析 NVDA 财报并勿泄露 sk-ant-supersecretkey123456",
                created_at_utc="2026-06-16T10:00:00Z",
            )
        )
        ai_src.append_turn(
            AiConversationTurn(
                turn_id="turn-002",
                session_id="sess-a",
                source="cockpit",
                role="assistant",
                engine="Claude Code CLI",
                content="NVDA 数据中心需求维持强劲，已记录至复盘台账。",
                actions=["sync_watchlist"],
                created_at_utc="2026-06-16T10:01:00Z",
            )
        )

        # 准备 QTS 全部业务内嵌 SQLite + meta/ 子目录结构 + 故意放置禁止打包的 api.db 与 .env
        qts_src = tmp_path / "qts_src"
        (qts_src / "meta" / "gates").mkdir(parents=True)
        for rel_db in (
            "ledger.db",
            "meta.db",
            "api.db",
            "meta/watchlist.db",
            "meta/strategies.db",
            "meta/factors.db",
            "meta/approvals.db",
            "meta/quant_store.db",
        ):
            db_p = qts_src / rel_db
            with sqlite3.connect(str(db_p)) as conn:
                conn.execute("CREATE TABLE t (id INTEGER PRIMARY KEY, note TEXT)")
                conn.execute("INSERT INTO t VALUES (1, ?)", (rel_db,))
                conn.commit()
        (qts_src / "meta" / "market_sync.json").write_text('{"enabled": true}\n', encoding="utf-8")
        (qts_src / "meta" / "gates" / "strat_v1.json").write_text(
            '{"passed": true}\n', encoding="utf-8"
        )
        (qts_src / ".env").write_text("SECRET_TOKEN=must_never_export\n", encoding="utf-8")

        # 准备桥接 Outbox 与桌面工作区（故意包含敏感密钥字段检验清洗）
        bridge_src = tmp_path / "bridge_src"
        (bridge_src / "outbox").mkdir(parents=True)
        (bridge_src / "outbox" / "2026-06-16.jsonl").write_text(
            '{"protocol_version":"1.1","envelope_id":"env-1"}\n', encoding="utf-8"
        )
        ws_src = src_data / "workspace_snapshot.json"
        ws_src.write_text(
            json.dumps(
                {
                    "schema_version": "1.0",
                    "keys": {
                        "fcos_theme_mode": "dark",
                        "fcos_encrypted_api_keys_v1": "SHOULD_BE_DROPPED",
                        "fcos_custom_token_test": "SHOULD_BE_DROPPED",
                    },
                }
            ),
            encoding="utf-8",
        )

        bundle_zip = tmp_path / "export" / "fcos-migration-test.zip"
        with factory_src() as db_src:
            commit_universe_import(db_src)
            nvda = db_src.scalar(select(Security).where(Security.ticker == "NVDA"))
            assert nvda is not None
            db_src.add(
                Prediction(
                    prediction_key="pred-mig-nvda-1",
                    security_id=nvda.id,
                    model_id="fcos_v21",
                    direction="up",
                    horizon_days=5,
                    probability=0.75,
                    thesis="Portable migration round-trip test prediction.",
                    status="active",
                    target_at=as_of + timedelta(days=5),
                    published_at=as_of - timedelta(hours=1),
                    effective_at=as_of - timedelta(hours=1),
                    observed_at=as_of - timedelta(hours=1),
                )
            )
            db_src.commit()

            exp = export_portable_migration_bundle(
                db_src,
                output_zip=bundle_zip,
                data_dir=src_data,
                ai_store=ai_src,
                qts_data_dir=qts_src,
                bridge_dir=bridge_src,
                workspace_snapshot_path=ws_src,
            )

        assert exp.manifest.credentials_excluded is True
        assert exp.manifest.ai_turns_count == 2
        assert exp.manifest.qts_files_count == 9
        assert exp.manifest.bridge_files_count == 1
        assert exp.manifest.workspace_keys_count == 1

        with zipfile.ZipFile(bundle_zip, "r") as zf:
            names = set(zf.namelist())
            assert not any("api.db" in n or ".env" in n for n in names)
            conv_text = zf.read("ai_terminal/conversations.jsonl").decode("utf-8")
            assert "sk-ant-supersecretkey123456" not in conv_text
            assert "[REDACTED_SECRET]" in conv_text
            ws_text = zf.read("desktop_workspace/workspace_snapshot.json").decode("utf-8")
            assert "SHOULD_BE_DROPPED" not in ws_text
            assert "fcos_theme_mode" in ws_text

        # 在新设备空库上完整恢复并校验完整性
        dst_data = tmp_path / "dst_data"
        ai_dst = AiTerminalStore(dst_data / "ai_terminal.sqlite")
        qts_dst = tmp_path / "qts_dst"
        bridge_dst = tmp_path / "bridge_dst"
        ws_dst = dst_data / "workspace_snapshot.json"
        with factory_dst() as db_dst:
            imp = import_portable_migration_bundle(
                db_dst,
                bundle_zip=bundle_zip,
                data_dir=dst_data,
                ai_store=ai_dst,
                qts_restore_dir=qts_dst,
                bridge_dir=bridge_dst,
                workspace_snapshot_path=ws_dst,
            )
            assert imp.passed is True, imp.errors
            assert imp.integrity_passed is True
            assert imp.credentials_excluded is True
            assert imp.fcos_rows_restored > 0
            assert imp.ai_turns_restored == 2
            assert imp.qts_files_restored == 9
            assert imp.bridge_files_restored == 1
            assert imp.workspace_restored is True
            assert ai_dst.count_turns() == 2
            assert (qts_dst / "ledger.db").is_file()
            assert (qts_dst / "meta.db").is_file()
            assert (qts_dst / "meta" / "strategies.db").is_file()
            assert (qts_dst / "meta" / "factors.db").is_file()
            assert (qts_dst / "meta" / "approvals.db").is_file()
            assert (qts_dst / "meta" / "quant_store.db").is_file()
            assert (qts_dst / "meta" / "market_sync.json").is_file()
            assert (qts_dst / "meta" / "gates" / "strat_v1.json").is_file()
            assert not (qts_dst / "api.db").exists()

        # 安全反测：包含敏感凭据文件的恶意迁移包必须被直接拦截
        bad_zip = tmp_path / "bad_creds.zip"
        with zipfile.ZipFile(bad_zip, "w") as zf:
            zf.writestr("manifest.json", exp.manifest.model_dump_json())
            zf.writestr("secrets/dpapi_vault.bin", b"secret")
        with factory_dst() as db_dst:
            bad_res = import_portable_migration_bundle(
                db_dst,
                bundle_zip=bad_zip,
                data_dir=dst_data,
                ai_store=ai_dst,
            )
            assert bad_res.passed is False
            assert any("敏感凭据" in e for e in bad_res.errors)
    finally:
        engine_src.dispose()
        engine_dst.dispose()


def test_obsidian_dr_init_selftest_sync_and_idempotency(tmp_path: Path) -> None:
    """Obsidian 第三方容灾库应建立 5 标准目录、脱敏密钥并支持幂等增量同步。"""
    engine, factory = _make_memory_db()
    as_of = datetime(2026, 6, 16, 12, 0, tzinfo=UTC)
    vault_dir = tmp_path / "obsidian_dr"
    try:
        st = run_obsidian_dr_selftest(vault_dir)
        assert st.ok is True
        assert (vault_dir / "05_Disaster_Manifest" / "_SCHEMA_GUIDE.md").is_file()

        ai_store = AiTerminalStore(tmp_path / "ai_dr.sqlite")
        ai_store.append_turn(
            AiConversationTurn(
                turn_id="dr-turn-1",
                role="user",
                content="检查持仓风险并过滤 ntn_abcdef1234567890xyz",
                created_at_utc="2026-06-16T09:30:00Z",
            )
        )

        with factory() as db:
            commit_universe_import(db)
            nvda = db.scalar(select(Security).where(Security.ticker == "NVDA"))
            assert nvda is not None
            db.add(
                Prediction(
                    prediction_key="pred-ob-nvda-1",
                    security_id=nvda.id,
                    model_id="fcos_v21",
                    direction="up",
                    horizon_days=3,
                    probability=0.71,
                    thesis="CoWoS capacity ramp supports NVDA.",
                    status="active",
                    target_at=as_of + timedelta(days=3),
                    published_at=as_of,
                    effective_at=as_of,
                    observed_at=as_of,
                )
            )
            db.commit()

            trades = [
                {
                    "record_id": "ord-1001",
                    "symbol": "NVDA",
                    "side": "BUY",
                    "quantity": "10",
                    "price": "125.50",
                    "status": "FILLED",
                    "account_mode": "PAPER",
                    "strategy": "SCIIE_MOMENTUM",
                    "executed_at": "2026-06-16T14:30:00Z",
                }
            ]
            intel = [
                {
                    "event_id": "evt-ob-1",
                    "title": "TSMC expands CoWoS capacity",
                    "tier": "S1",
                    "category": "产业链",
                    "tickers": ["TSM", "NVDA"],
                    "verified": True,
                    "observed_at": "2026-06-16T11:00:00Z",
                    "summary": "Dual-source verified supply expansion.",
                }
            ]

            r1 = sync_obsidian_dr_vault(
                db,
                vault_dir=vault_dir,
                ai_store=ai_store,
                trades_records=trades,
                intel_records=intel,
            )
            assert r1.ok is True
            assert r1.files_written >= 4

            # 验证所有落盘 Markdown 均无明文 Notion Token 泄漏
            all_md = "\n".join(p.read_text(encoding="utf-8") for p in vault_dir.rglob("*.md"))
            assert "ntn_abcdef1234567890xyz" not in all_md
            assert "[REDACTED_SECRET]" in all_md

            # 幂等重跑应 0 新写入
            r2 = sync_obsidian_dr_vault(
                db,
                vault_dir=vault_dir,
                ai_store=ai_store,
                trades_records=trades,
                intel_records=intel,
            )
            assert r2.ok is True
            assert r2.files_written == 0
            assert r2.files_skipped >= 4
    finally:
        engine.dispose()


def test_notion_dr_provision_selftest_and_incremental_sync(tmp_path: Path) -> None:
    """Notion 容灾引擎应自动建 4 张标准库、通过自检并按游标幂等增量同步。"""
    raw_url = "https://www.notion.so/FCOS-DR-Hub-0123456789abcdef0123456789abcdef?pvs=4"
    page_uuid = extract_notion_page_id(raw_url)
    assert page_uuid == "01234567-89ab-cdef-0123-456789abcdef"

    created_dbs: list[str] = []
    created_pages: list[dict[str, Any]] = []

    def _mock_notion(request: httpx.Request) -> httpx.Response:
        assert request.headers.get("Authorization") == "Bearer ntn_test_mock_token"
        assert request.headers.get("Notion-Version") == "2022-06-28"
        path = request.url.path
        if request.method == "GET" and path.startswith("/v1/pages/"):
            return httpx.Response(200, json={"object": "page", "id": page_uuid})
        if request.method == "POST" and path == "/v1/databases":
            body = json.loads(request.content.decode("utf-8"))
            title = body["title"][0]["text"]["content"]
            created_dbs.append(title)
            fake_uuid = f"11111111-2222-3333-4444-{len(created_dbs):012d}"
            return httpx.Response(200, json={"object": "database", "id": fake_uuid})
        if request.method == "GET" and path.startswith("/v1/databases/"):
            return httpx.Response(200, json={"object": "database", "id": path.split("/")[-1]})
        if request.method == "POST" and path == "/v1/pages":
            body = json.loads(request.content.decode("utf-8"))
            created_pages.append(body)
            return httpx.Response(200, json={"object": "page", "id": f"pg-{len(created_pages)}"})
        return httpx.Response(404, json={"message": "not found"})

    transport = httpx.MockTransport(_mock_notion)
    prov = provision_notion_dr_databases(
        notion_token="ntn_test_mock_token",
        parent_page_id=raw_url,
        transport=transport,
    )
    assert prov.ok is True
    assert set(prov.database_ids.keys()) == {
        "trades_executions",
        "intel_sciie",
        "predictions_reviews",
        "ai_terminal_logs",
    }

    st = run_notion_dr_selftest(
        notion_token="ntn_test_mock_token",
        parent_page_id=raw_url,
        database_ids=prov.database_ids,
        transport=transport,
    )
    assert st.ok is True

    engine, factory = _make_memory_db()
    as_of = datetime(2026, 6, 16, 12, 0, tzinfo=UTC)
    cursor_file = tmp_path / "notion_cursor.json"
    ai_store = AiTerminalStore(tmp_path / "ai_notion.sqlite")
    ai_store.append_turn(
        AiConversationTurn(
            turn_id="nt-turn-1",
            role="assistant",
            engine="Codex CLI",
            content="已完成组合风控校验。",
            created_at_utc="2026-06-16T10:30:00Z",
        )
    )

    try:
        with factory() as db:
            commit_universe_import(db)
            nvda = db.scalar(select(Security).where(Security.ticker == "NVDA"))
            assert nvda is not None
            db.add(
                Prediction(
                    prediction_key="pred-nt-nvda-1",
                    security_id=nvda.id,
                    model_id="fcos_v21",
                    direction="up",
                    horizon_days=5,
                    probability=0.73,
                    thesis="Strong hyperscaler capex.",
                    status="active",
                    target_at=as_of + timedelta(days=5),
                    published_at=as_of,
                    effective_at=as_of,
                    observed_at=as_of,
                )
            )
            db.commit()

            trades = [
                {
                    "record_id": "tr-nt-1",
                    "symbol": "NVDA",
                    "side": "BUY",
                    "quantity": 5,
                    "price": 124.0,
                    "status": "FILLED",
                    "account_mode": "PAPER",
                    "executed_at": "2026-06-16T14:00:00Z",
                }
            ]
            intel = [
                {
                    "event_id": "ev-nt-1",
                    "title": "Hyperscalers raise AI capex",
                    "tier": "S1",
                    "category": "产业链",
                    "tickers": ["NVDA", "TSM"],
                    "verified": True,
                    "observed_at": "2026-06-16T11:30:00Z",
                    "summary": "Confirmed across two sources.",
                }
            ]

            s1 = sync_notion_dr(
                db,
                notion_token="ntn_test_mock_token",
                database_ids=prov.database_ids,
                ai_store=ai_store,
                cursor_path=cursor_file,
                trades_records=trades,
                intel_records=intel,
                transport=transport,
            )
            assert s1.ok is True
            assert s1.pages_created == 4
            assert s1.pages_skipped_dedup == 0

            # 幂等重跑应全部命中游标去重
            s2 = sync_notion_dr(
                db,
                notion_token="ntn_test_mock_token",
                database_ids=prov.database_ids,
                ai_store=ai_store,
                cursor_path=cursor_file,
                trades_records=trades,
                intel_records=intel,
                transport=transport,
            )
            assert s2.ok is True
            assert s2.pages_created == 0
            assert s2.pages_skipped_dedup == 4
    finally:
        engine.dispose()


def test_cli_and_worker_migration_dr_wiring(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """验证 CLI (`fcos data` / `fcos dr`) 与 WorkerRunner 全部接线正常。"""
    monkeypatch.setenv("FCOS_DATA_DIR", str(tmp_path / "fcos_data"))
    monkeypatch.setenv("FCOS_BRIDGE_DIR", str(tmp_path / "fcos_bridge"))
    db_file = tmp_path / "fcos_cli_dr.db"
    db_url = f"sqlite:///{db_file.as_posix()}"
    engine = create_engine(db_url, future=True)
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, expire_on_commit=False)

    try:
        cli_runner = CliRunner()
        res_schema = cli_runner.invoke(cli_app, ["dr", "schema"])
        assert res_schema.exit_code == 0, res_schema.output
        cols = json.loads(res_schema.output)
        assert len(cols) == 4

        ob_dir = tmp_path / "cli_obsidian"
        res_ob = cli_runner.invoke(
            cli_app, ["dr", "obsidian-sync", "--vault-dir", str(ob_dir), "--selftest-only"]
        )
        assert res_ob.exit_code == 0, res_ob.output
        assert '"ok": true' in res_ob.output

        with factory() as db:
            commit_universe_import(db)
            out_zip = tmp_path / "worker_mig.zip"
            enqueue_idempotent_job(
                db,
                job_type="portable_migration_export",
                idempotency_key="mig-export-1",
                payload={"output_zip": str(out_zip)},
            )
            enqueue_idempotent_job(
                db,
                job_type="dr_obsidian_sync",
                idempotency_key="dr-ob-sync-1",
                payload={"vault_dir": str(ob_dir)},
            )
            db.commit()
            runner = WorkerRunner(worker_id="test-mig-dr-worker")
            summary = runner.run_once(db, max_jobs=5)
            assert summary.processed_count == 2
            assert summary.succeeded_count == 2
            assert out_zip.is_file()
    finally:
        engine.dispose()


def test_notion_dr_rejects_path_traversal_database_id() -> None:
    """安全反测：非法 Notion database_id（含路径穿越或注入字符）必须被拒绝，不得发起 HTTP 请求。"""
    called: list[str] = []

    def _mock_handler(request: httpx.Request) -> httpx.Response:
        called.append(f"{request.method} {request.url}")
        return httpx.Response(200, json={"object": "user", "name": "FCOS Bot"})

    res = run_notion_dr_selftest(
        notion_token="ntn_valid_test_token_123456",
        parent_page_id="01234567-89ab-cdef-0123-456789abcdef",
        database_ids={
            "trades_executions": "../evil/users",
            "intel_sciie": "01234567-89ab-cdef-0123-456789abcdef",
            "predictions_reviews": "01234567-89ab-cdef-0123-456789abcde0",
            "ai_terminal_logs": "01234567-89ab-cdef-0123-456789abcde1",
        },
        transport=httpx.MockTransport(_mock_handler),
    )
    assert res.ok is False
    assert "database_id" in res.error or "UUID" in res.error
    assert not any("../evil" in c for c in called)
