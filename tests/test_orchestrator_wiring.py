"""全链路打通与编排集成测试（seed_109 别名消歧 + 八步编排器 + Worker/CLI 全命令）。"""

from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import httpx
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from typer.testing import CliRunner

import domain.models.governance  # noqa: F401
import domain.models.ingestion  # noqa: F401
import domain.models.intelligence  # noqa: F401
import domain.models.market_forecast  # noqa: F401
import domain.models.universe  # noqa: F401
from app.cli import app as cli_app
from app.llm.router import ModelRouter
from app.providers.llm_http import AnthropicLLMProvider
from app.scheduler import enqueue_idempotent_job
from app.worker_runner import WorkerRunner
from domain.models.base import Base
from importers.universe_importer import commit_universe_import
from pipeline.entity_resolution import resolve_entity_mention
from pipeline.liquidity_metrics import DailyLiquidityPoint
from pipeline.orchestrator import (
    RawIntelligenceDoc,
    evaluate_event_pricing_with_liquidity,
    run_intelligence_pipeline,
)
from pipeline.pricing_state import PricingWindowInput


def _make_memory_session_factory() -> tuple[Any, Any]:
    engine = create_engine("sqlite:///:memory:", future=True)
    Base.metadata.create_all(engine)
    return engine, sessionmaker(bind=engine, expire_on_commit=False)


def test_seed_109_en_zh_aliases_resolve_cleanly() -> None:
    """导入真实 109 资产种子后，中英文高频别名（TSMC/台积电/英伟达/Google/SpaceX）应精确命中。"""
    engine, factory = _make_memory_session_factory()
    try:
        with factory() as db:
            commit_universe_import(db)
            cases = {
                "TSMC": "TSM",
                "台积电": "TSM",
                "NVIDIA": "NVDA",
                "英伟达": "NVDA",
                "Google": "GOOGL",
                "SpaceX": "SPCX",
            }
            for mention, expected_ticker in cases.items():
                res = resolve_entity_mention(db, mention)
                assert res.status == "resolved", f"{mention} -> {res.status} ({res.reason})"
                assert res.entity is not None
                assert expected_ticker in res.entity.tickers
    finally:
        engine.dispose()


def test_orchestrator_end_to_end_with_mock_anthropic_and_model_alias() -> None:
    """八步情报编排器应串联去重、Anthropic 分类（含别名映射）、消歧、聚类、打分、强度与简报。"""
    engine, factory = _make_memory_session_factory()
    captured_models: list[str] = []

    def _mock_handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8"))
        captured_models.append(str(body.get("model", "")))
        parsed = {
            "primary_category": "产业链",
            "secondary_category": "晶圆代工与封装产能",
            "event_type": "supply_constraint",
            "subject_tickers": ["TSMC"],
            "fact_or_rumor": "fact",
            "impact_level": "S1",
            "evidence_level": "A",
            "summary": "TSMC CoWoS packaging capacity tightened further in Q4.",
            "key_numbers": ["20%"],
            "claims": [
                {
                    "claim_text": "TSMC CoWoS packaging capacity tightened by 20% in Q4.",
                    "quote_anchor_id": "P001",
                    "quote_text": "TSMC CoWoS packaging capacity tightened by 20% in Q4.",
                    "claim_type": "fact",
                    "confidence": 0.95,
                }
            ],
        }
        return httpx.Response(
            200,
            json={
                "id": "msg_orch_1",
                "model": body.get("model"),
                "content": [{"type": "text", "text": json.dumps(parsed, ensure_ascii=False)}],
                "usage": {"input_tokens": 200, "cache_read_input_tokens": 120, "output_tokens": 90},
            },
        )

    try:
        with factory() as db:
            commit_universe_import(db)
            provider = AnthropicLLMProvider(
                api_key="sk-ant-test-key",
                transport=httpx.MockTransport(_mock_handler),
                model_aliases={"claude-haiku-5-5": "claude-3-5-haiku-latest"},
            )
            router = ModelRouter(default_provider=provider)
            now = datetime(2026, 6, 15, 11, 0, tzinfo=UTC)
            docs = [
                RawIntelligenceDoc(
                    doc_id="doc-1",
                    title="Reuters: TSMC CoWoS packaging capacity tightened",
                    raw_content="<p>TSMC CoWoS packaging capacity tightened by 20% in Q4.</p>",
                    source_name="Reuters",
                    source_url="https://example.com/news/tsmc-cowos?utm_source=x",
                    observed_at=now - timedelta(minutes=15),
                ),
                RawIntelligenceDoc(
                    doc_id="doc-1-dup",
                    title="Duplicate URL should be skipped",
                    raw_content="<p>TSMC CoWoS packaging capacity tightened by 20% in Q4.</p>",
                    source_name="Mirror",
                    source_url="https://example.com/news/tsmc-cowos",
                    observed_at=now - timedelta(minutes=10),
                ),
            ]
            res = run_intelligence_pipeline(db, docs, router=router, as_of_time=now)

            assert res.raw_count == 2
            assert res.dedup_skipped_count == 1
            assert res.extracted_count == 1
            assert res.clustered_count == 1
            assert len(res.scored_events) == 1
            assert res.scored_events[0].tickers == ["TSM"]
            assert res.event_intensity is not None
            assert res.event_intensity.rolling_count_24h == 1
            assert len(res.briefing.items) == 1
            assert captured_models == ["claude-3-5-haiku-latest"]
    finally:
        engine.dispose()


