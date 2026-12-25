"""Phase E-01 测试：实体消歧、双时间关系版本追溯与 A-X 证据等级治理。"""

from __future__ import annotations

from collections.abc import Iterator
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session, sessionmaker

import domain.models.governance  # noqa: F401
import domain.models.ingestion  # noqa: F401
import domain.models.intelligence  # noqa: F401
import domain.models.market_forecast  # noqa: F401
import domain.models.universe  # noqa: F401
from domain.graph_service import (
    GraphService,
    RelationGovernanceError,
    RelationValidationError,
)
from domain.models.base import Base
from domain.models.governance import AuditLog
from domain.models.universe import Entity, Security
from importers.universe_importer import (
    DEFAULT_SEED_PATH,
    DEFAULT_TAXONOMY_PATH,
    commit_universe_import,
)
from pipeline.entity_resolution import resolve_entity_mention


@pytest.fixture()
def db_session() -> Iterator[Session]:
    """创建隔离的 SQLite 内存数据库会话。"""
    engine = create_engine("sqlite:///:memory:", future=True)
    Base.metadata.create_all(engine)
    session_factory = sessionmaker(bind=engine, expire_on_commit=False)
    with session_factory() as session:
        yield session
    engine.dispose()


def _seed_sample_entities(session: Session) -> dict[str, Entity]:
    nvda = Entity(
        canonical_name="NVIDIA Corporation",
        entity_type="COMPANY",
        cik="0001045810",
        lei="549300S4J9W55N6N2Q68",
        aliases_json=["英伟达", "Nvidia"],
    )
    tsm = Entity(
        canonical_name="Taiwan Semiconductor Manufacturing Company",
        entity_type="COMPANY",
        cik="0001046179",
        aliases_json=["台积电", "TSMC"],
    )
    oke = Entity(
        canonical_name="ONEOK, Inc.",
        entity_type="COMPANY",
        cik="0001039684",
        aliases_json=["欧尼克", "万欧卡"],
    )
    abc_us = Entity(
        canonical_name="ABC Energy Corp.",
        entity_type="COMPANY",
        aliases_json=["ABC US"],
    )
    abc_ca = Entity(
        canonical_name="ABC Mining Ltd.",
        entity_type="COMPANY",
        aliases_json=["ABC Canada"],
    )
    session.add_all([nvda, tsm, oke, abc_us, abc_ca])
    session.flush()

    session.add_all(
        [
            Security(
                entity_id=nvda.id,
                ticker="NVDA",
                exchange="NASDAQ",
                asset_type="EQUITY",
            ),
            Security(
                entity_id=tsm.id,
                ticker="TSM",
                exchange="NYSE",
                asset_type="ADR",
                local_exchange="TWSE",
                local_ticker="2330.TW",
            ),
            Security(
                entity_id=oke.id,
                ticker="OKE",
                exchange="NYSE",
                asset_type="EQUITY",
            ),
            Security(
                entity_id=abc_us.id,
                ticker="ABC",
                exchange="NYSE",
                asset_type="EQUITY",
            ),
            Security(
                entity_id=abc_ca.id,
                ticker="ABC",
                exchange="TSX",
                asset_type="EQUITY",
            ),
        ]
    )
    session.flush()
    return {
        "nvda": nvda,
        "tsm": tsm,
        "oke": oke,
        "abc_us": abc_us,
        "abc_ca": abc_ca,
    }


