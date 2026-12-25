"""Phase F2-01: T1 个股盘前事件影响预测引擎（SCIIE 多跳传导 + 定价状态 + 防前视/IPO 边界）。"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from datetime import UTC, date, datetime, timedelta
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.llm.budget import BudgetExceededError
from app.llm.router import ModelRouter, ModelRoutingError
from domain.models.governance import LLMCallRecord
from domain.models.universe import Security, UniverseMembership
from forecast.baselines import (
    Direction,
    classify_direction,
    compute_all_baselines,
)
from forecast.engine import (
    EconomicReleaseInput,
    EventSnapshotItem,
    ForecastEngine,
    GeneratedPrediction,
    LookaheadViolationError,
    MarketObservationInput,
    RelationInput,
    ensure_utc,
)
from forecast.regime import DailyBarPoint, infer_market_regime
from forecast.reliability import build_reliability_profile
from pipeline.beta_estimators import estimate_beta_suite
from pipeline.pricing_state import (
    ExpectedDirection,
    PricingStateAssessment,
    PricingStateRules,
    PricingWindowInput,
    evaluate_pricing_state,
)
from pipeline.sciie import (
    ImpactMatrixRow,
    SCIIEAnalysisResult,
    SCIIEEngine,
    ShockDirection,
)

DEFAULT_EQUITY_FORECAST_SYSTEM_PROMPT = (
    "你是金融认知操作系统（FCOS）的 T1 个股盘前事件影响研究助手。"
    "你会收到由 SCIIE 供应链图谱引擎与确定性定价状态引擎计算出的传导路径、"
    "多维影响矩阵与盘前流动性/Alpha 指标。"
    "你的职责仅限于生成简洁、客观的中文盘前研究摘要与风险提示；"
    "严禁修改、重算或覆盖给定的方向、概率、预期收益或流动性不足限制结论。"
)


class EquityThesisOutput(BaseModel):
    """ModelRouter 生成的 T1 个股盘前研究摘要结构。"""

    thesis: str = Field(min_length=1)

_PRICING_STATE_SIGNAL_MULTIPLIER: dict[str, float] = {
    "unpriced": 1.0,
    "partially_priced": 0.5,
    "priced_in": 0.1,
    "indeterminate": 0.35,
    "indeterminate_low_liquidity": 0.0,
}


class EquityEventContext(BaseModel):
    """触发 T1 个股盘前预测的源事件输入契约。"""

    model_config = ConfigDict(extra="forbid")

    source_ticker: str | None = None
    source_entity_id: int | None = None
    event_id: int | None = None
    event_type: str = "supply_constraint"
    shock_direction: ShockDirection = "negative"
    shock_severity: float = Field(default=0.85, ge=0.0, le=1.0)
    event_evidence_tier: Literal["A", "B", "C", "D"] = "A"
    event_summary: str = ""
    observed_at: datetime
    effective_at: datetime | None = None
    published_at: datetime | None = None
    max_hops: int = Field(default=2, ge=1, le=2)
    include_hypotheses: bool = True
    mentioned_entities: list[str] = Field(default_factory=list)


class EquityForecastContext(BaseModel):
    """T1 个股盘前预测的结构化上下文（含 SCIIE 传导与定价状态限制）。"""

    model_config = ConfigDict(extra="forbid")

    ticker: str
    source_ticker: str | None = None
    min_hop_count: int
    max_hop_count: int
    path_evidence_tier: Literal["A", "B", "C"]
    is_hypothesis: bool
    attenuated_weight: float
    bottleneck_exposure: float
    lag_days_min: int
    operational_direction: str
    pricing_state: str
    pricing_display_label: str
    is_liquid: bool
    adv20_ratio: float | None = None
    alpha: float | None = None
    z_score: float | None = None
    low_liquidity_restricted: bool = False
    liquidity_restriction_note: str | None = None
    mechanisms: list[str] = Field(default_factory=list)
    counter_evidence: list[str] = Field(default_factory=list)
    risk_notes: list[str] = Field(default_factory=list)


class EquityPremarketForecast(BaseModel):
    """单只 T1 个股的盘前预测完整输出。"""

    model_config = ConfigDict(arbitrary_types_allowed=True, extra="forbid")

    ticker: str
    security_id: int
    prediction: GeneratedPrediction
    impact_row: ImpactMatrixRow
    pricing_assessment: PricingStateAssessment
    context: EquityForecastContext
    llm_thesis: str | None = None
    llm_error: str | None = None
    call_records: list[LLMCallRecord] = Field(default_factory=list)


class T1EquityForecastResult(BaseModel):
    """T1 个股盘前批量预测结果。"""

    model_config = ConfigDict(arbitrary_types_allowed=True, extra="forbid")

    as_of_time: datetime
    universe_id: str
    source_ticker: str | None = None
    sciie_result: SCIIEAnalysisResult
    forecasts: list[EquityPremarketForecast] = Field(default_factory=list)


def _map_impact_to_expected_direction(direction: str) -> ExpectedDirection:
    if direction == "positive":
        return "positive"
    if direction == "negative":
        return "negative"
    if direction == "neutral":
        return "neutral"
    return "unknown"


class EquityEventForecaster:
    """T1 个股盘前事件影响预测引擎。

    整合：
    1. ``SCIIEEngine``：1-2 跳供应链传导与四维影响矩阵；
    2. ``evaluate_pricing_state``：盘前流动性门槛与 Beta 剥离后的定价状态判定；
    3. ``ForecastEngine``：防前视硬性校验、朴素基准计算与 append-only 预测持久化；
    4. ``ipo_date`` 硬边界：早于上市日期的输入或预测请求均触发 ``LookaheadViolationError``。
    """

    def __init__(
        self,
        session: Session,
        *,
        universe_id: str = "core_us_equity",
        flat_threshold: float = 0.001,
        hop_decay: float = 0.65,
        pricing_rules: PricingStateRules | None = None,
        forecast_engine: ForecastEngine | None = None,
        sciie_engine: SCIIEEngine | None = None,
    ) -> None:
        self.session = session
        self.universe_id = universe_id
        self._flat_threshold = flat_threshold
        self._pricing_rules = pricing_rules or PricingStateRules()
        self._forecast_engine = forecast_engine or ForecastEngine(flat_threshold=flat_threshold)
        self._sciie_engine = sciie_engine or SCIIEEngine(
            session,
            universe_id=universe_id,
            hop_decay=hop_decay,
        )

    def _load_security_ipo_map(self) -> tuple[dict[str, date], dict[int, tuple[str, date]]]:
        """加载所有配置了 ipo_date 的证券映射（按 ticker 大写与 security_id）。"""
        rows = self.session.execute(
            select(Security.id, Security.ticker, Security.ipo_date).where(
                Security.ipo_date.is_not(None)
            )
        ).all()
        by_ticker: dict[str, date] = {}
        by_id: dict[int, tuple[str, date]] = {}
        for sec_id, ticker, ipo_dt in rows:
            if ipo_dt is not None:
                norm = str(ticker).upper()
                by_ticker[norm] = ipo_dt
                by_id[int(sec_id)] = (norm, ipo_dt)
        return by_ticker, by_id

    def _load_active_t1_securities(self) -> dict[int, Security]:
        """加载当前活跃 T1 研究清单证券（按 entity_id 索引）。"""
        rows = self.session.scalars(
            select(Security)
            .join(UniverseMembership, UniverseMembership.security_id == Security.id)
            .where(
                UniverseMembership.universe_id == self.universe_id,
                UniverseMembership.status == "active",
                UniverseMembership.tier == "T1",
            )
            .order_by(Security.id.asc())
        ).all()
        mapping: dict[int, Security] = {}
        for sec in rows:
            mapping.setdefault(int(sec.entity_id), sec)
        return mapping

    def _validate_ipo_boundaries(
        self,
        *,
        as_of_utc: datetime,
        event: EquityEventContext,
        target_tickers: Sequence[str] | None,
        events: Sequence[EventSnapshotItem],
        market_observations: Sequence[MarketObservationInput],
        relations: Sequence[RelationInput],
    ) -> None:
        """强制校验 ipo_date 上市前边界，违规立即抛出 LookaheadViolationError。"""
        ipo_by_ticker, ipo_by_sec_id = self._load_security_ipo_map()
        if not ipo_by_ticker and not ipo_by_sec_id:
            return

        as_of_date = as_of_utc.date()

        def _ipo_dt_utc(ipo_d: date) -> datetime:
            return datetime(ipo_d.year, ipo_d.month, ipo_d.day, tzinfo=UTC)

        # 1. 目标标的或触发事件源标的若尚未上市
        if target_tickers:
            for raw_tkr in target_tickers:
                tkr = raw_tkr.strip().upper()
                ipo_d = ipo_by_ticker.get(tkr)
                if ipo_d is not None and as_of_date < ipo_d:
                    raise LookaheadViolationError(
                        source_type="ipo_date",
                        record_id=f"{tkr}:ipo_date={ipo_d.isoformat()}",
                        observed_at=_ipo_dt_utc(ipo_d),
                        as_of_time=as_of_utc,
                    )

        if event.source_ticker:
            src_tkr = event.source_ticker.strip().upper()
            ipo_d = ipo_by_ticker.get(src_tkr)
            if ipo_d is not None:
                ev_obs_utc = ensure_utc(event.observed_at)
                if ev_obs_utc.date() < ipo_d:
                    raise LookaheadViolationError(
                        source_type="event_pre_ipo",
                        record_id=f"{src_tkr}:event={event.event_id or 'trigger'}",
                        observed_at=_ipo_dt_utc(ipo_d),
                        as_of_time=ev_obs_utc,
                    )
                if as_of_date < ipo_d:
                    raise LookaheadViolationError(
                        source_type="ipo_date",
                        record_id=f"{src_tkr}:ipo_date={ipo_d.isoformat()}",
                        observed_at=_ipo_dt_utc(ipo_d),
                        as_of_time=as_of_utc,
                    )

        # 2. 行情观测不得早于 ipo_date
        for obs in market_observations:
            obs_tkr = obs.ticker.strip().upper()
            ipo_d = ipo_by_ticker.get(obs_tkr)
            if ipo_d is None and obs.security_id in ipo_by_sec_id:
                _, ipo_d = ipo_by_sec_id[obs.security_id]
            if ipo_d is not None:
                eff_utc = ensure_utc(obs.effective_at)
                obs_utc = ensure_utc(obs.observed_at)
                if eff_utc.date() < ipo_d:
                    raise LookaheadViolationError(
                        source_type="market_observation_pre_ipo",
                        record_id=f"{obs_tkr}@{eff_utc.isoformat()}",
                        observed_at=_ipo_dt_utc(ipo_d),
                        as_of_time=eff_utc,
                    )
                if obs_utc.date() < ipo_d:
                    raise LookaheadViolationError(
                        source_type="market_observation_pre_ipo",
                        record_id=f"{obs_tkr}@{obs_utc.isoformat()}",
                        observed_at=_ipo_dt_utc(ipo_d),
                        as_of_time=obs_utc,
                    )

        # 3. 快照事件不得早于标的 ipo_date
        for ev in events:
            if ev.ticker:
                ev_tkr = ev.ticker.strip().upper()
                ipo_d = ipo_by_ticker.get(ev_tkr)
                if ipo_d is not None:
                    ev_obs = ensure_utc(ev.observed_at)
                    if ev_obs.date() < ipo_d:
                        raise LookaheadViolationError(
                            source_type="event_pre_ipo",
                            record_id=f"{ev_tkr}:event={ev.event_id}",
                            observed_at=_ipo_dt_utc(ipo_d),
                            as_of_time=ev_obs,
                        )

        # 4. 关系边不得早于源/目标标的 ipo_date
        for edge in relations:
            edge_obs = ensure_utc(edge.observed_at)
            edge_tickers = (
                edge.source_ticker.strip().upper(),
                edge.target_ticker.strip().upper(),
            )
            for edge_tkr in edge_tickers:
                ipo_d = ipo_by_ticker.get(edge_tkr)
                if ipo_d is not None and edge_obs.date() < ipo_d:
                    raise LookaheadViolationError(
                        source_type="relationship_pre_ipo",
                        record_id=f"{edge_tkr}:relation={edge.relation_id}",
                        observed_at=_ipo_dt_utc(ipo_d),
                        as_of_time=edge_obs,
                    )

    def _compute_equity_signal(
        self,
        *,
        ticker: str,
        as_of_utc: datetime,
        event: EquityEventContext,
        impact_row: ImpactMatrixRow,
        pricing: PricingStateAssessment,
        hist_vol: float,
    ) -> tuple[Direction, float, float, bool, str | None, str]:
        """确定性计算 T1 个股方向、概率、预期收益与流动性限制注释。"""
        tier_label = impact_row.credibility.path_evidence_tier
        hop_range = (
            f"{impact_row.transmission.min_hop_count}"
            if impact_row.transmission.min_hop_count == impact_row.transmission.max_hop_count
            else f"{impact_row.transmission.min_hop_count}-{impact_row.transmission.max_hop_count}"
        )
        alpha_str = f"{pricing.alpha:+.4f}" if pricing.alpha is not None else "N/A"
        adv_str = f"{pricing.adv20_ratio:.4%}" if pricing.adv20_ratio is not None else "N/A"

        if pricing.pricing_state == "indeterminate_low_liquidity":
            restriction_note = (
                f"流动性不足限制 ({pricing.pricing_state}/{pricing.display_label}): "
                f"{pricing.reason} 盘前无法确认有效价格发现，禁止输出高置信方向判断。"
            )
            thesis = (
                f"T1 {ticker} 盘前预判 @ {as_of_utc.isoformat()} | "
                f"SCIIE 传导({hop_range}跳, tier={tier_label}, "
                f"weight={impact_row.transmission.attenuated_weight:.3f}, "
                f"op_dir={impact_row.operational_impact.direction}) | "
                f"定价状态={pricing.pricing_state} (adv20_ratio={adv_str}, alpha={alpha_str}) | "
                f"dir=flat, prob=0.500 | [限制] {restriction_note}"
            )
            return "flat", 0.5, 0.0, True, restriction_note, thesis

        # 流动性达标或非低流动性状态：确定性融合 SCIIE 多跳传导与定价状态折减
        op_dir = impact_row.operational_impact.direction
        if op_dir == "positive":
            dir_sign = 1.0
        elif op_dir == "negative":
            dir_sign = -1.0
        else:
            dir_sign = 0.0

        pricing_mult = _PRICING_STATE_SIGNAL_MULTIPLIER.get(pricing.pricing_state, 0.35)
        hypothesis_mult = 0.55 if impact_row.is_hypothesis else 1.0
        cred_factor = max(
            0.25,
            min(
                1.0,
                0.5 * impact_row.credibility.fact_confidence
                + 0.5 * impact_row.credibility.relation_confidence,
            ),
        )
        # 基准事件冲击幅度：满冲击约 3.5% 日级预期偏离，按传导衰减与瓶颈暴露折算
        raw_mag = (
            0.035
            * event.shock_severity
            * impact_row.transmission.attenuated_weight
            * (0.5 + 0.5 * impact_row.transmission.bottleneck_exposure)
            * cred_factor
            * hypothesis_mult
            * pricing_mult
        )
        expected_ret = dir_sign * raw_mag
        direction = classify_direction(expected_ret, flat_threshold=self._flat_threshold)

        if direction == "flat":
            probability = 0.5
        else:
            z = min(abs(expected_ret) / max(hist_vol, 0.005), 3.0) / 3.0
            raw_prob = 0.52 + 0.36 * z
            if pricing.pricing_state == "indeterminate":
                raw_prob = min(raw_prob, 0.58)
            elif impact_row.is_hypothesis:
                raw_prob = min(raw_prob, 0.65)
            elif pricing.pricing_state == "priced_in":
                raw_prob = min(raw_prob, 0.55)
            probability = max(0.51, min(0.88, round(raw_prob, 4)))

        thesis = (
            f"T1 {ticker} 盘前预判 @ {as_of_utc.isoformat()} | "
            f"SCIIE 传导({hop_range}跳, tier={tier_label}, "
            f"weight={impact_row.transmission.attenuated_weight:.3f}, "
            f"bottleneck={impact_row.transmission.bottleneck_exposure:.3f}, "
            f"op_dir={op_dir}) | "
            f"定价状态={pricing.pricing_state} (adv20_ratio={adv_str}, alpha={alpha_str}) | "
            f"dir={direction}, prob={probability:.3f}, exp_ret={expected_ret:+.4%}"
        )
        return direction, probability, expected_ret, False, None, thesis

    def _optional_llm_thesis(
        self,
        *,
        router: ModelRouter,
        run_id: str,
        forecast: EquityPremarketForecast,
    ) -> tuple[str | None, str | None, list[LLMCallRecord]]:
        """可选调用 ModelRouter（premarket_forecast -> Opus 5.5）生成研究叙事摘要。"""
        ctx = forecast.context
        semi_static_context = (
            "规则约束：只允许基于给定确定性指标撰写盘前研究说明，"
            "不得更改 direction、probability、expected_return 或 low_liquidity_restricted 状态。"
        )
        dynamic_user_input = (
            f"标的: {forecast.ticker} | 源事件标的: {ctx.source_ticker}\n"
            f"SCIIE 传导: {ctx.min_hop_count}-{ctx.max_hop_count} 跳, "
            f"路径证据等级={ctx.path_evidence_tier}, 仅假设={ctx.is_hypothesis}, "
            f"衰减权重={ctx.attenuated_weight}, 瓶颈暴露={ctx.bottleneck_exposure}, "
            f"经营方向={ctx.operational_direction}\n"
            f"定价状态: {ctx.pricing_state} ({ctx.pricing_display_label}), "
            f"is_liquid={ctx.is_liquid}, adv20_ratio={ctx.adv20_ratio}, alpha={ctx.alpha}\n"
            f"低流动性限制: {ctx.low_liquidity_restricted} "
            f"({ctx.liquidity_restriction_note or '无'})\n"
            f"预测结果: direction={forecast.prediction.direction}, "
            f"probability={forecast.prediction.probability}, "
            f"expected_return={forecast.prediction.expected_return}\n"
            f"反证提示: {'; '.join(ctx.counter_evidence)}"
        )
        try:
            routed = router.generate(
                run_id=run_id,
                task_type="premarket_forecast",
                static_system_prompt=DEFAULT_EQUITY_FORECAST_SYSTEM_PROMPT,
                semi_static_context=semi_static_context,
                dynamic_user_input=dynamic_user_input,
                response_schema=EquityThesisOutput,
            )
        except (ModelRoutingError, BudgetExceededError, ValueError) as exc:
            return None, str(exc), []

        parsed = EquityThesisOutput.model_validate(routed.response.parsed_output)
        return parsed.thesis, None, [routed.record]

    def generate_t1_forecasts(
        self,
        as_of_time: datetime,
        *,
        event: EquityEventContext,
        target_tickers: Sequence[str] | None = None,
        horizon_days: int = 1,
        model_id: str = "fcos-f2-v1",
        events: Sequence[EventSnapshotItem] = (),
        market_observations: Sequence[MarketObservationInput] = (),
        economic_releases: Sequence[EconomicReleaseInput] = (),
        relations: Sequence[RelationInput] = (),
        pricing_windows: Mapping[str, PricingWindowInput] | None = None,
        persist: bool = False,
        router: ModelRouter | None = None,
        run_id: str = "t1-premarket-forecast",
    ) -> T1EquityForecastResult:
        """执行防前视校验、SCIIE 传导推演、盘前定价状态判定并生成 T1 个股结构化预测。"""
        as_of_utc = ensure_utc(as_of_time)

        # 1. 硬性校验触发事件本身是否存在前视
        event_obs_utc = ensure_utc(event.observed_at)
        if event_obs_utc > as_of_utc:
            raise LookaheadViolationError(
                source_type="event",
                record_id=str(event.event_id or event.source_ticker or "trigger_event"),
                observed_at=event_obs_utc,
                as_of_time=as_of_utc,
            )

        # 2. 复用 ForecastEngine.validate_no_lookahead 校验事件/行情/宏观/关系
        snapshot = self._forecast_engine.validate_no_lookahead(
            as_of_utc,
            events=events,
            market_observations=market_observations,
            economic_releases=economic_releases,
            relations=relations,
        )

        # 3. 强制校验 ipo_date 上市前边界
        self._validate_ipo_boundaries(
            as_of_utc=as_of_utc,
            event=event,
            target_tickers=target_tickers,
            events=snapshot.events,
            market_observations=snapshot.market_observations,
            relations=snapshot.relations,
        )

        # 4. 运行 SCIIE 1-2 跳供应链传导推演
        sciie_result = self._sciie_engine.analyze_impact(
            source_entity_id=event.source_entity_id,
            source_ticker=event.source_ticker,
            as_of_time=as_of_utc,
            event_type=event.event_type,
            shock_direction=event.shock_direction,
            shock_severity=event.shock_severity,
            event_evidence_tier=event.event_evidence_tier,
            max_hops=event.max_hops,
            include_hypotheses=event.include_hypotheses,
            mentioned_entities=event.mentioned_entities,
        )

        # 5. 映射活跃 T1 个股清单与行情观测
        t1_by_entity = self._load_active_t1_securities()
        target_filter: set[str] | None = (
            {t.strip().upper() for t in target_tickers if t.strip()}
            if target_tickers is not None
            else None
        )

        obs_by_ticker: dict[str, list[MarketObservationInput]] = {}
        for obs in snapshot.market_observations:
            obs_by_ticker.setdefault(obs.ticker.strip().upper(), []).append(obs)

        norm_windows: dict[str, PricingWindowInput] = {
            k.strip().upper(): v for k, v in (pricing_windows or {}).items()
        }

        target_at = as_of_utc + timedelta(days=horizon_days)
        forecasts: list[EquityPremarketForecast] = []

        for row in sciie_result.impact_matrix:
            sec = t1_by_entity.get(row.entity_id)
            if sec is None:
                continue
            ticker = sec.ticker.upper()
            if target_filter is not None and ticker not in target_filter:
                continue
            # 未显式指定目标时，自动跳过尚未上市的下游实体
            if sec.ipo_date is not None and as_of_utc.date() < sec.ipo_date:
                continue

            ticker_obs = obs_by_ticker.get(ticker, [])
            ordered_obs: list[MarketObservationInput] = []
            if ticker_obs:
                ordered_obs = sorted(
                    ticker_obs,
                    key=lambda o: (ensure_utc(o.effective_at), ensure_utc(o.observed_at)),
                )
                returns = self._forecast_engine._extract_returns(ordered_obs)
            else:
                returns = [0.0]

            baselines = compute_all_baselines(returns, flat_threshold=self._flat_threshold)
            hist_vol = baselines["hist_vol_band"].volatility or 0.015

            sciie_expected_dir = _map_impact_to_expected_direction(row.operational_impact.direction)
            window_input = norm_windows.get(ticker)
            if window_input is None:
                window_input = PricingWindowInput(
                    ticker=ticker,
                    benchmark_ticker=self._pricing_rules.benchmark_default,
                    session="premarket",
                    expected_direction=sciie_expected_dir,
                    historical_volatility=hist_vol,
                    event_id=str(event.event_id) if event.event_id is not None else None,
                    event_summary=event.event_summary,
                )
            elif (
                window_input.expected_direction == "unknown"
                and window_input.has_sufficient_expectation_context
                and sciie_expected_dir != "unknown"
            ):
                window_input = window_input.model_copy(
                    update={"expected_direction": sciie_expected_dir}
                )

            pricing_assessment = evaluate_pricing_state(window_input, rules=self._pricing_rules)

            (
                direction,
                probability,
                expected_ret,
                low_liq_restricted,
                liq_note,
                thesis,
            ) = self._compute_equity_signal(
                ticker=ticker,
                as_of_utc=as_of_utc,
                event=event,
                impact_row=row,
                pricing=pricing_assessment,
                hist_vol=hist_vol,
            )

            # Shadow 观测层与冻结特征快照（不干预生产预测方向/概率）
            daily_bars = [
                DailyBarPoint(
                    effective_at=ensure_utc(o.effective_at),
                    observed_at=ensure_utc(o.observed_at),
                    close_price=o.close_price,
                    daily_return=o.daily_return,
                )
                for o in ordered_obs
            ]
            regime_snap = infer_market_regime(
                ticker=ticker,
                bars=daily_bars,
                as_of_time=as_of_utc,
            )
            shadow_payload: dict[str, Any] = {
                "regime": regime_snap.model_dump(mode="json"),
            }
            bench_tkr = window_input.benchmark_ticker.upper()
            if ordered_obs and bench_tkr in obs_by_ticker and bench_tkr != ticker:
                bench_obs = sorted(
                    obs_by_ticker[bench_tkr],
                    key=lambda o: (ensure_utc(o.effective_at), ensure_utc(o.observed_at)),
                )
                beta_suite = estimate_beta_suite(
                    ticker=ticker,
                    benchmark_ticker=bench_tkr,
                    target_points=self._forecast_engine._to_return_points(ordered_obs),
                    benchmark_points=self._forecast_engine._to_return_points(bench_obs),
                    as_of_time=as_of_utc,
                )
                shadow_payload["beta_comparison"] = beta_suite.model_dump(mode="json")

            feature_snapshot: dict[str, Any] = {
                "schema_version": "fcos-feature-snapshot-v1",
                "as_of_time": as_of_utc.isoformat(),
                "ticker": ticker,
                "source_ticker": sciie_result.source_ticker,
                "horizon_days": horizon_days,
                "model_id": model_id,
                "shock_severity": event.shock_severity,
                "attenuated_weight": row.transmission.attenuated_weight,
                "bottleneck_exposure": row.transmission.bottleneck_exposure,
                "path_evidence_tier": row.credibility.path_evidence_tier,
                "is_hypothesis": row.is_hypothesis,
                "pricing_state": pricing_assessment.pricing_state,
                "adv20_ratio": pricing_assessment.adv20_ratio,
                "alpha": pricing_assessment.alpha,
                "z_score": pricing_assessment.z_score,
                "hist_vol": hist_vol,
                "ewma_volatility": regime_snap.ewma_volatility,
                "vol_quantile_regime": regime_snap.vol_quantile_regime,
            }
            reliability = build_reliability_profile(
                is_calibrated=False,
                effective_sample_size=0.0,
                pricing_state=pricing_assessment.pricing_state,
                is_liquid=pricing_assessment.is_liquid,
                microstructure_warning=pricing_assessment.microstructure_warning,
                evidence_tier=row.credibility.path_evidence_tier,
                regime_uncertainty=regime_snap.regime_uncertainty,
                beta_quality_status=pricing_assessment.beta_quality_status,
            )

            prediction_key = (
                f"{ticker}:{as_of_utc.strftime('%Y%m%dT%H%M%SZ')}:h{horizon_days}:{model_id}"
            )
            generated = GeneratedPrediction(
                prediction_key=prediction_key,
                ticker=ticker,
                security_id=int(sec.id),
                event_id=event.event_id,
                horizon_days=horizon_days,
                direction=direction,
                probability=probability,
                expected_return=expected_ret,
                thesis=thesis,
                model_id=model_id,
                status="active",
                as_of_time=as_of_utc,
                target_at=target_at,
                baselines=baselines,
                reliability=reliability,
                feature_snapshot=feature_snapshot,
                shadow_outputs=shadow_payload,
            )
            if persist:
                self._forecast_engine.persist_prediction(self.session, generated)

            risk_notes = list(row.industry_and_counter.risk_notes)
            if low_liq_restricted and "indeterminate_low_liquidity" not in risk_notes:
                risk_notes.append("indeterminate_low_liquidity")

            context = EquityForecastContext(
                ticker=ticker,
                source_ticker=sciie_result.source_ticker,
                min_hop_count=row.transmission.min_hop_count,
                max_hop_count=row.transmission.max_hop_count,
                path_evidence_tier=row.credibility.path_evidence_tier,
                is_hypothesis=row.is_hypothesis,
                attenuated_weight=row.transmission.attenuated_weight,
                bottleneck_exposure=row.transmission.bottleneck_exposure,
                lag_days_min=row.transmission.lag_days_min,
                operational_direction=row.operational_impact.direction,
                pricing_state=pricing_assessment.pricing_state,
                pricing_display_label=pricing_assessment.display_label,
                is_liquid=pricing_assessment.is_liquid,
                adv20_ratio=pricing_assessment.adv20_ratio,
                alpha=pricing_assessment.alpha,
                z_score=pricing_assessment.z_score,
                low_liquidity_restricted=low_liq_restricted,
                liquidity_restriction_note=liq_note,
                mechanisms=list(row.industry_and_counter.mechanisms),
                counter_evidence=list(row.industry_and_counter.counter_evidence),
                risk_notes=risk_notes,
            )

            item = EquityPremarketForecast(
                ticker=ticker,
                security_id=int(sec.id),
                prediction=generated,
                impact_row=row,
                pricing_assessment=pricing_assessment,
                context=context,
            )
            if router is not None:
                llm_text, llm_err, records = self._optional_llm_thesis(
                    router=router,
                    run_id=run_id,
                    forecast=item,
                )
                item = item.model_copy(
                    update={
                        "llm_thesis": llm_text,
                        "llm_error": llm_err,
                        "call_records": records,
                    }
                )

            forecasts.append(item)

        return T1EquityForecastResult(
            as_of_time=as_of_utc,
            universe_id=self.universe_id,
            source_ticker=sciie_result.source_ticker,
            sciie_result=sciie_result,
            forecasts=forecasts,
        )

    def get_t1_security(self, ticker: str) -> Security | None:
        """按 ticker 查询活跃 T1 证券元数据（便于外部检查 ipo_date 等字段）。"""
        norm = ticker.strip().upper()
        return self.session.scalar(
            select(Security)
            .join(UniverseMembership, UniverseMembership.security_id == Security.id)
            .where(
                func.upper(Security.ticker) == norm,
                UniverseMembership.universe_id == self.universe_id,
                UniverseMembership.status == "active",
                UniverseMembership.tier == "T1",
            )
        )
