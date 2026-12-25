"""Phase E-02 & E-03 测试：T1 种子图幂等导入、审核流、SCIIE 1-2 跳传导与防前视。"""

from __future__ import annotations

from collections.abc import Iterator
from datetime import UTC, datetime

import pytest
from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import Session, sessionmaker

import domain.models.governance  # noqa: F401
import domain.models.ingestion  # noqa: F401
import domain.models.intelligence  # noqa: F401
import domain.models.market_forecast  # noqa: F401
import domain.models.universe  # noqa: F401
from domain.models.base import Base
from domain.models.governance import AuditLog
from domain.models.intelligence import Relation, RelationVersion
from domain.models.universe import Entity, Security
from importers.graph_seed import (
    DEFAULT_GRAPH_SEED_PATH,
    approve_relation,
    import_seed_graph,
    list_pending_relations,
    reject_relation,
    submit_candidate_relation,
)
from importers.universe_importer import (
    DEFAULT_SEED_PATH,
    DEFAULT_TAXONOMY_PATH,
    commit_universe_import,
)
from pipeline.sciie import SCIIEEngine


@pytest.fixture()
def seeded_session() -> Iterator[Session]:
    """创建已导入 109 研究资产宇宙的 SQLite 内存库会话。"""
    engine = create_engine("sqlite:///:memory:", future=True)
    Base.metadata.create_all(engine)
    session_factory = sessionmaker(bind=engine, expire_on_commit=False)
    with session_factory() as session:
        commit_universe_import(session, DEFAULT_SEED_PATH, DEFAULT_TAXONOMY_PATH)
        yield session
    engine.dispose()


def _entity_id_by_ticker(session: Session, ticker: str) -> int:
    eid = session.scalar(select(Security.entity_id).where(Security.ticker == ticker))
    assert eid is not None, f"Ticker {ticker} not found"
    return int(eid)


def test_seed_graph_idempotent_import(seeded_session: Session) -> None:
    first = import_seed_graph(seeded_session, DEFAULT_GRAPH_SEED_PATH)
    assert first.total_seed_relations >= 15
    assert first.relations_created == first.total_seed_relations
    assert first.relations_updated == 0
    assert first.relations_unchanged == 0
    assert first.versions_created == first.total_seed_relations

    assert seeded_session.scalar(select(func.count(Relation.id))) == first.total_seed_relations
    assert (
        seeded_session.scalar(select(func.count(RelationVersion.id)))
        == first.total_seed_relations
    )

    # 验证核心产业链关系均已入库且为 A/B 级
    required_pairs = [
        ("ASML", "TSM"),
        ("TSM", "NVDA"),
        ("TSM", "AMD"),
        ("TSM", "AVGO"),
        ("SKHYN", "NVDA"),
        ("MU", "NVDA"),
        ("VRT", "MSFT"),
        ("VRT", "AMZN"),
        ("ETN", "MSFT"),
        ("ETN", "AMZN"),
        ("VST", "MSFT"),
        ("VST", "AMZN"),
        ("OKLO", "MSFT"),
        ("OKLO", "AMZN"),
    ]
    for src_tkr, tgt_tkr in required_pairs:
        src_id = _entity_id_by_ticker(seeded_session, src_tkr)
        tgt_id = _entity_id_by_ticker(seeded_session, tgt_tkr)
        rel = seeded_session.scalar(
            select(Relation).where(
                Relation.source_entity_id == src_id,
                Relation.target_entity_id == tgt_id,
            )
        )
        assert rel is not None, f"Missing seed relation {src_tkr}->{tgt_tkr}"
        ver = seeded_session.scalar(
            select(RelationVersion).where(
                RelationVersion.relation_id == rel.id,
                RelationVersion.version == rel.current_version,
            )
        )
        assert ver is not None
        assert ver.evidence_tier in ("A", "B")

    # 幂等重导验证
    second = import_seed_graph(seeded_session, DEFAULT_GRAPH_SEED_PATH)
    assert second.relations_created == 0
    assert second.relations_updated == 0
    assert second.relations_unchanged == first.total_seed_relations
    assert second.versions_created == 0
    assert seeded_session.scalar(select(func.count(Relation.id))) == first.total_seed_relations
    assert (
        seeded_session.scalar(select(func.count(RelationVersion.id)))
        == first.total_seed_relations
    )


