"""FCOS ↔ QTS 双向只读桥接与联合互通回归测试。

验证范围：
1. 分类枚举统一映射（Python PrimaryCategory + 桌面端 IntelCategoryType）与跨市场符号规范化。
2. `export_fcos_state_to_bridge` 四通道导出（intel_event / supply_chain_snapshot /
   watchlist_sync / market_forecast）、SPCX 私有资产防撞车过滤、SKHYN -> 000660.KS、
   Decimal 字符串精度、v2.1 微结构/流动性元数据透传、严格防前视截断与当日幂等去重。
3. `sync_qts_bars_to_fcos` 从 QTS `/v1/market/bars` 只读回流日线至 `MarketObservation`、
   跨市场代码查询映射、私有资产跳过、未来 bar 拦截与幂等重跑。
4. `run_intelligence_pipeline(..., export_to_qts_bridge=True)`、`WorkerRunner(bridge_export)`
   与 CLI `fcos bridge export` 全链路接线。
"""

from __future__ import annotations

import json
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
from app.bridge_exporter import (
    export_fcos_state_to_bridge,
    map_fcos_category_to_qts,
    map_symbols_to_sector_etfs,
    normalize_market_symbol,
    sync_qts_bars_to_fcos,
)
from app.briefing.generator import (
    BriefingAnchor,
    BriefingEventInput,
    PremarketBriefingGenerator,
)
from app.cli import app as cli_app
from app.llm.router import ModelRouter
from app.providers.llm_http import AnthropicLLMProvider
from app.scheduler import enqueue_idempotent_job
from app.worker_runner import WorkerRunner
from domain.models.base import Base
from domain.models.intelligence import Relation, RelationVersion
from domain.models.market_forecast import MarketObservation, Prediction
from domain.models.universe import Security
from importers.universe_importer import commit_universe_import
from pipeline.orchestrator import RawIntelligenceDoc, run_intelligence_pipeline


def _make_memory_db() -> tuple[Any, Any]:
    engine = create_engine("sqlite:///:memory:", future=True)
    Base.metadata.create_all(engine)
    return engine, sessionmaker(bind=engine, expire_on_commit=False)


def test_category_and_symbol_normalization_parity() -> None:
    """Python 与桌面端两套中文分类均应精确映射到 QTS EventCategory，SKHYN 映射为 000660.KS。"""
    assert map_fcos_category_to_qts("公司公告") == "EARNINGS_SURPRISE"
    assert map_fcos_category_to_qts("公司财报") == "EARNINGS_SURPRISE"
    assert map_fcos_category_to_qts("产业链") == "SUPPLY_SHOCK"
    assert map_fcos_category_to_qts("产业链动态") == "SUPPLY_SHOCK"
    assert map_fcos_category_to_qts("监管与政策") == "POLICY_STIMULUS"
    assert map_fcos_category_to_qts("重要政策") == "POLICY_STIMULUS"
    assert map_fcos_category_to_qts("宏观") == "RATE_DECISION"
    assert map_fcos_category_to_qts("美联储动态") == "RATE_DECISION"
    assert map_fcos_category_to_qts("重要经济数据") == "RATE_DECISION"
    assert map_fcos_category_to_qts("地缘与突发") == "GEOPOLITICAL"
    assert map_fcos_category_to_qts("产业链", title="US expands export ban") == "GEOPOLITICAL"

    assert normalize_market_symbol("SKHYN") == "000660.KS"
    assert normalize_market_symbol("skhyn") == "000660.KS"
    assert normalize_market_symbol("NVDA") == "NVDA"
    assert normalize_market_symbol("TSMCX", local_ticker="2330.TW") == "2330.TW"
    assert "SMH" in map_symbols_to_sector_etfs(["SKHYN", "NVDA"])