def test_entity_resolution_identifiers_and_bilingual_aliases(db_session: Session) -> None:
    entities = _seed_sample_entities(db_session)

    # 中文别名消歧："欧尼克" -> OKE
    res_zh = resolve_entity_mention(db_session, "欧尼克")
    assert res_zh.status == "resolved"
    assert res_zh.matched_by == "alias"
    assert res_zh.entity is not None
    assert res_zh.entity.entity_id == entities["oke"].id
    assert "OKE" in res_zh.entity.tickers

    # 英文别名（大小写不敏感）
    res_en_alias = resolve_entity_mention(db_session, "nvidia")
    assert res_en_alias.status == "resolved"
    assert res_en_alias.entity is not None
    assert res_en_alias.entity.entity_id == entities["nvda"].id

    # CIK（含前导零与去零匹配）
    res_cik_padded = resolve_entity_mention(db_session, "0001045810")
    assert res_cik_padded.status == "resolved"
    assert res_cik_padded.matched_by == "cik"
    assert res_cik_padded.entity is not None
    assert res_cik_padded.entity.entity_id == entities["nvda"].id

    res_cik_short = resolve_entity_mention(db_session, "1045810")
    assert res_cik_short.status == "resolved"
    assert res_cik_short.entity is not None
    assert res_cik_short.entity.entity_id == entities["nvda"].id

    # LEI 精确匹配
    res_lei = resolve_entity_mention(db_session, "549300s4j9w55n6n2q68")
    assert res_lei.status == "resolved"
    assert res_lei.matched_by == "lei"
    assert res_lei.entity is not None
    assert res_lei.entity.entity_id == entities["nvda"].id

    # Ticker 与 Local Ticker 匹配
    res_ticker = resolve_entity_mention(db_session, "$OKE")
    assert res_ticker.status == "resolved"
    assert res_ticker.matched_by == "ticker"
    assert res_ticker.entity is not None
    assert res_ticker.entity.entity_id == entities["oke"].id

    res_local = resolve_entity_mention(db_session, "2330.TW")
    assert res_local.status == "resolved"
    assert res_local.matched_by == "local_ticker"
    assert res_local.entity is not None
    assert res_local.entity.entity_id == entities["tsm"].id

    # Canonical Name 匹配
    res_name = resolve_entity_mention(db_session, "  ONEOK,   Inc. ")
    assert res_name.status == "resolved"
    assert res_name.matched_by == "canonical_name"
    assert res_name.entity is not None
    assert res_name.entity.entity_id == entities["oke"].id

    # 未命中
    res_none = resolve_entity_mention(db_session, "UNKNOWN_CORP_999")
    assert res_none.status == "unresolved"
    assert res_none.entity is None
    assert res_none.candidates == []


def test_entity_resolution_cross_exchange_ambiguity_blocked(db_session: Session) -> None:
    entities = _seed_sample_entities(db_session)

    # 跨交易所同名 ticker ("ABC" 在 NYSE 与 TSX 分属两家公司) 必须拦截返回 ambiguous
    res_ambiguous = resolve_entity_mention(db_session, "ABC")
    assert res_ambiguous.status == "ambiguous"
    assert res_ambiguous.entity is None
    assert len(res_ambiguous.candidates) == 2
    candidate_ids = {c.entity_id for c in res_ambiguous.candidates}
    assert candidate_ids == {entities["abc_us"].id, entities["abc_ca"].id}
    exchanges = {ex for c in res_ambiguous.candidates for ex in c.exchanges}
    assert exchanges == {"NYSE", "TSX"}

    # 指定交易所后可唯一消歧
    res_tsx = resolve_entity_mention(db_session, "TSX:ABC")
    assert res_tsx.status == "resolved"
    assert res_tsx.entity is not None
    assert res_tsx.entity.entity_id == entities["abc_ca"].id


def test_entity_resolution_against_109_seed_universe(db_session: Session) -> None:
    commit_universe_import(db_session, DEFAULT_SEED_PATH, DEFAULT_TAXONOMY_PATH)

    res = resolve_entity_mention(db_session, "欧尼克")
    assert res.status == "resolved"
    assert res.matched_by == "alias"
    assert res.entity is not None
    assert "OKE" in res.entity.tickers


def test_graph_service_bitemporal_version_tracking(db_session: Session) -> None:
    entities = _seed_sample_entities(db_session)
    service = GraphService(db_session)

    t1 = datetime(2025, 1, 10, 9, 0, tzinfo=UTC)
    t2 = datetime(2025, 3, 15, 14, 0, tzinfo=UTC)
    v_start = datetime(2024, 1, 1, 0, 0, tzinfo=UTC)
    v_end = datetime(2025, 6, 1, 0, 0, tzinfo=UTC)

    # v1: 在 T1 录入事实有效期 [2024-01-01, ∞) 的 A 级关系
    snap_v1 = service.create_relation(
        source_entity_id=entities["tsm"].id,
        target_entity_id=entities["nvda"].id,
        relation_type="SUPPLIES_WAFER_TO",
        evidence_tier="A",
        weight=0.75,
        confidence=0.95,
        valid_from=v_start,
        observed_from=t1,
        origin="seed",
        actor="analyst_bob",
        reason="10-K supplier disclosure",
    )
    assert snap_v1.version == 1
    assert snap_v1.evidence_tier == "A"
    assert snap_v1.observed_to is None

    # v2: 在 T2 更新权重并设定事实失效边界 valid_to=2025-06-01
    snap_v2 = service.add_relation_version(
        snap_v1.relation_id,
        weight=0.90,
        valid_to=v_end,
        observed_from=t2,
        origin="human",
        actor="analyst_bob",
        reason="Updated capacity allocation and contract end date",
    )
    assert snap_v2.version == 2
    assert snap_v2.weight == 0.90
    assert snap_v2.valid_to == v_end

    # 回溯 T1 与 T2 之间的历史认知（防前视）：应看到 v1 (weight=0.75)
    at_t1_plus = service.get_relation_at(
        snap_v1.relation_id,
        valid_at=datetime(2024, 6, 1, tzinfo=UTC),
        observed_at=t1 + timedelta(hours=1),
    )
    assert at_t1_plus is not None
    assert at_t1_plus.version == 1
    assert at_t1_plus.weight == 0.75

    # 在 T2 之后、valid_to 之前查询：应看到 v2 (weight=0.90)
    at_t2_valid = service.get_relation_at(
        snap_v1.relation_id,
        valid_at=datetime(2024, 6, 1, tzinfo=UTC),
        observed_at=t2 + timedelta(hours=1),
    )
    assert at_t2_valid is not None
    assert at_t2_valid.version == 2
    assert at_t2_valid.weight == 0.90

    # 在 valid_to 之后查询：关系已过期失效，返回 None
    after_valid_to = service.get_relation_at(
        snap_v1.relation_id,
        valid_at=datetime(2025, 7, 1, tzinfo=UTC),
        observed_at=t2 + timedelta(hours=1),
    )
    assert after_valid_to is None

    # 校验非法时间区间拦截
    with pytest.raises(RelationValidationError):
        service.create_relation(
            source_entity_id=entities["oke"].id,
            target_entity_id=entities["nvda"].id,
            relation_type="POWERS",
            evidence_tier="B",
            valid_from=v_end,
            valid_to=v_start,
            actor="analyst_bob",
        )


