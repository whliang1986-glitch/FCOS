"""Phase G-02 测试：FastAPI 后端服务、多行业标签反查、关系审核、配置中心与只读 API。"""

from __future__ import annotations

from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.pool import StaticPool

import domain.models.governance  # noqa: F401
import domain.models.ingestion  # noqa: F401
import domain.models.intelligence  # noqa: F401
import domain.models.market_forecast  # noqa: F401
import domain.models.universe  # noqa: F401
from app.api.main import create_app, get_db
from app.config_service import ConfigService
from domain.graph_service import GraphService
from domain.models.base import Base
from domain.models.governance import AuditLog, LLMCallRecord
from domain.models.ingestion import Source, SourceHealth
from domain.models.market_forecast import Briefing, Evaluation, Outcome, Prediction
from domain.models.universe import Entity, Security
from importers.universe_importer import (
    DEFAULT_SEED_PATH,
    DEFAULT_TAXONOMY_PATH,
    commit_universe_import,
)

DEFAULT_CONFIG_YAML = (
    Path(__file__).resolve().parent.parent / "configs" / "default" / "fcos_default.yaml"
)
READONLY_TOKEN = "quant-secret-token-g02"


@pytest.fixture()
def db_session() -> Iterator[Session]:
    """创建可跨 TestClient 线程共享的 SQLite 内存数据库会话。"""
    engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
        future=True,
    )
    Base.metadata.create_all(engine)
    session_factory = sessionmaker(bind=engine, expire_on_commit=False)
    with session_factory() as session:
        yield session
    engine.dispose()


@pytest.fixture()
def client(db_session: Session) -> Iterator[TestClient]:
    """构建绑定内存数据库的 FastAPI TestClient。"""
    app = create_app(readonly_tokens=[READONLY_TOKEN])

    def _override_get_db() -> Iterator[Session]:
        yield db_session

    app.dependency_overrides[get_db] = _override_get_db
    with TestClient(app) as test_client:
        yield test_client
    app.dependency_overrides.clear()


def _seed_entities(db: Session) -> tuple[Entity, Entity, Security]:
    nvda = Entity(
        canonical_name="NVIDIA Corporation",
        entity_type="COMPANY",
        sector_group="半导体与存储",
        aliases_json=["英伟达"],
    )
    tsm = Entity(
        canonical_name="Taiwan Semiconductor Manufacturing Company",
        entity_type="COMPANY",
        sector_group="半导体与存储",
        aliases_json=["台积电"],
    )
    db.add_all([nvda, tsm])
    db.flush()
    sec = Security(
        entity_id=nvda.id,
        ticker="NVDA",
        exchange="NASDAQ",
        asset_type="EQUITY",
        currency="USD",
        filing_regime="10-K/8-K",
    )
    db.add(sec)
    db.commit()
    return nvda, tsm, sec


def test_health_and_cors(client: TestClient, db_session: Session) -> None:
    """验证 /api/health 返回数据源健康、预算摘要以及 CORS 响应头。"""
    now = datetime.now(UTC)
    s1 = Source(source_key="sec_edgar", name="SEC EDGAR", layer="L1", source_type="filing")
    s2 = Source(source_key="polygon_io", name="Polygon.io", layer="L2", source_type="market")
    db_session.add_all([s1, s2])
    db_session.flush()
    db_session.add_all(
        [
            SourceHealth(source_id=s1.id, status="healthy", last_success_at=now),
            SourceHealth(
                source_id=s2.id,
                status="degraded",
                consecutive_failures=2,
                last_error="rate limit",
            ),
            LLMCallRecord(
                run_id="run-1",
                task_type="classify_extract",
                provider="anthropic",
                model_id="claude-sonnet-4-5",
                cost_usd=1.25,
                created_at=now,
            ),
        ]
    )
    db_session.commit()

    resp = client.get("/api/health", headers={"Origin": "http://localhost:5173"})
    assert resp.status_code == 200
    assert resp.headers.get("access-control-allow-origin") == "http://localhost:5173"

    evil_resp = client.get("/api/health", headers={"Origin": "https://evil.example"})
    assert evil_resp.status_code == 200
    assert evil_resp.headers.get("access-control-allow-origin") is None

    body = resp.json()
    assert body["status"] == "degraded"
    assert body["sources"]["total"] == 2
    assert body["sources"]["healthy"] == 1
    assert body["sources"]["degraded"] == 1
    assert body["budget"]["daily_spent_usd"] == pytest.approx(1.25)
    assert body["budget"]["monthly_spent_usd"] == pytest.approx(1.25)
    assert body["budget"]["allowed"] is True