def test_review_queue_approve_and_reject_workflow(seeded_session: Session) -> None:
    import_seed_graph(seeded_session, DEFAULT_GRAPH_SEED_PATH)
    tsm_id = _entity_id_by_ticker(seeded_session, "TSM")
    qcom_id = _entity_id_by_ticker(seeded_session, "QCOM")
    intc_id = _entity_id_by_ticker(seeded_session, "INTC")

    c_item = submit_candidate_relation(
        seeded_session,
        source_entity_id=tsm_id,
        target_entity_id=qcom_id,
        relation_type="foundry_cowos_supply",
        evidence_tier="C",
        weight=0.65,
        confidence=0.70,
        mechanism="Snapdragon 3nm 晶圆代工",
        source_ref="QCOM 电话会纪要",
    )
    d_item = submit_candidate_relation(
        seeded_session,
        source_entity_id=tsm_id,
        target_entity_id=intc_id,
        relation_type="foundry_cowos_supply",
        evidence_tier="D",
        weight=0.40,
        confidence=0.40,
        mechanism="未核实外包传闻",
        source_ref="匿名市场传闻",
    )

    pending = list_pending_relations(seeded_session)
    pending_ids = {item.relation_id for item in pending}
    assert pending_ids == {c_item.relation_id, d_item.relation_id}

    # 审核通过 C 级候选晋升为 B 级
    approved = approve_relation(
        seeded_session,
        c_item.relation_id,
        new_tier="B",
        reviewer="lead_analyst",
        note="已交叉核实 10-K 供应商披露",
    )
    assert approved.new_version == 2
    assert approved.previous_tier == "C"
    assert approved.new_tier == "B"
    assert approved.review_status == "approved"
    assert approved.is_active is True

    # 驳回 D 级传闻，自动标记为 X 级并停用
    rejected = reject_relation(
        seeded_session,
        d_item.relation_id,
        reviewer="lead_analyst",
        reason="公司官方澄清传闻不实",
    )
    assert rejected.new_version == 2
    assert rejected.previous_tier == "D"
    assert rejected.new_tier == "X"
    assert rejected.review_status == "rejected"
    assert rejected.is_active is False

    # 待审核队列应为空，且审计日志已记录
    assert list_pending_relations(seeded_session) == []
    audit_actions = seeded_session.scalars(
        select(AuditLog.action).where(AuditLog.category == "graph_review")
    ).all()
    assert "approve_relation" in audit_actions
    assert "reject_relation" in audit_actions


def test_sciie_1_to_2_hop_transmission_and_multidim_matrix(seeded_session: Session) -> None:
    import_seed_graph(seeded_session, DEFAULT_GRAPH_SEED_PATH)
    engine = SCIIEEngine(seeded_session, hop_decay=0.65)
    as_of = datetime(2025, 1, 15, 12, 0, tzinfo=UTC)

    # TSM CoWoS 产能受限 -> 1 跳传导至 NVDA/AMD/AVGO/AAPL，2 跳传导至 MSFT/AMZN/META/GOOGL/ORCL/SMCI
    result = engine.analyze_impact(
        source_ticker="TSM",
        as_of_time=as_of,
        event_type="cowos_capacity_constraint",
        shock_direction="negative",
        shock_severity=0.90,
        event_evidence_tier="A",
        max_hops=2,
    )

    assert result.source_ticker == "TSM"
    assert len(result.hypothesis_paths) == 0
    assert len(result.formal_paths) > 0

    one_hop_targets = {
        p.entity_tickers[-1] for p in result.formal_paths if p.hop_count == 1
    }
    two_hop_targets = {
        p.entity_tickers[-1] for p in result.formal_paths if p.hop_count == 2
    }

    assert {"NVDA", "AMD", "AVGO", "AAPL"}.issubset(one_hop_targets)
    assert {"MSFT", "AMZN", "META", "GOOGL", "ORCL", "SMCI"}.issubset(two_hop_targets)

    # 验证多维影响矩阵不混成单一分数，且 1 跳衰减因子高于 2 跳
    matrix_by_ticker = {row.ticker: row for row in result.impact_matrix if row.ticker}
    nvda_row = matrix_by_ticker["NVDA"]
    msft_row = matrix_by_ticker["MSFT"]

    assert nvda_row.is_hypothesis is False
    assert nvda_row.credibility.path_evidence_tier == "A"
    assert nvda_row.transmission.min_hop_count == 1
    assert nvda_row.operational_impact.direction == "negative"
    assert nvda_row.operational_impact.capacity_constraint == "high"
    assert not hasattr(nvda_row, "total_score")

    assert msft_row.transmission.min_hop_count == 2
    assert nvda_row.transmission.attenuated_weight > msft_row.transmission.attenuated_weight
    assert any("双跳" in note for note in msft_row.industry_and_counter.counter_evidence)

    # 验证有限路径跳数限制：ASML 2 跳仅到 NVDA/AMD/AVGO/AAPL，不会越界到 3 跳 MSFT
    asml_result = engine.analyze_impact(
        source_ticker="ASML",
        as_of_time=as_of,
        max_hops=2,
    )
    asml_targets = {row.ticker for row in asml_result.impact_matrix}
    assert {"TSM", "NVDA", "AMD", "AVGO", "AAPL"}.issubset(asml_targets)
    assert "MSFT" not in asml_targets


