"""美东 07:30 盘前简报生成器（Phase D-05）。

功能特性：
1. 按 S1 -> S2 -> S3 严格排序生成美东 07:30 盘前简报（Markdown + 结构化 JSON）。
2. 显式标注数据缺口（小市值覆盖不足、行情缺失、待核实传闻）与证据冲突。
3. 为每条简报附带 1 行 CLI 快捷纠错指令（如
   `fcos review --event-id <id> --tier S2 --category 产业链`），
   以便试运行期间低摩擦沉淀回归样本。
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any, Literal
from zoneinfo import ZoneInfo

from pydantic import BaseModel, ConfigDict, Field

from pipeline.scoring import TIER_RANK, ScoredEvent, SeverityTier, VerificationStatus

ET_ZONE = ZoneInfo("America/New_York")
BriefingTier = Literal["S1", "S2", "S3"]


class BriefingAnchor(BaseModel):
    """原文段落锚点引用。"""

    model_config = ConfigDict(extra="forbid")

    anchor_id: str = Field(min_length=1)
    source_name: str = Field(min_length=1)
    quote_text: str = Field(min_length=1)


class EvidenceConflict(BaseModel):
    """证据/主张冲突记录。"""

    model_config = ConfigDict(extra="forbid")

    conflict_id: str = Field(min_length=1)
    claim_a: str = Field(min_length=1)
    claim_b: str = Field(min_length=1)
    conflict_type: str = Field(default="contradiction", min_length=1)
    resolution_status: str = Field(default="unresolved", min_length=1)


class BriefingEventInput(BaseModel):
    """简报生成器输入事件结构。"""

    model_config = ConfigDict(extra="forbid")

    event_id: str = Field(min_length=1)
    headline: str = Field(min_length=1)
    summary: str = ""
    tier: SeverityTier
    category: str = Field(default="general", min_length=1)
    tickers: list[str] = Field(default_factory=list)
    impact_score: float = Field(ge=0.0, le=100.0)
    evidence_tier: str = "B"
    verification_status: VerificationStatus = "not_required"
    pricing_state: str = "unknown"
    global_escalated: bool = False
    escalated_domains: list[str] = Field(default_factory=list)
    s1_capped: bool = False
    anchors: list[BriefingAnchor] = Field(default_factory=list)
    data_gaps: list[str] = Field(default_factory=list)
    evidence_conflicts: list[EvidenceConflict] = Field(default_factory=list)

    @classmethod
    def from_scored_event(
        cls,
        scored: ScoredEvent,
        *,
        anchors: list[BriefingAnchor] | None = None,
        evidence_conflicts: list[EvidenceConflict] | None = None,
        extra_data_gaps: list[str] | None = None,
    ) -> BriefingEventInput:
        """从 ScoringEngine 的 ScoredEvent 构造简报输入条目。"""
        gaps = list(scored.data_gaps)
        if extra_data_gaps:
            gaps.extend(extra_data_gaps)
        if scored.verification_status == "pending_verification":
            gaps.append("待核实传闻：尚缺独立第二信源或完整原文锚点确认")
        elif scored.verification_status == "downgraded_timeout":
            gaps.append("低证据超时降级：TTL 到期仍未获独立证实")

        return cls(
            event_id=scored.event_id,
            headline=scored.headline,
            summary=scored.summary,
            tier=scored.final_tier,
            category=scored.category,
            tickers=list(scored.tickers),
            impact_score=scored.adjusted_impact_score,
            evidence_tier=scored.evidence_tier,
            verification_status=scored.verification_status,
            pricing_state=scored.pricing_state,
            global_escalated=scored.global_escalated,
            escalated_domains=list(scored.escalated_domains),
            s1_capped=scored.s1_capped,
            anchors=anchors or [],
            data_gaps=gaps,
            evidence_conflicts=evidence_conflicts or [],
        )


class BriefingItem(BaseModel):
    """简报中单条已格式化事件。"""

    model_config = ConfigDict(extra="forbid")

    rank: int
    event_id: str
    tier: BriefingTier
    headline: str
    summary: str
    category: str
    tickers: list[str]
    impact_score: float
    evidence_tier: str
    verification_status: VerificationStatus
    pricing_state: str
    global_escalated: bool
    escalated_domains: list[str]
    s1_capped: bool
    anchors: list[BriefingAnchor]
    data_gaps: list[str]
    evidence_conflicts: list[EvidenceConflict]
    quick_review_command: str


class BriefingStats(BaseModel):
    """盘前简报汇总统计。"""

    model_config = ConfigDict(extra="forbid")

    s1_count: int = 0
    s2_count: int = 0
    s3_count: int = 0
    s4_omitted_count: int = 0
    s1_capped_count: int = 0
    pending_verification_count: int = 0
    data_gaps_count: int = 0
    conflicts_count: int = 0


class ShadowBriefingObservation(BaseModel):
    """盘前简报附带的 v2.1 量化 Shadow 观测摘要（仅观测展示，不干预简报事件分级）。"""

    model_config = ConfigDict(extra="forbid")

    beta_estimator_active: str = "static"
    calibration_ready: bool = False
    effective_sample_size: float = Field(default=0.0, ge=0.0)
    min_ess: int = Field(default=60, ge=1)
    market_regimes: list[dict[str, Any]] = Field(default_factory=list)
    event_intensity_note: str | None = None


class BriefingReport(BaseModel):
    """盘前简报完整结构化输出（含 JSON 与 Markdown）。"""

    model_config = ConfigDict(extra="forbid")

    briefing_id: str
    trading_date: str
    scheduled_time_et: str = "07:30"
    generated_at_et: datetime
    stats: BriefingStats
    sections: dict[BriefingTier, list[BriefingItem]]
    items: list[BriefingItem]
    data_gaps: list[str]
    evidence_conflicts: list[EvidenceConflict]
    pending_verification_event_ids: list[str]
    shadow_observation: ShadowBriefingObservation | None = None
    markdown: str


def _format_cli_arg(value: str) -> str:
    """保持 CLI 参数单行且安全（含空格时加双引号）。"""
    clean = " ".join(value.split())
    if any(ch.isspace() for ch in clean):
        return f'"{clean}"'
    return clean


def build_quick_review_command(
    *,
    event_id: str,
    tier: str,
    category: str,
    cli_prefix: str = "fcos review",
) -> str:
    """生成 1 行 CLI 快捷纠错指令。"""
    return (
        f"{cli_prefix} --event-id {_format_cli_arg(event_id)} "
        f"--tier {_format_cli_arg(tier)} "
        f"--category {_format_cli_arg(category)}"
    )


class PremarketBriefingGenerator:
    """美东 07:30 盘前简报生成器（Markdown + 结构化 JSON）。"""

    def __init__(
        self,
        *,
        scheduled_time_et: str = "07:30",
        cli_prefix: str = "fcos review",
    ) -> None:
        self._scheduled_time_et = scheduled_time_et
        self._cli_prefix = cli_prefix

    def generate(
        self,
        events: list[BriefingEventInput],
        *,
        trading_date: str | None = None,
        generated_at: datetime | None = None,
        global_data_gaps: list[str] | None = None,
        shadow_observation: ShadowBriefingObservation | None = None,
    ) -> BriefingReport:
        """按 S1 -> S2 -> S3 生成盘前简报结构化对象与 Markdown。"""
        now_utc = generated_at or datetime.now(UTC)
        if now_utc.tzinfo is None:
            now_utc = now_utc.replace(tzinfo=UTC)
        generated_at_et = now_utc.astimezone(ET_ZONE)
        resolved_date = trading_date or generated_at_et.strftime("%Y-%m-%d")

        # 过滤出 S1-S3 并严格按 S1 -> S2 -> S3，再按全局升级、影响分降序、event_id 升序排列
        s4_omitted = sum(1 for e in events if e.tier == "S4")
        eligible = [e for e in events if e.tier in {"S1", "S2", "S3"}]
        eligible.sort(
            key=lambda e: (
                TIER_RANK[e.tier],
                0 if e.global_escalated else 1,
                -e.impact_score,
                e.event_id,
            )
        )

        sections: dict[BriefingTier, list[BriefingItem]] = {"S1": [], "S2": [], "S3": []}
        flat_items: list[BriefingItem] = []
        aggregated_gaps: list[str] = list(global_data_gaps or [])
        aggregated_conflicts: list[EvidenceConflict] = []
        pending_ids: list[str] = []

        for idx, ev in enumerate(eligible, start=1):
            tier_key: BriefingTier = (
                "S1" if ev.tier == "S1" else ("S2" if ev.tier == "S2" else "S3")
            )
            cmd = build_quick_review_command(
                event_id=ev.event_id,
                tier=tier_key,
                category=ev.category,
                cli_prefix=self._cli_prefix,
            )
            item = BriefingItem(
                rank=idx,
                event_id=ev.event_id,
                tier=tier_key,
                headline=ev.headline,
                summary=ev.summary,
                category=ev.category,
                tickers=list(ev.tickers),
                impact_score=ev.impact_score,
                evidence_tier=ev.evidence_tier,
                verification_status=ev.verification_status,
                pricing_state=ev.pricing_state,
                global_escalated=ev.global_escalated,
                escalated_domains=list(ev.escalated_domains),
                s1_capped=ev.s1_capped,
                anchors=list(ev.anchors),
                data_gaps=list(ev.data_gaps),
                evidence_conflicts=list(ev.evidence_conflicts),
                quick_review_command=cmd,
            )
            sections[tier_key].append(item)
            flat_items.append(item)

            for gap in ev.data_gaps:
                aggregated_gaps.append(f"[{ev.event_id}] {gap}")
            aggregated_conflicts.extend(ev.evidence_conflicts)
            if ev.verification_status == "pending_verification":
                pending_ids.append(ev.event_id)

        stats = BriefingStats(
            s1_count=len(sections["S1"]),
            s2_count=len(sections["S2"]),
            s3_count=len(sections["S3"]),
            s4_omitted_count=s4_omitted,
            s1_capped_count=sum(1 for item in flat_items if item.s1_capped),
            pending_verification_count=len(pending_ids),
            data_gaps_count=len(aggregated_gaps),
            conflicts_count=len(aggregated_conflicts),
        )

        briefing_id = f"premarket-{resolved_date}"
        report = BriefingReport(
            briefing_id=briefing_id,
            trading_date=resolved_date,
            scheduled_time_et=self._scheduled_time_et,
            generated_at_et=generated_at_et,
            stats=stats,
            sections=sections,
            items=flat_items,
            data_gaps=aggregated_gaps,
            evidence_conflicts=aggregated_conflicts,
            pending_verification_event_ids=pending_ids,
            shadow_observation=shadow_observation,
            markdown="",
        )
        markdown = self.to_markdown(report)
        return report.model_copy(update={"markdown": markdown})

    def to_markdown(self, report: BriefingReport) -> str:
        """将结构化盘前简报渲染为 Markdown 文本。"""
        lines: list[str] = [
            f"# FCOS 盘前简报 ({report.trading_date} {report.scheduled_time_et} ET)",
            "",
            f"- 简报编号: `{report.briefing_id}`",
            f"- 生成时间 (ET): `{report.generated_at_et.isoformat()}`",
            (
                f"- 统计: S1={report.stats.s1_count} | S2={report.stats.s2_count} | "
                f"S3={report.stats.s3_count} | S4(略过)={report.stats.s4_omitted_count} | "
                f"待核实={report.stats.pending_verification_count} | "
                f"数据缺口={report.stats.data_gaps_count} | "
                f"证据冲突={report.stats.conflicts_count}"
            ),
            "",
        ]

        if report.shadow_observation is not None:
            obs = report.shadow_observation
            cal_state = "READY" if obs.calibration_ready else "LOCKED (未校准启发式)"
            lines.extend(
                [
                    "## 量化 Shadow 观测摘要（仅观测不控权）",
                    (
                        f"- 生产 Beta 估计器: `{obs.beta_estimator_active}` | "
                        f"校准门控: `{cal_state}` "
                        f"(ESS={obs.effective_sample_size:.1f}/{obs.min_ess})"
                    ),
                ]
            )
            for reg in obs.market_regimes:
                tkr = reg.get("ticker", "N/A")
                vol_r = reg.get("vol_quantile_regime", "normal")
                hmm_r = reg.get("hmm_dominant_regime", "not_estimable")
                ewma_v = reg.get("ewma_volatility")
                vol_str = f"{float(ewma_v):.2%}" if isinstance(ewma_v, int | float) else "N/A"
                lines.append(
                    f"- `{tkr}` 体制观测: 波动分位=`{vol_r}` | 因果 HMM=`{hmm_r}` | "
                    f"EWMA 波动=`{vol_str}`"
                )
            if obs.event_intensity_note:
                lines.append(f"- 事件到达强度（探索）: {obs.event_intensity_note}")
            lines.append("")

        tier_titles: dict[BriefingTier, str] = {
            "S1": "## S1 核心突发与系统性事件",
            "S2": "## S2 重要跟踪事件",
            "S3": "## S3 一般行业与主题事件",
        }

        for tier in ("S1", "S2", "S3"):
            tier_key: BriefingTier = tier
            lines.append(tier_titles[tier_key])
            tier_items = report.sections[tier_key]
            if not tier_items:
                lines.append("_本档位今日无事件。_")
                lines.append("")
                continue

            for item in tier_items:
                tickers_str = ", ".join(item.tickers) if item.tickers else "MACRO/GLOBAL"
                flags: list[str] = []
                if item.global_escalated:
                    flags.append(f"全局升级:{','.join(item.escalated_domains)}")
                if item.s1_capped:
                    flags.append("S1上限截断降级")
                if item.verification_status == "pending_verification":
                    flags.append("待核实传闻")
                elif item.verification_status == "downgraded_timeout":
                    flags.append("超时降级")
                flag_suffix = f" [{' | '.join(flags)}]" if flags else ""

                lines.append(
                    f"### {item.rank}. [{item.tier}] {item.headline} "
                    f"(`{item.event_id}` / {tickers_str}){flag_suffix}"
                )
                if item.summary:
                    lines.append(f"- 摘要: {item.summary}")
                lines.append(
                    f"- 分类: `{item.category}` | 影响分: `{item.impact_score:.1f}` | "
                    f"证据等级: `{item.evidence_tier}` | 定价状态: `{item.pricing_state}`"
                )
                if item.anchors:
                    anchor_parts = [
                        f"[{a.anchor_id}]({a.source_name}): \"{a.quote_text}\""
                        for a in item.anchors
                    ]
                    lines.append(f"- 原文锚点: {'; '.join(anchor_parts)}")
                if item.data_gaps:
                    lines.append(f"- 数据缺口: {'; '.join(item.data_gaps)}")
                if item.evidence_conflicts:
                    conflict_parts = [
                        f"{c.conflict_id}({c.resolution_status}): {c.claim_a} vs {c.claim_b}"
                        for c in item.evidence_conflicts
                    ]
                    lines.append(f"- 证据冲突: {'; '.join(conflict_parts)}")
                lines.append(f"- 快捷纠错: `{item.quick_review_command}`")
                lines.append("")

        lines.append("## 数据缺口与待核实标注 (Data Gaps)")
        if report.data_gaps:
            for gap in report.data_gaps:
                lines.append(f"- {gap}")
        else:
            lines.append("- 无显著数据缺口。")
        lines.append("")

        lines.append("## 证据冲突摘要 (Evidence Conflicts)")
        if report.evidence_conflicts:
            for conflict in report.evidence_conflicts:
                lines.append(
                    f"- `{conflict.conflict_id}` [{conflict.conflict_type} / "
                    f"{conflict.resolution_status}]: {conflict.claim_a} <-> {conflict.claim_b}"
                )
        else:
            lines.append("- 无未决证据冲突。")
        lines.append("")

        return "\n".join(lines)

    def to_json(self, report: BriefingReport) -> str:
        """将盘前简报序列化为结构化 JSON 字符串。"""
        return report.model_dump_json(indent=2)
