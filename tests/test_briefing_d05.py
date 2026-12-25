"""Phase D-05 测试：S1-S4 规则引擎与美东 07:30 盘前简报 v0。"""

from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta

import pytest

from app.briefing import (
    BriefingAnchor,
    BriefingEventInput,
    EvidenceConflict,
    PremarketBriefingGenerator,
)
from app.config_service import (
    DeduplicationConfig,
    EvidenceVerificationConfig,
    PricingStateConfig,
    ScoringRulesConfig,
    SeverityThresholdsConfig,
)
from pipeline.scoring import (
    GLOBAL_ESCALATION_DOMAINS,
    EventScoringInput,
    ScoringConfig,
    ScoringEngine,
)


def test_scoring_matrix_s1_to_s4_and_editable_rules() -> None:
    """验证 S1-S4 默认矩阵判定及可编辑矩阵热更新。"""
    engine = ScoringEngine()
    now = datetime(2026, 11, 16, 12, 0, tzinfo=UTC)

    s1_event = EventScoringInput(
        event_id="EVT-S1",
        headline="NVDA raises Q4 data center guidance by 18%",
        category="财报指引",
        impact_score=90.0,
        evidence_tier="A",
        independent_source_count=2,
        quote_containment_ratio=0.95,
        observed_at=now,
    )
    s2_event = EventScoringInput(
        event_id="EVT-S2",
        headline="TSMC CoWoS capacity expansion ahead of schedule",
        category="产业链",
        impact_score=75.0,
        evidence_tier="A",
        independent_source_count=2,
        quote_containment_ratio=0.92,
        observed_at=now,
    )
    s3_event = EventScoringInput(
        event_id="EVT-S3",
        headline="Mid-cap analog supplier signs regional distribution deal",
        category="产业链",
        impact_score=50.0,
        evidence_tier="B",
        independent_source_count=1,
        quote_containment_ratio=0.95,
        observed_at=now,
    )
    s4_event = EventScoringInput(
        event_id="EVT-S4",
        headline="Minor conference attendance note",
        category="general",
        impact_score=20.0,
        evidence_tier="B",
        independent_source_count=1,
        quote_containment_ratio=0.95,
        observed_at=now,
    )

    assert engine.score_event(s1_event, as_of=now).final_tier == "S1"
    assert engine.score_event(s2_event, as_of=now).final_tier == "S2"
    assert engine.score_event(s3_event, as_of=now).final_tier == "S3"
    assert engine.score_event(s4_event, as_of=now).final_tier == "S4"

    # 测试可编辑矩阵与类别分值调整
    engine.update_matrix_cell("high", "high", "S1")
    assert engine.score_event(s2_event, as_of=now).final_tier == "S1"

    engine.set_category_adjustment("产业链", -30.0)
    adjusted = engine.score_event(s2_event, as_of=now)
    assert adjusted.adjusted_impact_score == 45.0
    assert adjusted.impact_band == "medium"
    assert adjusted.final_tier == "S3"


def test_scoring_config_from_config_service_rules() -> None:
    """验证从 ScoringRulesConfig 构建 ScoringConfig。"""
    rules = ScoringRulesConfig(
        severity_thresholds=SeverityThresholdsConfig(
            s1_min_score=88.0,
            s2_min_score=68.0,
            s3_min_score=42.0,
            s4_min_score=0.0,
        ),
        evidence_verification=EvidenceVerificationConfig(
            quote_containment_min=0.92,
            min_independent_sources_for_s1=3,
            low_evidence_downgrade_hours=12,
        ),
        deduplication=DeduplicationConfig(),
        pricing_state=PricingStateConfig(),
    )
    cfg = ScoringConfig.from_scoring_rules(rules, daily_s1_cap=3)
    assert cfg.s1_min_score == 88.0
    assert cfg.min_independent_sources_for_s1 == 3
    assert cfg.low_evidence_downgrade_hours == 12
    assert cfg.daily_s1_cap == 3