def test_sciie_hypothesis_tagging_and_x_d_isolation(seeded_session: Session) -> None:
    import_seed_graph(seeded_session, DEFAULT_GRAPH_SEED_PATH)
    tsm_id = _entity_id_by_ticker(seeded_session, "TSM")
    mrvl_id = _entity_id_by_ticker(seeded_session, "MRVL")
    tsla_id = _entity_id_by_ticker(seeded_session, "TSLA")
    intc_id = _entity_id_by_ticker(seeded_session, "INTC")

    t0 = datetime(2025, 1, 10, 0, 0, tzinfo=UTC)

    # C 级假设关系：应进入 hypothesis_paths 且带 is_hypothesis=True
    submit_candidate_relation(
        seeded_session,
        source_entity_id=tsm_id,
        target_entity_id=mrvl_id,
        relation_type="foundry_cowos_supply",
        evidence_tier="C",
        weight=0.60,
        confidence=0.65,
        mechanism="定制 AI 互联芯片先进封装假设",
        observed_at=t0,
    )
    # D 级未核实关系：必须被彻底排除
    submit_candidate_relation(
        seeded_session,
        source_entity_id=tsm_id,
        target_entity_id=tsla_id,
        relation_type="foundry_cowos_supply",
        evidence_tier="D",
        weight=0.50,
        confidence=0.35,
        mechanism="Dojo 封装弱信号传闻",
        observed_at=t0,
    )
    # X 级已证伪关系（即使 is_active=True 也必须被排除）
    x_rel = Relation(
        source_entity_id=tsm_id,
        target_entity_id=intc_id,
        relation_type="foundry_cowos_supply",
        current_version=1,
        is_active=True,
    )
    seeded_session.add(x_rel)
    seeded_session.flush()
    seeded_session.add(
        RelationVersion(
            relation_id=x_rel.id,
            version=1,
            weight=0.80,
            confidence=0.90,
            evidence_tier="X",
            effective_at=t0,
            published_at=t0,
            observed_at=t0,
            attributes_json={"review_status": "rejected", "mechanism": "已证伪路径"},
        )
    )
    seeded_session.commit()

    engine = SCIIEEngine(seeded_session)
    res_with_hyp = engine.analyze_impact(
        source_ticker="TSM",
        as_of_time=datetime(2025, 1, 15, 0, 0, tzinfo=UTC),
        max_hops=1,
        include_hypotheses=True,
    )

    hyp_targets = {p.entity_tickers[-1] for p in res_with_hyp.hypothesis_paths}
    formal_targets = {p.entity_tickers[-1] for p in res_with_hyp.formal_paths}
    matrix_by_ticker = {row.ticker: row for row in res_with_hyp.impact_matrix if row.ticker}

    assert "MRVL" in hyp_targets
    assert "MRVL" not in formal_targets
    assert matrix_by_ticker["MRVL"].is_hypothesis is True
    assert matrix_by_ticker["MRVL"].credibility.path_evidence_tier == "C"

    # D 级 (TSLA) 与 X 级 (INTC) 必须完全隔离
    assert "TSLA" not in matrix_by_ticker
    assert "INTC" not in matrix_by_ticker

    # 关闭假设路径时，C 级也应被排除
    res_formal_only = engine.analyze_impact(
        source_ticker="TSM",
        as_of_time=datetime(2025, 1, 15, 0, 0, tzinfo=UTC),
        max_hops=1,
        include_hypotheses=False,
    )
    assert res_formal_only.hypothesis_paths == []
    assert all(row.ticker != "MRVL" for row in res_formal_only.impact_matrix)


