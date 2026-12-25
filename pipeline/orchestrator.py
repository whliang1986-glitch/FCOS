"""FCOS 八步情报流水线统一编排器。

打通 normalize -> dedup -> classify -> resolve -> cluster -> score -> intensity -> briefing，
解决原本各阶段模块 DTO 字段不统一与未串联问题，提供单一可调用入口：
1. 规范化与锚点快照（``pipeline.normalize``）
2. 阶段一机械/通讯社转载去重（``pipeline.dedup_stage1``）
3. 三段式 Cache 结构化分类与锚点校验（``pipeline.classify_extract`` + ``app.providers.llm_http``）
4. 实体消歧与别名对齐（``pipeline.entity_resolution``）
5. 阶段二事件级聚类归并（``pipeline.event_clustering``）
6. S1-S4 规则打分（``pipeline.scoring``）
7. 可选低频流动性代理与定价状态补充（``pipeline.liquidity_metrics`` + ``pipeline.pricing_state``）
8. 去重后事件到达强度与美东 07:30 盘前简报（``pipeline.event_intensity`` + ``app.briefing``）
"""

from __future__ import annotations

from collections.abc import Sequence
from datetime import UTC, datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.bridge_exporter import export_fcos_state_to_bridge
from app.briefing.generator import (
    BriefingAnchor,
    BriefingEventInput,
    BriefingReport,
    PremarketBriefingGenerator,
    ShadowBriefingObservation,
)
from app.llm.router import ModelRouter
from app.providers.llm_http import AnthropicLLMProvider, OpenAILLMProvider
from app.settings import settings
from domain.models.ingestion import RawItem
from domain.models.universe import Entity, Security
from pipeline.classify_extract import ClassifyExtractResult, classify_and_extract_item
from pipeline.dedup_stage1 import dedup_stage1_item, detect_wire_reprint
from pipeline.entity_resolution import resolve_entity_mention
from pipeline.event_clustering import ClusteredEvent, EventItemInput, cluster_items
from pipeline.event_intensity import (
    DeduplicatedEventPoint,
    EventIntensityResult,
    evaluate_event_intensity,
)
from pipeline.liquidity_metrics import (
    DailyLiquidityPoint,
    IntradayBarPoint,
    evaluate_liquidity_metrics,
)
from pipeline.normalize import (
    build_anchored_snapshot,
    clean_html_to_paragraphs,
    normalize_url,
)
from pipeline.pricing_state import PricingWindowInput, evaluate_pricing_state
from pipeline.scoring import EventScoringInput, EvidenceTier, ScoredEvent, ScoringEngine

_IMPACT_TIER_TO_SCORE: dict[str, float] = {
    "S1": 90.0,
    "S2": 72.0,
    "S3": 50.0,
    "S4": 20.0,
}


class RawIntelligenceDoc(BaseModel):
    """独立调用编排器时的轻量原始资讯输入。"""

    model_config = ConfigDict(extra="forbid")

    doc_id: str = Field(min_length=1)
    title: str = Field(min_length=1)
    raw_content: str = Field(min_length=1)
    source_name: str = Field(default="unknown", min_length=1)
    source_url: str | None = None
    observed_at: datetime = Field(default_factory=lambda: datetime.now(UTC))
    effective_at: datetime | None = None


class OrchestratedPipelineResult(BaseModel):
    """八步情报流水线端到端执行结果。"""

    model_config = ConfigDict(extra="forbid")

    run_id: str
    as_of_time: datetime
    raw_count: int = Field(ge=0)
    dedup_skipped_count: int = Field(ge=0)
    extracted_count: int = Field(ge=0)
    clustered_count: int = Field(ge=0)
    scored_events: list[ScoredEvent] = Field(default_factory=list)
    event_intensity: EventIntensityResult | None = None
    briefing: BriefingReport


def build_llm_router_from_settings(
    *,
    preferred_provider: Literal["anthropic", "openai"] = "anthropic",
) -> ModelRouter:
    """按 .env 配置装配真实 HTTP LLMProvider 的统一 ModelRouter。"""
    if preferred_provider == "anthropic" and settings.anthropic_api_key.strip():
        return ModelRouter(default_provider=AnthropicLLMProvider())
    if preferred_provider == "openai" and settings.openai_api_key.strip():
        return ModelRouter(default_provider=OpenAILLMProvider())
    if settings.anthropic_api_key.strip():
        return ModelRouter(default_provider=AnthropicLLMProvider())
    if settings.openai_api_key.strip():
        return ModelRouter(default_provider=OpenAILLMProvider())
    raise ValueError(
        "未配置 FCOS_ANTHROPIC_API_KEY 或 FCOS_OPENAI_API_KEY，无法初始化真实 LLM ModelRouter"
    )