@pytest.mark.parametrize(
    "domain",
    [
        "macro_liquidity",
        "war",
        "policy",
        "financial_stability",
        "critical_infrastructure",
    ],
)
def test_global_event_escalation_all_domains(domain: str) -> None:
    """验证五类全局系统性事件域均触发自动升级。"""
    assert domain in GLOBAL_ESCALATION_DOMAINS
    engine = ScoringEngine()
    now = datetime(2026, 11, 16, 12, 0, tzinfo=UTC)

    ev = EventScoringInput(
        event_id=f"EVT-{domain}",
        headline=f"Global shock in {domain}",
        category="宏观政策",
        impact_score=75.0,
        evidence_tier="A",
        independent_source_count=2,
        quote_containment_ratio=0.95,
        global_domains=[domain],
        observed_at=now,
    )
    scored = engine.score_event(ev, as_of=now)
    assert scored.base_tier == "S2"
    assert scored.final_tier == "S1"
    assert scored.global_escalated is True
    assert scored.escalated_domains == [domain]


def test_rumor_pending_verification_and_ttl_timeout_downgrade() -> None:
    """验证高影响+低证据传闻进入待核实队列，并在 TTL 超时后自动降级。"""
    engine = ScoringEngine(ScoringConfig(low_evidence_downgrade_hours=24))
    observed = datetime(2026, 11, 15, 10, 0, tzinfo=UTC)

    rumor = EventScoringInput(
        event_id="EVT-RUMOR-1",
        headline="Unconfirmed rumor of export ban expansion",
        category="政策监管",
        impact_score=90.0,
        evidence_tier="C",
        independent_source_count=1,
        quote_containment_ratio=0.80,
        is_rumor=True,
        observed_at=observed,
    )

    # TTL 未到期：保留在待核实队列，不降级
    within_ttl = engine.score_batch([rumor], as_of=observed + timedelta(hours=12))
    item_within = within_ttl.scored_events[0]
    assert item_within.verification_status == "pending_verification"
    assert item_within.final_tier == "S3"
    assert len(within_ttl.pending_verification_queue) == 1
    assert within_ttl.pending_verification_queue[0].status == "pending_verification"

    # TTL 到期后：自动降级并记录原因
    after_ttl = engine.score_batch([rumor], as_of=observed + timedelta(hours=25))
    item_after = after_ttl.scored_events[0]
    assert item_after.verification_status == "downgraded_timeout"
    assert item_after.final_tier == "S4"
    assert item_after.downgrade_reason is not None
    assert "24h TTL" in item_after.downgrade_reason
    assert after_ttl.pending_verification_queue[0].status == "downgraded_timeout"


def test_daily_s1_alert_cap_truncation() -> None:
    """验证每日 S1 告警上限截断与确定性优先级排序。"""
    engine = ScoringEngine(ScoringConfig(daily_s1_cap=2))
    now = datetime(2026, 11, 16, 12, 0, tzinfo=UTC)

    events = [
        EventScoringInput(
            event_id="EVT-1",
            headline="Earnings beat A",
            impact_score=88.0,
            evidence_tier="A",
            independent_source_count=2,
            observed_at=now,
        ),
        EventScoringInput(
            event_id="EVT-2",
            headline="Earnings beat B",
            impact_score=95.0,
            evidence_tier="A",
            independent_source_count=3,
            observed_at=now,
        ),
        EventScoringInput(
            event_id="EVT-3",
            headline="Macro liquidity emergency",
            impact_score=78.0,
            evidence_tier="A",
            independent_source_count=2,
            global_domains=["macro_liquidity"],
            observed_at=now,
        ),
    ]

    batch = engine.score_batch(events, as_of=now)
    assert batch.s1_count == 2
    assert batch.s1_capped_count == 1
    assert batch.daily_s1_cap == 2

    by_id = {e.event_id: e for e in batch.scored_events}
    # 全局升级的 EVT-3 与最高分的 EVT-2 保留为 S1，EVT-1 被截断降级为 S2
    assert by_id["EVT-3"].final_tier == "S1"
    assert by_id["EVT-2"].final_tier == "S1"
    assert by_id["EVT-1"].final_tier == "S2"
    assert by_id["EVT-1"].s1_capped is True
    assert by_id["EVT-1"].cap_reason is not None