def test_evaluate_event_pricing_with_liquidity_joint_flow() -> None:
    """低频流动性代理与定价状态联合评估应透传微结构预警信号。"""
    now = datetime(2026, 6, 15, 12, 0, tzinfo=UTC)
    history = [
        DailyLiquidityPoint(
            effective_at=now - timedelta(days=30 - i),
            observed_at=now - timedelta(days=30 - i),
            daily_return=0.01,
            dollar_volume=100_000_000.0,
        )
        for i in range(25)
    ]
    window = PricingWindowInput(
        ticker="NVDA",
        session="premarket",
        window_dollar_volume=10_000_000.0,
        adv20_dollar_volume=100_000_000.0,
        target_return=0.06,
        benchmark_return=0.005,
        beta=1.2,
        historical_volatility=0.02,
        expected_direction="positive",
    )
    state, warning = evaluate_event_pricing_with_liquidity(
        window_input=window,
        as_of_time=now,
        daily_history=history,
    )
    assert state == "priced_in"
    assert warning is True


def test_worker_runner_and_cli_full_wiring(tmp_path: Path) -> None:
    """验证 WorkerRunner 新增 seed_init/quant_calibrate 处理器以及 CLI 新命令全链路可用。"""
    db_file = tmp_path / "fcos_wiring.db"
    db_url = f"sqlite:///{db_file.as_posix()}"
    engine = create_engine(db_url, future=True)
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, expire_on_commit=False)

    try:
        # 1. WorkerRunner 执行 seed_init + quant_calibrate
        with factory() as db:
            enqueue_idempotent_job(
                db,
                job_type="seed_init",
                idempotency_key="wiring:seed_init:1",
                payload={},
            )
            enqueue_idempotent_job(
                db,
                job_type="quant_calibrate",
                idempotency_key="wiring:quant_calibrate:1",
                payload={"min_ess": 60, "min_total_samples": 100},
            )
            db.commit()

            runner = WorkerRunner(worker_id="test-wiring-worker")
            summary = runner.run_once(db, max_jobs=10)
            assert summary.processed_count == 2
            assert summary.succeeded_count == 2
            assert summary.failed_count == 0
    finally:
        engine.dispose()

    # 2. CLI 测试: init-seed / quant calibrate / backup snapshot / backup verify
    cli_runner = CliRunner()
    res_seed = cli_runner.invoke(cli_app, ["init-seed", "--db-url", db_url])
    assert res_seed.exit_code == 0, res_seed.stdout
    assert "Universe OK" in res_seed.stdout
    assert "Seed Graph OK" in res_seed.stdout

    res_cal = cli_runner.invoke(cli_app, ["quant", "calibrate", "--db-url", db_url])
    assert res_cal.exit_code == 0, res_cal.stdout
    assert '"executed": false' in res_cal.stdout

    snap_file = tmp_path / "logical_snap.json"
    res_snap = cli_runner.invoke(
        cli_app,
        ["backup", "snapshot", "--output", str(snap_file), "--db-url", db_url],
    )
    assert res_snap.exit_code == 0, res_snap.stdout
    assert snap_file.exists()

    res_ver = cli_runner.invoke(cli_app, ["backup", "verify", "--db-url", db_url])
    assert res_ver.exit_code == 0, res_ver.stdout
    assert '"passed": true' in res_ver.stdout