def build_universe_context_prompt(session: Session, *, limit: int = 120) -> str:
    """从数据库读取当前资产宇宙（Ticker + 发行人 + 别名）构造半静态缓存上下文。"""
    rows = session.execute(
        select(Security.ticker, Entity.canonical_name, Entity.aliases_json)
        .join(Entity, Entity.id == Security.entity_id)
        .order_by(Security.ticker.asc())
        .limit(limit)
    ).all()
    lines: list[str] = []
    for ticker, name, aliases in rows:
        alias_str = f" ({', '.join(aliases)})" if isinstance(aliases, list) and aliases else ""
        lines.append(f"- {ticker}: {name}{alias_str}")
    return "\n".join(lines) if lines else "No universe entities loaded."


def ingest_and_dedup_raw_item(session: Session, raw_item: RawItem) -> tuple[int, bool]:
    """将数据库 RawItem 执行阶段一规范化与机械/转载去重，返回 (canonical_id, is_duplicate)。"""
    dedup_res = dedup_stage1_item(session, raw_item)
    return dedup_res.canonical_normalized_item_id, dedup_res.is_duplicate


def evaluate_event_pricing_with_liquidity(
    *,
    window_input: PricingWindowInput,
    as_of_time: datetime,
    daily_history: Sequence[DailyLiquidityPoint] = (),
    intraday_bars: Sequence[IntradayBarPoint] = (),
) -> tuple[str, bool]:
    """联合运行低频流动性代理与定价状态判定，返回 (pricing_state, microstructure_warning)。"""
    liq = evaluate_liquidity_metrics(
        ticker=window_input.ticker,
        as_of_time=as_of_time,
        session=window_input.session,
        window_return=window_input.target_return,
        window_dollar_volume=window_input.window_dollar_volume,
        daily_history=daily_history,
        intraday_bars=intraday_bars,
    )
    enriched = window_input.model_copy(
        update={
            "amihud_illiquidity": liq.amihud_illiquidity,
            "amihud_self_quantile": liq.amihud_self_quantile,
            "price_impact_proxy": liq.price_impact_proxy,
            "microstructure_warning": liq.microstructure_warning,
            "microstructure_note": "; ".join(liq.warning_reasons) if liq.warning_reasons else None,
        }
    )
    assessment = evaluate_pricing_state(enriched)
    return assessment.pricing_state, assessment.microstructure_warning