def test_universe_and_multidimensional_tag_lookup(
    client: TestClient, db_session: Session
) -> None:
    """导入 109 条资产与标签树，验证过滤查询及按任意标签反查企业与 segment_note。"""
    result = commit_universe_import(
        db_session,
        seed_path=DEFAULT_SEED_PATH,
        taxonomy_path=DEFAULT_TAXONOMY_PATH,
    )
    assert result.memberships_created == 109

    # 1. 全量研究资产列表
    resp_all = client.get("/api/universe")
    assert resp_all.status_code == 200
    assert resp_all.json()["total"] == 109

    # 2. 按 tier 过滤
    resp_t1 = client.get("/api/universe", params={"tier": "T1"})
    assert resp_t1.status_code == 200
    t1_items = resp_t1.json()["items"]
    assert len(t1_items) > 0
    assert all(item["tier"] == "T1" for item in t1_items)

    # 3. 按 group 过滤
    resp_semi = client.get("/api/universe", params={"group": "半导体与存储"})
    assert resp_semi.status_code == 200
    semi_items = resp_semi.json()["items"]
    assert len(semi_items) > 0
    assert all(item["sector_group"] == "半导体与存储" for item in semi_items)

    # 4. 标签树
    resp_tree = client.get("/api/tags")
    assert resp_tree.status_code == 200
    tree_data = resp_tree.json()
    assert tree_data["total"] > 0
    assert len(tree_data["tree"]) > 0

    # 5. 按任意标签反查所有关联企业与 segment_note
    resp_tag = client.get("/api/tags/hbm-dram-memory/entities")
    assert resp_tag.status_code == 200
    tag_data = resp_tag.json()
    assert tag_data["tag"]["slug"] == "hbm-dram-memory"
    assert tag_data["total"] >= 1
    assert any(
        e["segment_note"] and "HBM" in e["segment_note"] for e in tag_data["entities"]
    )

    # 6. 不存在的标签返回 404
    assert client.get("/api/tags/non-existent-tag/entities").status_code == 404


def test_latest_briefing(client: TestClient, db_session: Session) -> None:
    """验证最新盘前简报与 S1-S4 统计接口。"""
    assert client.get("/api/briefings/latest").status_code == 404

    now = datetime.now(UTC)
    b1 = Briefing(
        briefing_type="premarket",
        briefing_key="2026-11-15-premarket",
        title="Premarket 2026-11-15",
        content_markdown="# Old Briefing",
        summary_json={
            "stats": {"s1_count": 0, "s2_count": 2, "s3_count": 3, "s4_omitted_count": 5}
        },
        effective_at=now - timedelta(days=1),
        observed_at=now - timedelta(days=1),
    )
    b2 = Briefing(
        briefing_type="premarket",
        briefing_key="2026-11-16-premarket",
        title="Premarket 2026-11-16",
        content_markdown="# Latest Briefing",
        summary_json={
            "stats": {
                "s1_count": 1,
                "s2_count": 3,
                "s3_count": 4,
                "s4_omitted_count": 12,
                "s1_capped_count": 1,
                "pending_verification_count": 1,
                "data_gaps_count": 2,
                "conflicts_count": 1,
            }
        },
        effective_at=now,
        observed_at=now,
    )
    db_session.add_all([b1, b2])
    db_session.commit()

    resp = client.get("/api/briefings/latest")
    assert resp.status_code == 200
    data = resp.json()
    assert data["briefing_key"] == "2026-11-16-premarket"
    assert data["severity_stats"]["s1_count"] == 1
    assert data["severity_stats"]["s2_count"] == 3
    assert data["severity_stats"]["s3_count"] == 4
    assert data["severity_stats"]["s4_omitted_count"] == 12


