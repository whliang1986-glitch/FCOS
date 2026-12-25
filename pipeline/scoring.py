"""S1-S4 确定性重要性评分引擎（Phase D-05）。

功能特性：
1. 可编辑 S1-S4 影响度 x 证据质量矩阵与阈值。
2. 全局事件自动升级（macro_liquidity, war, policy, financial_stability, critical_infrastructure）。
3. “高影响 + 低证据”传闻进入待核实队列（pending_verification），并在 TTL 超时后自动降级。
4. 每日 S1 告警数量上限截断，防止告警疲劳。
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

if TYPE_CHECKING:
    from app.config_service import ScoringRulesConfig

SeverityTier = Literal["S1", "S2", "S3", "S4"]
ImpactBand = Literal["critical", "high", "medium", "low"]
EvidenceBand = Literal["high", "medium", "low"]
EvidenceTier = Literal["A", "B", "C", "D"]
VerificationStatus = Literal[
    "verified",
    "pending_verification",
    "downgraded_timeout",
    "not_required",
]

TIER_RANK: dict[SeverityTier, int] = {"S1": 1, "S2": 2, "S3": 3, "S4": 4}
RANK_TO_TIER: dict[int, SeverityTier] = {1: "S1", 2: "S2", 3: "S3", 4: "S4"}

GLOBAL_ESCALATION_DOMAINS: frozenset[str] = frozenset(
    {
        "macro_liquidity",
        "war",
        "policy",
        "financial_stability",
        "critical_infrastructure",
    }
)


def default_scoring_matrix() -> dict[ImpactBand, dict[EvidenceBand, SeverityTier]]:
    """返回默认的可编辑 S1-S4 规则矩阵（影响度 x 证据质量）。"""
    return {
        "critical": {"high": "S1", "medium": "S2", "low": "S3"},
        "high": {"high": "S2", "medium": "S2", "low": "S3"},
        "medium": {"high": "S3", "medium": "S3", "low": "S4"},
        "low": {"high": "S4", "medium": "S4", "low": "S4"},
    }


class ScoringConfig(BaseModel):
    """ScoringEngine 确定性配置（支持从 ScoringRulesConfig 转换与热编辑）。"""

    model_config = ConfigDict(extra="forbid")

    s1_min_score: float = Field(default=85.0, ge=0.0, le=100.0)
    s2_min_score: float = Field(default=65.0, ge=0.0, le=100.0)
    s3_min_score: float = Field(default=40.0, ge=0.0, le=100.0)
    s4_min_score: float = Field(default=0.0, ge=0.0, le=100.0)

    quote_containment_min: float = Field(default=0.90, ge=0.5, le=1.0)
    min_independent_sources_for_s1: int = Field(default=2, ge=1)
    low_evidence_downgrade_hours: int = Field(default=24, ge=1, le=168)
    daily_s1_cap: int = Field(default=5, ge=1, le=100)

    matrix: dict[ImpactBand, dict[EvidenceBand, SeverityTier]] = Field(
        default_factory=default_scoring_matrix
    )
    category_score_adjustments: dict[str, float] = Field(default_factory=dict)
    global_escalation_domains: frozenset[str] = Field(default=GLOBAL_ESCALATION_DOMAINS)

    @model_validator(mode="after")
    def _validate_thresholds(self) -> ScoringConfig:
        if not (
            self.s1_min_score > self.s2_min_score > self.s3_min_score >= self.s4_min_score
        ):
            raise ValueError(
                "severity thresholds must satisfy s1_min_score > s2_min_score "
                "> s3_min_score >= s4_min_score"
            )
        return self

    @classmethod
    def from_scoring_rules(
        cls,
        rules: ScoringRulesConfig,
        *,
        daily_s1_cap: int = 5,
        matrix: dict[ImpactBand, dict[EvidenceBand, SeverityTier]] | None = None,
        category_score_adjustments: dict[str, float] | None = None,
    ) -> ScoringConfig:
        """从配置中心的 ScoringRulesConfig 构造 ScoringConfig。"""
        return cls(
            s1_min_score=rules.severity_thresholds.s1_min_score,
            s2_min_score=rules.severity_thresholds.s2_min_score,
            s3_min_score=rules.severity_thresholds.s3_min_score,
            s4_min_score=rules.severity_thresholds.s4_min_score,
            quote_containment_min=rules.evidence_verification.quote_containment_min,
            min_independent_sources_for_s1=(
                rules.evidence_verification.min_independent_sources_for_s1
            ),
            low_evidence_downgrade_hours=(
                rules.evidence_verification.low_evidence_downgrade_hours
            ),
            daily_s1_cap=daily_s1_cap,
            matrix=matrix if matrix is not None else default_scoring_matrix(),
            category_score_adjustments=category_score_adjustments or {},
        )


class EventScoringInput(BaseModel):
    """输入 ScoringEngine 的标准化事件评分载荷。"""

    model_config = ConfigDict(extra="forbid")

    event_id: str = Field(min_length=1)
    headline: str = Field(min_length=1)
    category: str = Field(default="general", min_length=1)
    impact_score: float = Field(ge=0.0, le=100.0)
    evidence_tier: EvidenceTier = "B"
    independent_source_count: int = Field(default=1, ge=0)
    quote_containment_ratio: float = Field(default=1.0, ge=0.0, le=1.0)
    is_rumor: bool = False
    global_domains: list[str] = Field(default_factory=list)
    observed_at: datetime = Field(default_factory=lambda: datetime.now(UTC))
    ttl_hours_override: int | None = Field(default=None, ge=1, le=168)
    tickers: list[str] = Field(default_factory=list)
    summary: str = ""
    pricing_state: str = "unknown"
    data_gaps: list[str] = Field(default_factory=list)


class PendingVerificationItem(BaseModel):
    """待核实队列条目（高影响 + 低证据传闻）。"""

    model_config = ConfigDict(extra="forbid")

    event_id: str
    headline: str
    provisional_tier: SeverityTier
    downgraded_tier: SeverityTier
    observed_at: datetime
    expires_at: datetime
    status: Literal["pending_verification", "downgraded_timeout"]
    reason: str


class ScoredEvent(BaseModel):
    """单个事件的确定性评分结果。"""

    model_config = ConfigDict(extra="forbid")

    event_id: str
    headline: str
    category: str
    raw_impact_score: float
    adjusted_impact_score: float
    impact_band: ImpactBand
    evidence_band: EvidenceBand
    evidence_tier: EvidenceTier
    independent_source_count: int
    quote_containment_ratio: float
    base_tier: SeverityTier
    final_tier: SeverityTier
    global_escalated: bool = False
    escalated_domains: list[str] = Field(default_factory=list)
    verification_status: VerificationStatus = "not_required"
    verification_expires_at: datetime | None = None
    downgrade_reason: str | None = None
    s1_capped: bool = False
    cap_reason: str | None = None
    tickers: list[str] = Field(default_factory=list)
    summary: str = ""
    pricing_state: str = "unknown"
    data_gaps: list[str] = Field(default_factory=list)


class BatchScoringResult(BaseModel):
    """批量评分结果，含待核实队列与每日 S1 截断统计。"""

    model_config = ConfigDict(extra="forbid")

    scored_events: list[ScoredEvent]
    pending_verification_queue: list[PendingVerificationItem]
    s1_count: int
    s1_capped_count: int
    daily_s1_cap: int


def _clamp_score(score: float) -> float:
    return max(0.0, min(100.0, round(score, 4)))


def _step_tier(tier: SeverityTier, delta: int) -> SeverityTier:
    """按 delta 升降档（delta < 0 为升级，delta > 0 为降级），限制在 S1..S4。"""
    target_rank = max(1, min(4, TIER_RANK[tier] + delta))
    return RANK_TO_TIER[target_rank]


class ScoringEngine:
    """S1-S4 确定性规则引擎。"""

    def __init__(self, config: ScoringConfig | None = None) -> None:
        self._config = config or ScoringConfig()

    @property
    def config(self) -> ScoringConfig:
        """返回当前评分配置。"""
        return self._config

    def update_matrix_cell(
        self,
        impact_band: ImpactBand,
        evidence_band: EvidenceBand,
        tier: SeverityTier,
    ) -> None:
        """热编辑规则矩阵中的单个单元格。"""
        self._config.matrix[impact_band][evidence_band] = tier

    def set_category_adjustment(self, category: str, delta: float) -> None:
        """设置或更新特定事件类别的影响分微调值。"""
        self._config.category_score_adjustments[category] = delta

    def classify_impact_band(self, score: float) -> ImpactBand:
        """根据配置阈值将影响分映射为 critical/high/medium/low。"""
        if score >= self._config.s1_min_score:
            return "critical"
        if score >= self._config.s2_min_score:
            return "high"
        if score >= self._config.s3_min_score:
            return "medium"
        return "low"

    def classify_evidence_band(self, event: EventScoringInput) -> EvidenceBand:
        """根据证据等级、独立信源数、引用校验率与传闻标记判定证据质量。"""
        quote_ok = event.quote_containment_ratio >= self._config.quote_containment_min
        if event.is_rumor or event.evidence_tier in {"C", "D"} or not quote_ok:
            return "low"
        if (
            event.evidence_tier == "A"
            and event.independent_source_count >= self._config.min_independent_sources_for_s1
        ):
            return "high"
        if (
            event.evidence_tier == "B"
            and event.independent_source_count >= self._config.min_independent_sources_for_s1
        ):
            return "high"
        return "medium"

    def score_event(
        self,
        event: EventScoringInput,
        *,
        as_of: datetime | None = None,
    ) -> ScoredEvent:
        """对单个事件执行确定性评分、全局升级与传闻待核实/超时降级判定。"""
        eval_time = as_of or datetime.now(UTC)
        adj = self._config.category_score_adjustments.get(event.category, 0.0)
        adjusted_score = _clamp_score(event.impact_score + adj)

        impact_band = self.classify_impact_band(adjusted_score)
        evidence_band = self.classify_evidence_band(event)
        base_tier = self._config.matrix[impact_band][evidence_band]
        current_tier = base_tier

        # 1. 全局事件升级（仅针对指定核心宏观/系统性风险域）
        matched_domains = [
            d for d in event.global_domains if d in self._config.global_escalation_domains
        ]
        global_escalated = len(matched_domains) > 0
        if global_escalated:
            escalated = _step_tier(current_tier, -1)
            # 低证据传闻即使触发全局域升级，也不得未经核实直接进入 S1
            if evidence_band == "low" and escalated == "S1":
                escalated = "S2"
            current_tier = escalated

        # 2. “高影响 + 低证据”传闻进待核实队列并处理 TTL 超时降级
        verification_status: VerificationStatus = (
            "verified" if evidence_band in {"high", "medium"} else "not_required"
        )
        verification_expires_at: datetime | None = None
        downgrade_reason: str | None = None

        is_high_impact = impact_band in {"critical", "high"}
        if is_high_impact and evidence_band == "low":
            ttl_hours = (
                event.ttl_hours_override
                if event.ttl_hours_override is not None
                else self._config.low_evidence_downgrade_hours
            )
            observed_utc = (
                event.observed_at.replace(tzinfo=UTC)
                if event.observed_at.tzinfo is None
                else event.observed_at.astimezone(UTC)
            )
            eval_utc = (
                eval_time.replace(tzinfo=UTC)
                if eval_time.tzinfo is None
                else eval_time.astimezone(UTC)
            )
            verification_expires_at = observed_utc + timedelta(hours=ttl_hours)

            if eval_utc >= verification_expires_at:
                verification_status = "downgraded_timeout"
                current_tier = _step_tier(current_tier, 1)
                downgrade_reason = (
                    f"高影响低证据传闻超过 {ttl_hours}h TTL 未获独立证实，自动降级为 {current_tier}"
                )
            else:
                verification_status = "pending_verification"

        return ScoredEvent(
            event_id=event.event_id,
            headline=event.headline,
            category=event.category,
            raw_impact_score=event.impact_score,
            adjusted_impact_score=adjusted_score,
            impact_band=impact_band,
            evidence_band=evidence_band,
            evidence_tier=event.evidence_tier,
            independent_source_count=event.independent_source_count,
            quote_containment_ratio=event.quote_containment_ratio,
            base_tier=base_tier,
            final_tier=current_tier,
            global_escalated=global_escalated,
            escalated_domains=matched_domains,
            verification_status=verification_status,
            verification_expires_at=verification_expires_at,
            downgrade_reason=downgrade_reason,
            tickers=list(event.tickers),
            summary=event.summary,
            pricing_state=event.pricing_state,
            data_gaps=list(event.data_gaps),
        )

    def score_batch(
        self,
        events: list[EventScoringInput],
        *,
        as_of: datetime | None = None,
    ) -> BatchScoringResult:
        """批量评分并执行每日 S1 告警上限截断与待核实队列汇总。"""
        eval_time = as_of or datetime.now(UTC)
        scored = [self.score_event(event, as_of=eval_time) for event in events]
        event_by_id = {event.event_id: event for event in events}

        # 每日 S1 告警上限截断：全局升级优先 -> 调整后影响分降序 -> 独立信源数降序 -> event_id 升序
        s1_candidates = [item for item in scored if item.final_tier == "S1"]
        s1_candidates.sort(
            key=lambda x: (
                0 if x.global_escalated else 1,
                -x.adjusted_impact_score,
                -x.independent_source_count,
                x.event_id,
            )
        )

        s1_capped_count = 0
        cap = self._config.daily_s1_cap
        for idx, item in enumerate(s1_candidates):
            if idx >= cap:
                item.final_tier = "S2"
                item.s1_capped = True
                item.cap_reason = f"超出每日 S1 告警上限 ({cap})，截断降级为 S2"
                s1_capped_count += 1

        # 汇总待核实队列（包含仍在等待以及刚刚超时降级的传闻）
        pending_queue: list[PendingVerificationItem] = []
        for item in scored:
            if (
                item.verification_status in {"pending_verification", "downgraded_timeout"}
                and item.verification_expires_at is not None
            ):
                src = event_by_id[item.event_id]
                downgraded_tier = (
                    item.final_tier
                    if item.verification_status == "downgraded_timeout"
                    else _step_tier(item.final_tier, 1)
                )
                reason = (
                    item.downgrade_reason
                    if item.downgrade_reason is not None
                    else "高影响低证据传闻，等待独立信源或原文锚点核实"
                )
                pending_queue.append(
                    PendingVerificationItem(
                        event_id=item.event_id,
                        headline=item.headline,
                        provisional_tier=item.base_tier,
                        downgraded_tier=downgraded_tier,
                        observed_at=src.observed_at,
                        expires_at=item.verification_expires_at,
                        status=item.verification_status,
                        reason=reason,
                    )
                )

        # 按 S1 -> S2 -> S3 -> S4 排序输出
        scored.sort(
            key=lambda x: (
                TIER_RANK[x.final_tier],
                0 if x.global_escalated else 1,
                -x.adjusted_impact_score,
                x.event_id,
            )
        )

        s1_count = sum(1 for item in scored if item.final_tier == "S1")
        return BatchScoringResult(
            scored_events=scored,
            pending_verification_queue=pending_queue,
            s1_count=s1_count,
            s1_capped_count=s1_capped_count,
            daily_s1_cap=cap,
        )