def run_intelligence_pipeline(
    session: Session,
    docs: Sequence[RawIntelligenceDoc],
    *,
    router: ModelRouter,
    run_id: str = "fcos-pipeline-run",
    as_of_time: datetime | None = None,
    scope_key: str = "global_universe",
    shadow_observation: ShadowBriefingObservation | None = None,
    export_to_qts_bridge: bool = False,
) -> OrchestratedPipelineResult:
    """一站式串联八步情报流水线并产出盘前简报（纯确定性编排 + 严格防前视）。"""
    as_of_utc = as_of_time if as_of_time is not None else datetime.now(UTC)
    if as_of_utc.tzinfo is None:
        as_of_utc = as_of_utc.replace(tzinfo=UTC)

    universe_ctx = build_universe_context_prompt(session)

    seen_urls: set[str] = set()
    dedup_skipped = 0
    extracted_results: list[tuple[RawIntelligenceDoc, ClassifyExtractResult, dict[str, str]]] = []
    cluster_inputs: list[EventItemInput] = []
    anchors_by_item: dict[str, list[BriefingAnchor]] = {}
    meta_by_item: dict[str, tuple[str, float, EvidenceTier, bool]] = {}

    for doc in docs:
        obs_utc = (
            doc.observed_at.replace(tzinfo=UTC)
            if doc.observed_at.tzinfo is None
            else doc.observed_at.astimezone(UTC)
        )
        if obs_utc > as_of_utc:
            continue

        norm_url = normalize_url(doc.source_url) if doc.source_url else None
        if norm_url and norm_url in seen_urls:
            dedup_skipped += 1
            continue
        if norm_url:
            seen_urls.add(norm_url)

        paras = clean_html_to_paragraphs(doc.raw_content)
        if not paras:
            paras = [doc.title]
        md_snap, anchor_map = build_anchored_snapshot(paras)
        wire = detect_wire_reprint(paras[0], title=doc.title)

        ext = classify_and_extract_item(
            router=router,
            run_id=run_id,
            markdown_snapshot=md_snap,
            snapshot_anchors=anchor_map,
            semi_static_context=universe_ctx,
            as_of=as_of_utc,
        )
        extracted_results.append((doc, ext, anchor_map))

        out = ext.classification
        resolved_ticker: str | None = out.subject_tickers[0] if out.subject_tickers else None
        resolved_entity_id: int | str | None = None
        if resolved_ticker:
            res = resolve_entity_mention(session, resolved_ticker)
            if res.entity is not None:
                resolved_entity_id = res.entity.entity_id
                if res.entity.tickers:
                    resolved_ticker = res.entity.tickers[0]

        eff_dt = doc.effective_at or obs_utc
        cluster_inputs.append(
            EventItemInput(
                item_id=doc.doc_id,
                primary_ticker=resolved_ticker,
                entity_id=resolved_entity_id,
                event_type=out.event_type,
                effective_date=eff_dt.date(),
                headline=doc.title,
                summary=out.summary,
                source_name=doc.source_name,
                origin_source=wire.wire_source if wire.is_wire_reprint else None,
                source_url=norm_url,
            )
        )

        anchors_by_item[doc.doc_id] = [
            BriefingAnchor(
                anchor_id=c.quote_anchor_id,
                source_name=doc.source_name,
                quote_text=c.quote_text,
            )
            for c in ext.verified_claims
        ]
        meta_by_item[doc.doc_id] = (
            out.primary_category,
            _IMPACT_TIER_TO_SCORE.get(out.impact_level, 50.0),
            out.evidence_level,
            out.fact_or_rumor == "rumor",
        )

    clustered: list[ClusteredEvent] = cluster_items(cluster_inputs) if cluster_inputs else []

    scoring_inputs: list[EventScoringInput] = []
    anchors_by_event: dict[str, list[BriefingAnchor]] = {}
    intensity_points: list[DeduplicatedEventPoint] = []

    for ev in clustered:
        if not ev.items:
            continue
        item_ids = [item.item_id for item in ev.items]
        rep_id = item_ids[0]
        cat, score, ev_tier, is_rumor = meta_by_item.get(rep_id, ("市场信号", 50.0, "B", False))
        ev_anchors: list[BriefingAnchor] = []
        for iid in item_ids:
            ev_anchors.extend(anchors_by_item.get(iid, []))
        anchors_by_event[ev.event_key] = ev_anchors

        scoring_inputs.append(
            EventScoringInput(
                event_id=ev.event_key,
                headline=ev.headline or ev.summary[:80],
                summary=ev.summary,
                category=cat,
                tickers=[ev.primary_ticker] if ev.primary_ticker else [],
                impact_score=score,
                evidence_tier=ev_tier,
                independent_source_count=ev.independent_source_count,
                is_rumor=is_rumor,
                observed_at=as_of_utc,
            )
        )
        intensity_points.append(
            DeduplicatedEventPoint(
                event_id=rep_id,
                cluster_id=ev.event_key,
                observed_at=as_of_utc,
                novelty_score=1.0,
                independent_source_count=max(1, ev.independent_source_count),
            )
        )

    scorer = ScoringEngine()
    batch = scorer.score_batch(scoring_inputs) if scoring_inputs else None
    scored_events = batch.scored_events if batch is not None else []

    intensity_res = evaluate_event_intensity(
        scope_key=scope_key,
        events=intensity_points,
        as_of_time=as_of_utc,
    )

    briefing_inputs = [
        BriefingEventInput.from_scored_event(
            se,
            anchors=anchors_by_event.get(se.event_id, []),
        )
        for se in scored_events
    ]
    effective_shadow = shadow_observation or ShadowBriefingObservation(
        event_intensity_note=(
            f"{scope_key}: 24h={intensity_res.rolling_count_24h}, "
            f"hawkes={intensity_res.hawkes_status}"
        ),
    )
    briefing = PremarketBriefingGenerator().generate(
        briefing_inputs,
        generated_at=as_of_utc,
        shadow_observation=effective_shadow,
    )

    if export_to_qts_bridge:
        export_fcos_state_to_bridge(
            session,
            as_of_time=as_of_utc,
            briefing=briefing,
        )

    return OrchestratedPipelineResult(
        run_id=run_id,
        as_of_time=as_of_utc,
        raw_count=len(docs),
        dedup_skipped_count=dedup_skipped,
        extracted_count=len(extracted_results),
        clustered_count=len(clustered),
        scored_events=scored_events,
        event_intensity=intensity_res,
        briefing=briefing,
    )