def test_graph_relations_and_human_review(client: TestClient, db_session: Session) -> None:
    """验证图谱关系列表与人工 approve / reject 审核及 AuditLog 写入。"""
    nvda, tsm, _ = _seed_entities(db_session)
    service = GraphService(db_session)

    rel_approve = service.create_relation(
        source_entity_id=tsm.id,
        target_entity_id=nvda.id,
        relation_type="SUPPLIES_FOUNDRY",
        evidence_tier="C",
        weight=0.8,
        confidence=0.75,
        origin="model",
        actor="model:sonnet",
    )
    rel_reject = service.create_relation(
        source_entity_id=nvda.id,
        target_entity_id=tsm.id,
        relation_type="COMPETES_WITH",
        evidence_tier="D",
        weight=0.3,
        confidence=0.4,
        origin="model",
        actor="model:haiku",
    )
    db_session.commit()

    # 列表过滤 pending_review
    resp_list = client.get("/api/graph/relations", params={"approval_status": "pending_review"})
    assert resp_list.status_code == 200
    assert resp_list.json()["total"] == 2

    # 非人工 actor 审核应被拒绝
    resp_bot = client.post(
        f"/api/graph/relations/{rel_approve.relation_id}/review",
        json={"decision": "approve", "actor": "system", "target_tier": "A"},
    )
    assert resp_bot.status_code == 422

    # 人工 approve 晋升为 A 级正式关系
    resp_ok = client.post(
        f"/api/graph/relations/{rel_approve.relation_id}/review",
        json={
            "decision": "approve",
            "actor": "analyst_alice",
            "target_tier": "A",
            "reason": "10-K filing confirmed",
        },
    )
    assert resp_ok.status_code == 200
    approved = resp_ok.json()
    assert approved["evidence_tier"] == "A"
    assert approved["approval_status"] == "approved"
    assert approved["approved_by"] == "analyst_alice"

    # 人工 reject 标记为 X 证伪
    resp_rej = client.post(
        f"/api/graph/relations/{rel_reject.relation_id}/review",
        json={
            "decision": "reject",
            "actor": "analyst_alice",
            "reason": "Foundry partner, not competitor",
        },
    )
    assert resp_rej.status_code == 200
    rejected = resp_rej.json()
    assert rejected["evidence_tier"] == "X"
    assert rejected["approval_status"] == "falsified"
    assert rejected["is_active"] is False

    # 不存在的关系返回 404
    assert (
        client.post(
            "/api/graph/relations/99999/review",
            json={"decision": "approve", "actor": "analyst_alice"},
        ).status_code
        == 404
    )

    # 验证 AuditLog 记录
    logs = list(
        db_session.scalars(select(AuditLog).where(AuditLog.category == "graph")).all()
    )
    actions = [log.action for log in logs]
    assert "approve_relation" in actions
    assert "falsify_relation" in actions


def test_predictions_and_evaluations_ranking_threshold(
    client: TestClient, db_session: Session
) -> None:
    """验证预测列表与评估统计：样本 < 100 时严禁展示排名，>= 100 时输出排名。"""
    _, _, sec = _seed_entities(db_session)
    now = datetime.now(UTC)

    def _insert_settled(count: int, *, start_idx: int, model_id: str, hit: bool) -> None:
        for i in range(count):
            idx = start_idx + i
            pred = Prediction(
                prediction_key=f"pred-{idx}",
                security_id=sec.id,
                horizon_days=5,
                direction="up",
                probability=0.8 if hit else 0.7,
                expected_return=0.03,
                thesis="AI demand",
                model_id=model_id,
                status="settled",
                effective_at=now - timedelta(days=5),
                observed_at=now - timedelta(days=5),
                target_at=now,
            )
            db_session.add(pred)
            db_session.flush()
            out = Outcome(
                prediction_id=pred.id,
                realized_direction="up" if hit else "down",
                realized_return=0.025 if hit else -0.02,
                resolved_at=now,
                effective_at=now,
                observed_at=now,
            )
            db_session.add(out)
            db_session.flush()
            ev = Evaluation(
                prediction_id=pred.id,
                outcome_id=out.id,
                metric_version="v1",
                is_hit=hit,
                brier_score=0.04 if hit else 0.49,
                log_loss=0.22 if hit else 1.20,
            )
            db_session.add(ev)
        db_session.commit()

    # 1. 插入 10 条样本（< 100）
    _insert_settled(10, start_idx=0, model_id="fcos-v1", hit=True)

    resp_preds = client.get("/api/predictions", params={"status": "settled", "limit": 5})
    assert resp_preds.status_code == 200
    assert resp_preds.json()["total"] == 10
    assert len(resp_preds.json()["items"]) == 5

    resp_under = client.get("/api/evaluations/summary")
    assert resp_under.status_code == 200
    under = resp_under.json()
    assert under["sample_count"] == 10
    assert under["ranking_suppressed"] is True
    assert under["model_rank"] is None
    assert under["ranking_conclusion"] is None
    assert under["ranked_entries"] == []

    # 2. 再插入 90 条样本，总计 100 条（>= 100）
    _insert_settled(45, start_idx=10, model_id="fcos-v1", hit=True)
    _insert_settled(45, start_idx=55, model_id="naive-hold", hit=False)

    resp_full = client.get("/api/evaluations/summary")
    assert resp_full.status_code == 200
    full = resp_full.json()
    assert full["sample_count"] == 100
    assert full["ranking_suppressed"] is False
    assert full["model_rank"] == 1
    assert full["ranking_conclusion"] is not None
    assert len(full["ranked_entries"]) == 2
    assert full["ranked_entries"][0]["name"] == "fcos-v1"
    assert full["ranked_entries"][0]["rank"] == 1