def test_graph_service_blocks_unapproved_cd_promotion_and_audits_approval(
    db_session: Session,
) -> None:
    entities = _seed_sample_entities(db_session)
    service = GraphService(db_session)

    # 硬规则 1：模型输出严禁直接创建 A/B 正式关系
    with pytest.raises(RelationGovernanceError):
        service.create_relation(
            source_entity_id=entities["oke"].id,
            target_entity_id=entities["nvda"].id,
            relation_type="SUPPLIES_ENERGY_TO",
            evidence_tier="A",
            origin="model",
            actor="sonnet",
        )

    # 模型输出只能进入 C/D 候选队列
    cand = service.create_relation(
        source_entity_id=entities["oke"].id,
        target_entity_id=entities["nvda"].id,
        relation_type="SUPPLIES_ENERGY_TO",
        evidence_tier="C",
        confidence=0.65,
        origin="model",
        actor="sonnet",
        reason="Extracted from earnings call transcript",
    )
    assert cand.evidence_tier == "C"
    assert cand.approval_status == "pending_review"

    # 硬规则 2：严禁通过普通版本更新直接把 C/D 候选晋升为 A/B
    with pytest.raises(RelationGovernanceError):
        service.add_relation_version(
            cand.relation_id,
            evidence_tier="B",
            origin="human",
            actor="analyst_alice",
            reason="Attempted bypass without approve_relation",
        )

    # 硬规则 3：approve_relation 必须由真实人工 actor 执行，拒绝自动化 actor
    with pytest.raises(RelationGovernanceError):
        service.approve_relation(
            cand.relation_id,
            target_tier="B",
            actor="system",
        )
    with pytest.raises(RelationGovernanceError):
        service.approve_relation(
            cand.relation_id,
            target_tier="A",
            actor="sonnet",
        )

    # 合法人工确认：approve_relation 晋升为 A 并记录 AuditLog
    approved = service.approve_relation(
        cand.relation_id,
        target_tier="A",
        actor="analyst_alice",
        reason="Confirmed via 10-K filing",
    )
    assert approved.version == 2
    assert approved.evidence_tier == "A"
    assert approved.approval_status == "approved"
    assert approved.approved_by == "analyst_alice"

    # 校验 AuditLog 不可变记录
    logs = service.list_audit_logs(cand.relation_id)
    assert [log.action for log in logs] == ["create_relation", "approve_relation"]
    assert logs[1].actor == "analyst_alice"
    assert logs[1].details["from_tier"] == "C"
    assert logs[1].details["to_tier"] == "A"

    # 校验 X 等级证伪与查询过滤
    falsified = service.falsify_relation(
        cand.relation_id,
        actor="analyst_alice",
        reason="Contract cancelled in subsequent 8-K",
    )
    assert falsified.evidence_tier == "X"
    assert falsified.is_active is False
    assert falsified.approval_status == "falsified"

    active_results = service.query_relations(source_entity_id=entities["oke"].id)
    assert active_results == []

    all_results = service.query_relations(
        source_entity_id=entities["oke"].id,
        include_falsified=True,
    )
    assert len(all_results) == 1
    assert all_results[0].evidence_tier == "X"

    db_audit_count = len(
        db_session.scalars(select(AuditLog).where(AuditLog.category == "graph")).all()
    )
    assert db_audit_count == 3