def test_export_fcos_state_to_bridge_four_channels_and_idempotency(tmp_path: Path) -> None:
    """四通道导出应满足 Protocol v1.1、防撞车、防前视、Decimal 精度与幂等去重。"""
    engine, factory = _make_memory_db()
    as_of = datetime(2026, 6, 16, 12, 0, tzinfo=UTC)
    try:
        with factory() as db:
            commit_universe_import(db)
            nvda = db.scalar(select(Security).where(Security.ticker == "NVDA"))
            tsm = db.scalar(select(Security).where(Security.ticker == "TSM"))
            assert nvda is not None and tsm is not None

            # 写入一条正式 A 级 SCIIE 边（TSM -> NVDA）与一条 C 级研究边（不应导出）
            rel_a = Relation(
                source_entity_id=tsm.entity_id,
                target_entity_id=nvda.entity_id,
                relation_type="supplies_foundry_to",
                current_version=1,
                is_active=True,
            )
            db.add(rel_a)
            db.flush()
            db.add(
                RelationVersion(
                    relation_id=rel_a.id,
                    version=1,
                    weight=0.92,
                    confidence=0.95,
                    evidence_tier="A",
                    attributes_json={"mechanism": "CoWoS advanced packaging supply"},
                    published_at=as_of - timedelta(days=2),
                    effective_at=as_of - timedelta(days=2),
                    observed_at=as_of - timedelta(days=1),
                )
            )

            rel_c = Relation(
                source_entity_id=nvda.entity_id,
                target_entity_id=tsm.entity_id,
                relation_type="rumored_partner",
                current_version=1,
                is_active=True,
            )
            db.add(rel_c)
            db.flush()
            db.add(
                RelationVersion(
                    relation_id=rel_c.id,
                    version=1,
                    weight=0.35,
                    confidence=0.40,
                    evidence_tier="C",
                    attributes_json={"mechanism": "unverified market chatter"},
                    published_at=as_of - timedelta(days=1),
                    effective_at=as_of - timedelta(days=1),
                    observed_at=as_of - timedelta(hours=6),
                )
            )

            # 写入一条当前活跃预测与一条未来预测（防前视不得导出）
            db.add(
                Prediction(
                    prediction_key="pred-nvda-20260616",
                    security_id=nvda.id,
                    model_id="fcos_v21_quant",
                    direction="up",
                    horizon_days=5,
                    probability=0.72,
                    thesis="CoWoS capacity ramp supports near-term NVDA upside.",
                    status="active",
                    target_at=as_of + timedelta(days=5),
                    published_at=as_of - timedelta(hours=2),
                    effective_at=as_of - timedelta(hours=2),
                    observed_at=as_of - timedelta(hours=1),
                )
            )
            db.add(
                Prediction(
                    prediction_key="pred-nvda-future",
                    security_id=nvda.id,
                    model_id="fcos_v21_quant",
                    direction="down",
                    horizon_days=5,
                    probability=0.61,
                    thesis="Future prediction that must not leak.",
                    status="active",
                    target_at=as_of + timedelta(days=5),
                    published_at=as_of + timedelta(hours=3),
                    effective_at=as_of + timedelta(hours=3),
                    observed_at=as_of + timedelta(hours=3),
                )
            )
            db.commit()

            briefing = PremarketBriefingGenerator().generate(
                [
                    BriefingEventInput(
                        event_id="evt-cowos-01",
                        headline="TSMC CoWoS shortage deepens; SK Hynix HBM expansion beats",
                        summary="CoWoS packaging shortage impacts NVDA and SKHYN schedules.",
                        tier="S1",
                        category="产业链",
                        tickers=["NVDA", "SKHYN", "SPCX"],
                        impact_score=84.5,
                        evidence_tier="A",
                        pricing_state="unpriced",
                        anchors=[
                            BriefingAnchor(
                                anchor_id="P001",
                                source_name="Reuters",
                                quote_text="TSMC CoWoS capacity remained tight through Q4.",
                            ),
                            BriefingAnchor(
                                anchor_id="P002",
                                source_name="Bloomberg",
                                quote_text="Packaging lead times stretched by 3 weeks.",
                            ),
                        ],
                    )
                ],
                trading_date="2026-06-16",
                generated_at=as_of,
            )

            first = export_fcos_state_to_bridge(
                db,
                bridge_dir=tmp_path,
                as_of_time=as_of,
                briefing=briefing,
                briefing_directions={"evt-cowos-01": -1},
                briefing_quant_meta={
                    "evt-cowos-01": {
                        "microstructure_warning": True,
                        "amihud_self_quantile": "0.9700",
                        "beta_estimate_method": "ewma_shrinkage",
                        "regime_label": "HIGH_VOL_STRESS",
                    }
                },
            )
            assert first.envelopes_written == 4
            assert first.envelopes_deduplicated == 0
            assert first.intel_events_written == 1
            assert first.supply_chain_edges_exported == 1
            assert first.watchlist_symbols_exported >= 100
            assert first.watchlist_private_skipped >= 1
            assert first.forecasts_exported == 1

            outbox_file = Path(first.outbox_file)
            assert outbox_file.is_file()
            envelopes = [
                json.loads(line)
                for line in outbox_file.read_text(encoding="utf-8").splitlines()
                if line.strip()
            ]
            assert len(envelopes) == 4
            by_channel = {env["channel"]: env for env in envelopes}
            assert set(by_channel.keys()) == {
                "intel_event",
                "supply_chain_snapshot",
                "watchlist_sync",
                "market_forecast",
            }

            # 验证 intel_event 字段、Decimal 字符串、私有过滤与 v2.1 量化字段
            intel_pl = by_channel["intel_event"]["payload"]
            assert intel_pl["qts_event_category"] == "SUPPLY_SHOCK"
            assert isinstance(intel_pl["magnitude"], str)
            assert "000660.KS" in intel_pl["mentioned_symbols"]
            assert "SPCX" not in intel_pl["mentioned_symbols"]
            assert intel_pl["corroboration_count"] == 2
            assert intel_pl["microstructure_warning"] is True
            assert intel_pl["amihud_self_quantile"] == "0.9700"
            assert intel_pl["beta_estimate_method"] == "ewma_shrinkage"

            # 验证 supply_chain_snapshot 仅包含 A/B 级边且 weight 为 Decimal 字符串
            sc_edges = by_channel["supply_chain_snapshot"]["payload"]["edges"]
            assert len(sc_edges) == 1
            assert sc_edges[0]["evidence_tier"] == "A"
            assert isinstance(sc_edges[0]["weight"], str)

            # 验证 watchlist_sync 过滤 SPCX 并将 SKHYN 规范化为 000660.KS
            wl_syms = {row["symbol"] for row in by_channel["watchlist_sync"]["payload"]["symbols"]}
            assert "SPCX" not in wl_syms
            assert "000660.KS" in wl_syms
            assert "NVDA" in wl_syms

            # 验证 market_forecast 仅包含 <= as_of 的预测
            fc_pl = by_channel["market_forecast"]["payload"]
            assert fc_pl["note_id"] == "pred-nvda-20260616"
            assert fc_pl["target_symbols"] == ["NVDA"]

            # 第二次相同导出必须 100% 幂等去重
            second = export_fcos_state_to_bridge(
                db,
                bridge_dir=tmp_path,
                as_of_time=as_of,
                briefing=briefing,
                briefing_directions={"evt-cowos-01": -1},
                briefing_quant_meta={
                    "evt-cowos-01": {
                        "microstructure_warning": True,
                        "amihud_self_quantile": "0.9700",
                        "beta_estimate_method": "ewma_shrinkage",
                        "regime_label": "HIGH_VOL_STRESS",
                    }
                },
            )
            assert second.envelopes_written == 0
            assert second.envelopes_deduplicated == 4
            assert len(outbox_file.read_text(encoding="utf-8").splitlines()) == 4
    finally:
        engine.dispose()