def test_premarket_briefing_generator_markdown_json_and_quick_review() -> None:
    """验证盘前简报 S1->S2->S3 排序、数据缺口/冲突标注、07:30 ET 与 1 行快捷纠错命令。"""
    engine = ScoringEngine(ScoringConfig(daily_s1_cap=5))
    now = datetime(2026, 11, 16, 12, 30, tzinfo=UTC)  # 07:30 EST

    raw_events = [
        EventScoringInput(
            event_id="EVT-103",
            headline="Minor supplier update",
            category="产业链",
            impact_score=45.0,
            evidence_tier="B",
            independent_source_count=1,
            tickers=["COHR"],
            observed_at=now,
        ),
        EventScoringInput(
            event_id="EVT-101",
            headline="Fed emergency liquidity facility expansion",
            category="宏观流动性",
            impact_score=92.0,
            evidence_tier="A",
            independent_source_count=3,
            global_domains=["macro_liquidity"],
            tickers=["SPY", "QQQ"],
            pricing_state="partially_priced",
            observed_at=now,
        ),
        EventScoringInput(
            event_id="EVT-102",
            headline="USAR rare earth permit rumor",
            category="产业链",
            impact_score=78.0,
            evidence_tier="C",
            independent_source_count=1,
            quote_containment_ratio=0.75,
            is_rumor=True,
            tickers=["USAR"],
            data_gaps=["小市值标的 USAR 盘前流动性覆盖不足"],
            observed_at=now - timedelta(hours=2),
        ),
        EventScoringInput(
            event_id="EVT-104",
            headline="Routine filing",
            category="general",
            impact_score=15.0,
            evidence_tier="B",
            observed_at=now,
        ),
    ]

    batch = engine.score_batch(raw_events, as_of=now)
    briefing_inputs: list[BriefingEventInput] = []
    for scored in batch.scored_events:
        anchors = (
            [
                BriefingAnchor(
                    anchor_id="P001",
                    source_name="Federal Reserve",
                    quote_text=(
                        "The Federal Reserve announced an expansion of liquidity operations."
                    ),
                )
            ]
            if scored.event_id == "EVT-101"
            else []
        )
        conflicts = (
            [
                EvidenceConflict(
                    conflict_id="CONF-1",
                    claim_a="某行业媒体称矿权审批已冻结",
                    claim_b="公司上季度 10-Q 披露审批仍在正常推进",
                    conflict_type="contradiction",
                    resolution_status="unresolved",
                )
            ]
            if scored.event_id == "EVT-102"
            else []
        )
        briefing_inputs.append(
            BriefingEventInput.from_scored_event(
                scored,
                anchors=anchors,
                evidence_conflicts=conflicts,
            )
        )

    generator = PremarketBriefingGenerator()
    report = generator.generate(
        briefing_inputs,
        trading_date="2026-11-16",
        generated_at=now,
        global_data_gaps=["小市值标的 NNE, VKTX 缺少盘前做市商报价"],
    )

    assert report.scheduled_time_et == "07:30"
    assert report.generated_at_et.hour == 7
    assert report.generated_at_et.minute == 30
    assert report.stats.s1_count == 1
    assert report.stats.s2_count == 0
    assert report.stats.s3_count == 2
    assert report.stats.s4_omitted_count == 1
    assert report.stats.pending_verification_count == 1
    assert report.stats.conflicts_count == 1
    assert [item.event_id for item in report.items] == ["EVT-101", "EVT-102", "EVT-103"]

    # 每条简报必须包含 1 行 CLI 快捷纠错命令
    for item in report.items:
        assert "\n" not in item.quick_review_command
        assert item.quick_review_command.startswith("fcos review --event-id ")
        assert f"--tier {item.tier}" in item.quick_review_command
        assert f"--category {item.category}" in item.quick_review_command
        assert item.quick_review_command in report.markdown

    # 验证 Markdown 与 JSON 输出包含数据缺口与证据冲突
    assert "07:30 ET" in report.markdown
    assert "数据缺口" in report.markdown
    assert "证据冲突" in report.markdown
    assert "USAR" in report.markdown
    assert "NNE, VKTX" in report.markdown

    parsed_json = json.loads(generator.to_json(report))
    assert parsed_json["briefing_id"] == "premarket-2026-11-16"
    assert len(parsed_json["items"]) == 3
    assert len(parsed_json["data_gaps"]) >= 2
    assert len(parsed_json["evidence_conflicts"]) == 1