def test_config_lifecycle_endpoints(client: TestClient, db_session: Session) -> None:
    """验证 /api/configs、activate 与 rollback 状态机。"""
    cfg_service = ConfigService(db_session)
    cfg_service.create_draft_from_yaml("main", DEFAULT_CONFIG_YAML, created_by="alice")
    cfg_service.create_draft_from_yaml("main", DEFAULT_CONFIG_YAML, created_by="bob")
    db_session.commit()

    # 列出配置
    resp_list = client.get("/api/configs", params={"config_key": "main"})
    assert resp_list.status_code == 200
    assert resp_list.json()["total"] == 2

    # 激活 v1
    resp_act1 = client.post(
        "/api/configs/main/activate",
        json={"version": 1, "actor": "alice", "comment": "initial release"},
    )
    assert resp_act1.status_code == 200
    assert resp_act1.json()["status"] == "active"
    assert resp_act1.json()["version"] == 1

    # 激活 v2（v1 变为 superseded）
    resp_act2 = client.post(
        "/api/configs/main/activate",
        json={"version": 2, "actor": "bob", "comment": "update"},
    )
    assert resp_act2.status_code == 200
    assert resp_act2.json()["status"] == "active"
    assert resp_act2.json()["version"] == 2

    # 重复激活非 draft 版本返回 409
    assert (
        client.post(
            "/api/configs/main/activate",
            json={"version": 1, "actor": "alice"},
        ).status_code
        == 409
    )

    # 回滚至 v1，生成 v3 active 且 rollback_of=1
    resp_rb = client.post(
        "/api/configs/main/rollback",
        json={"target_version": 1, "actor": "alice", "comment": "revert"},
    )
    assert resp_rb.status_code == 200
    rb_data = resp_rb.json()
    assert rb_data["version"] == 3
    assert rb_data["status"] == "active"
    assert rb_data["rollback_of"] == 1

    # 不存在的配置版本返回 404
    assert (
        client.post(
            "/api/configs/missing/activate",
            json={"version": 1, "actor": "alice"},
        ).status_code
        == 404
    )


def test_readonly_signals_auth_and_audit(client: TestClient, db_session: Session) -> None:
    """验证只读信号 API 的 Bearer Token 鉴权、脱敏审计日志与数据返回。"""
    _, _, sec = _seed_entities(db_session)
    now = datetime.now(UTC)
    db_session.add(
        Prediction(
            prediction_key="sig-nvda-1",
            security_id=sec.id,
            horizon_days=5,
            direction="up",
            probability=0.78,
            expected_return=0.04,
            thesis="Strong datacenter demand",
            model_id="fcos-v1",
            status="active",
            effective_at=now,
            observed_at=now,
            target_at=now + timedelta(days=5),
        )
    )
    db_session.commit()

    # 1. 无 Token 拒绝并记审计日志
    resp_no_auth = client.get("/api/readonly/v1/signals")
    assert resp_no_auth.status_code == 401

    # 2. 错误 Token 拒绝并记审计日志（不得泄露原始 Token）
    bad_token = "wrong-token-xyz"
    resp_bad_auth = client.get(
        "/api/readonly/v1/signals",
        headers={"Authorization": f"Bearer {bad_token}"},
    )
    assert resp_bad_auth.status_code == 401

    # 3. 正确 Token 成功返回信号并记录审计日志
    resp_ok = client.get(
        "/api/readonly/v1/signals",
        params={"ticker": "NVDA"},
        headers={"Authorization": f"Bearer {READONLY_TOKEN}"},
    )
    assert resp_ok.status_code == 200
    ok_data = resp_ok.json()
    assert ok_data["total"] == 1
    assert ok_data["signals"][0]["ticker"] == "NVDA"
    assert ok_data["signals"][0]["direction"] == "up"

    logs = list(
        db_session.scalars(
            select(AuditLog)
            .where(AuditLog.category == "readonly_api")
            .order_by(AuditLog.id.asc())
        ).all()
    )
    assert len(logs) == 3
    assert [log.action for log in logs] == [
        "get_signals_denied",
        "get_signals_denied",
        "get_signals",
    ]
    for log in logs:
        assert bad_token not in log.actor
        assert READONLY_TOKEN not in log.actor
        assert bad_token not in str(log.details)
        assert READONLY_TOKEN not in str(log.details)