def test_sync_qts_bars_to_fcos_anti_lookahead_and_idempotent() -> None:
    """QTS /v1/market/bars 只读回流应映射跨市场代码、跳过私有资产、拦截未来 bar 且幂等。"""
    engine, factory = _make_memory_db()
    as_of = datetime(2026, 6, 16, 21, 0, tzinfo=UTC)
    requested_symbols: list[str] = []
    captured_auth: list[str] = []

    def _mock_qts_bars(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/v1/market/bars"
        sym = request.url.params.get("symbol", "")
        requested_symbols.append(sym)
        captured_auth.append(request.headers.get("Authorization", ""))
        return httpx.Response(
            200,
            json={
                "symbol": sym,
                "bars": [
                    {
                        "start": "2026-06-15T13:30:00Z",
                        "end": "2026-06-15T20:00:00Z",
                        "open": "120.0",
                        "high": "123.5",
                        "low": "119.0",
                        "close": "122.25",
                        "volume": 1500000,
                        "source": "ibkr_lake",
                    },
                    {
                        "start": "2026-06-16T13:30:00Z",
                        "end": "2026-06-16T20:00:00Z",
                        "open": "122.5",
                        "high": "126.0",
                        "low": "121.8",
                        "close": "125.40",
                        "volume": 1800000,
                        "source": "ibkr_lake",
                    },
                    {
                        "start": "2026-06-17T13:30:00Z",
                        "end": "2026-06-17T20:00:00Z",
                        "open": "130.0",
                        "high": "131.0",
                        "low": "129.0",
                        "close": "130.50",
                        "volume": 900000,
                        "source": "ibkr_lake",
                    },
                ],
            },
        )

    try:
        with factory() as db:
            commit_universe_import(db)
            transport = httpx.MockTransport(_mock_qts_bars)
            s1 = sync_qts_bars_to_fcos(
                db,
                tickers=["NVDA", "SKHYN", "SPCX"],
                bearer_token="qts-readonly-token",
                as_of_time=as_of,
                transport=transport,
            )
            assert requested_symbols == ["NVDA", "000660.KS"]
            assert captured_auth == ["Bearer qts-readonly-token", "Bearer qts-readonly-token"]
            assert s1.tickers_synced == 2
            assert s1.bars_fetched == 4
            assert s1.bars_inserted == 4
            assert s1.bars_skipped == 0
            assert s1.errors == []

            obs_rows = db.scalars(select(MarketObservation)).all()
            assert len(obs_rows) == 4
            assert all(row.source_name == "qts_datalake:ibkr_lake" for row in obs_rows)

            # 幂等重跑
            s2 = sync_qts_bars_to_fcos(
                db,
                tickers=["NVDA", "SKHYN"],
                bearer_token="qts-readonly-token",
                as_of_time=as_of,
                transport=transport,
            )
            assert s2.bars_inserted == 0
            assert s2.bars_skipped == 4
    finally:
        engine.dispose()


def test_orchestrator_worker_and_cli_bridge_integration(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """编排器自动桥接导出、WorkerRunner(bridge_export) 与 CLI `fcos bridge export` 应全线打通。"""
    db_file = tmp_path / "fcos_bridge_test.db"
    db_url = f"sqlite:///{db_file.as_posix()}"
    engine = create_engine(db_url, future=True)
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, expire_on_commit=False)

    def _mock_llm(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8"))
        parsed = {
            "primary_category": "产业链",
            "secondary_category": "晶圆代工",
            "event_type": "supply_constraint",
            "subject_tickers": ["TSMC"],
            "fact_or_rumor": "fact",
            "impact_level": "S1",
            "evidence_level": "A",
            "summary": "TSMC CoWoS packaging shortage deepens in Q4.",
            "key_numbers": ["20%"],
            "claims": [
                {
                    "claim_text": "TSMC CoWoS packaging shortage deepens by 20% in Q4.",
                    "quote_anchor_id": "P001",
                    "quote_text": "TSMC CoWoS packaging shortage deepens by 20% in Q4.",
                    "claim_type": "fact",
                    "confidence": 0.95,
                }
            ],
        }
        return httpx.Response(
            200,
            json={
                "id": "msg_bridge_1",
                "model": body.get("model"),
                "content": [{"type": "text", "text": json.dumps(parsed, ensure_ascii=False)}],
                "usage": {"input_tokens": 120, "output_tokens": 80},
            },
        )

    try:
        with factory() as db:
            commit_universe_import(db)
            now = datetime(2026, 6, 16, 11, 0, tzinfo=UTC)
            provider = AnthropicLLMProvider(
                api_key="sk-ant-test",
                transport=httpx.MockTransport(_mock_llm),
            )
            orch_bridge = tmp_path / "bridge_orch"
            monkeypatch.setenv("FCOS_BRIDGE_DIR", str(orch_bridge))
            orch_res = run_intelligence_pipeline(
                db,
                docs=[
                    RawIntelligenceDoc(
                        doc_id="doc-bridge-1",
                        title="Reuters: TSMC CoWoS packaging shortage deepens",
                        raw_content="<p>TSMC CoWoS packaging shortage deepens by 20% in Q4.</p>",
                        source_name="Reuters",
                        source_url="https://example.com/tsmc-shortage",
                        observed_at=now - timedelta(minutes=30),
                    )
                ],
                router=ModelRouter(default_provider=provider),
                as_of_time=now,
                export_to_qts_bridge=True,
            )
            assert len(orch_res.briefing.items) >= 1
            orch_files = list((orch_bridge / "outbox").glob("*.jsonl"))
            assert len(orch_files) == 1

            # WorkerRunner 执行 bridge_export 任务
            worker_bridge = tmp_path / "bridge_worker"
            enqueue_idempotent_job(
                db,
                job_type="bridge_export",
                idempotency_key="bridge-export-2026-06-16",
                payload={"bridge_dir": str(worker_bridge)},
            )
            db.commit()
            runner = WorkerRunner(worker_id="test-bridge-worker")
            summary = runner.run_once(db, max_jobs=5)
            assert summary.processed_count == 1
            assert summary.succeeded_count == 1
            assert summary.failed_count == 0
            assert list((worker_bridge / "outbox").glob("*.jsonl"))

        # CLI `fcos bridge export`
        cli_bridge = tmp_path / "bridge_cli"
        cli_runner = CliRunner()
        res = cli_runner.invoke(
            cli_app,
            ["bridge", "export", "--bridge-dir", str(cli_bridge), "--db-url", db_url],
        )
        assert res.exit_code == 0, res.output
        payload = json.loads(res.output)
        assert payload["watchlist_symbols_exported"] >= 100
        assert payload["watchlist_private_skipped"] >= 1
    finally:
        engine.dispose()