def test_sciie_as_of_time_anti_lookahead_and_out_of_universe(seeded_session: Session) -> None:
    import_seed_graph(seeded_session, DEFAULT_GRAPH_SEED_PATH)
    engine = SCIIEEngine(seeded_session)

    # 1. MU -> NVDA 的 observed_from 为 2024-03-01T00:00:00Z
    #    在 2024-02-01 查询时严禁出现（防前视）
    before_mu = engine.analyze_impact(
        source_ticker="MU",
        as_of_time=datetime(2024, 2, 1, 0, 0, tzinfo=UTC),
        max_hops=2,
    )
    assert before_mu.formal_paths == []
    assert before_mu.impact_matrix == []

    #    在 2024-03-01 当天查询时可见
    on_mu = engine.analyze_impact(
        source_ticker="MU",
        as_of_time=datetime(2024, 3, 1, 0, 0, tzinfo=UTC),
        max_hops=2,
    )
    assert any(row.ticker == "NVDA" for row in on_mu.impact_matrix)

    # 2. 版本演化防前视：t1 提交 C 级，t2 审核晋升为 B 级
    tsm_id = _entity_id_by_ticker(seeded_session, "TSM")
    qcom_id = _entity_id_by_ticker(seeded_session, "QCOM")
    t1 = datetime(2025, 2, 1, 0, 0, tzinfo=UTC)
    t2 = datetime(2025, 2, 10, 0, 0, tzinfo=UTC)

    pending = submit_candidate_relation(
        seeded_session,
        source_entity_id=tsm_id,
        target_entity_id=qcom_id,
        relation_type="foundry_cowos_supply",
        evidence_tier="C",
        weight=0.60,
        confidence=0.65,
        observed_at=t1,
    )
    approve_relation(
        seeded_session,
        pending.relation_id,
        new_tier="B",
        reviewer="analyst",
        observed_at=t2,
    )

    # t1 快照只能看到 v1（C 级假设），看不到 t2 的 B 级晋升
    snap_t1 = engine.analyze_impact(source_ticker="TSM", as_of_time=t1, max_hops=1)
    qcom_t1 = next(r for r in snap_t1.impact_matrix if r.ticker == "QCOM")
    assert qcom_t1.is_hypothesis is True
    assert qcom_t1.credibility.path_evidence_tier == "C"

    # t2 快照看到 v2（B 级正式路径）
    snap_t2 = engine.analyze_impact(source_ticker="TSM", as_of_time=t2, max_hops=1)
    qcom_t2 = next(r for r in snap_t2.impact_matrix if r.ticker == "QCOM")
    assert qcom_t2.is_hypothesis is False
    assert qcom_t2.credibility.path_evidence_tier == "B"

    # 3. 清单外候选实体提示（事件提及 + 图谱中非清单实体）
    oou_entity = Entity(
        canonical_name="Ibiden Co., Ltd.",
        entity_type="COMPANY",
        is_public=True,
        sector_group="ABF 载板",
        aliases_json=["Ibiden"],
    )
    seeded_session.add(oou_entity)
    seeded_session.flush()
    nvda_id = _entity_id_by_ticker(seeded_session, "NVDA")
    oou_rel = Relation(
        source_entity_id=oou_entity.id,
        target_entity_id=nvda_id,
        relation_type="substrate_supply",
        current_version=1,
        is_active=True,
    )
    seeded_session.add(oou_rel)
    seeded_session.flush()
    seeded_session.add(
        RelationVersion(
            relation_id=oou_rel.id,
            version=1,
            weight=0.75,
            confidence=0.85,
            evidence_tier="B",
            effective_at=t1,
            published_at=t1,
            observed_at=t1,
            attributes_json={"review_status": "approved", "mechanism": "ABF 载板供应"},
        )
    )
    seeded_session.commit()

    # 从 TSM 出发并提及清单外实体 Lasertec；同时测试 Ibiden 不在清单内
    res_oou = engine.analyze_impact(
        source_ticker="TSM",
        as_of_time=t2,
        max_hops=1,
        mentioned_entities=["NVDA", "Lasertec", "Ibiden Co., Ltd."],
    )
    oou_names = {c.name_or_ticker: c for c in res_oou.out_of_universe_candidates}
    assert "NVDA" not in oou_names
    assert "Lasertec" in oou_names
    assert oou_names["Lasertec"].reason == "mentioned_entity_not_in_universe"
    assert "Ibiden Co., Ltd." in oou_names
    assert oou_names["Ibiden Co., Ltd."].reason == "entity_exists_but_not_in_active_universe"
