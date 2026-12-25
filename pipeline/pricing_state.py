"""Phase F1-01: 市场窗口统计与定价状态判定。

核心原则：
1. 纯确定性代码计算：事件窗口成交额占过去 20 日日均成交额比例（adv20_ratio）、
   相对基准 ETF（如 SPY/QQQ）的超额收益 alpha、以及历史波动率标准化 z_score。
2. 强制执行流动性硬门槛（默认 min_adv20_ratio = 0.005）：盘前/夜盘成交额未达标时，
   强制判定为 ``indeterminate_low_liquidity``（无法判断（流动性不足））。
3. 仅在流动性达标且预期/重叠事件上下文充足时，按 ``|z_score|`` 与方向一致性输出
   ``priced_in``、``partially_priced``、``unpriced`` 或 ``indeterminate``。
4. 可选调用 ``ModelRouter``（默认 ``pricing_explain`` -> Sonnet）生成文字解释；
   模型只负责解释，不参与任何数值计算或状态判定。
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from app.llm.budget import BudgetExceededError
from app.llm.router import ModelRouter, ModelRoutingError
from domain.models.governance import LLMCallRecord

if TYPE_CHECKING:
    from app.config_service import PricingStateConfig

PricingStateLabel = Literal[
    "priced_in",
    "partially_priced",
    "unpriced",
    "indeterminate",
    "indeterminate_low_liquidity",
]
ExpectedDirection = Literal["positive", "negative", "neutral", "unknown"]
MarketSession = Literal["regular", "premarket", "afterhours", "overnight"]

PRICING_STATE_DISPLAY_NAMES: dict[PricingStateLabel, str] = {
    "priced_in": "已定价",
    "partially_priced": "部分定价",
    "unpriced": "未定价",
    "indeterminate": "无法判断",
    "indeterminate_low_liquidity": "无法判断（流动性不足）",
}

DEFAULT_EXPLAIN_SYSTEM_PROMPT = (
    "你是金融市场事件定价分析助手。"
    "你会收到由确定性量化引擎计算出的市场窗口统计指标与定价状态结论。"
    "你的职责仅限于用简洁、客观的中文解释该确定性结论；"
    "严禁修改、重算或质疑给定的数值指标与定价状态标签。"
)


class PricingStateRules(BaseModel):
    """定价状态判定规则配置。"""

    model_config = ConfigDict(extra="forbid")

    min_adv20_ratio: float = Field(default=0.005, gt=0.0, le=1.0)
    zscore_priced_threshold: float = Field(default=2.0, gt=0.0)
    zscore_partial_threshold: float = Field(default=1.0, gt=0.0)
    benchmark_default: str = Field(default="SPY", min_length=1)

    @model_validator(mode="after")
    def _validate_thresholds(self) -> PricingStateRules:
        if self.zscore_priced_threshold <= self.zscore_partial_threshold:
            raise ValueError(
                "zscore_priced_threshold must be greater than zscore_partial_threshold"
            )
        return self

    @classmethod
    def from_pricing_state_config(cls, config: PricingStateConfig) -> PricingStateRules:
        """从配置中心的 PricingStateConfig 构造判定规则。"""
        return cls(
            min_adv20_ratio=config.liquidity_min_pct_adv20,
            zscore_priced_threshold=config.excess_return_zscore_priced,
            zscore_partial_threshold=config.excess_return_zscore_partial,
            benchmark_default=config.benchmark_default,
        )


class PricingWindowInput(BaseModel):
    """单个事件窗口的市场统计输入载荷。"""

    model_config = ConfigDict(extra="forbid")

    ticker: str = Field(min_length=1)
    benchmark_ticker: str = Field(default="SPY", min_length=1)
    session: MarketSession = "regular"

    window_dollar_volume: float | None = Field(default=None, ge=0.0)
    adv20_dollar_volume: float | None = Field(default=None, gt=0.0)

    target_return: float | None = None
    benchmark_return: float | None = None
    beta: float = Field(default=1.0)
    historical_volatility: float | None = Field(default=None, ge=0.0)

    expected_direction: ExpectedDirection = "unknown"
    has_sufficient_expectation_context: bool = True
    has_confounding_overlap: bool = False
    overlapping_events_count: int = Field(default=0, ge=0)

    beta_estimate_method: str = "static"
    beta_quality_status: Literal[
        "ok", "insufficient_history", "degenerate_benchmark", "stale"
    ] = "ok"
    innovation_std: float | None = Field(default=None, gt=0.0)
    amihud_illiquidity: float | None = Field(default=None, ge=0.0)
    amihud_self_quantile: float | None = Field(default=None, ge=0.0, le=1.0)
    price_impact_proxy: float | None = Field(default=None, ge=0.0)
    microstructure_warning: bool = False
    microstructure_note: str | None = None

    event_id: str | None = None
    event_summary: str = ""


class PricingExplanationOutput(BaseModel):
    """ModelRouter 生成的定价状态文字解释结构。"""

    explanation: str = Field(min_length=1)
    key_drivers: list[str] = Field(default_factory=list)
    caveats: list[str] = Field(default_factory=list)


class PricingStateAssessment(BaseModel):
    """市场窗口统计与定价状态判定的完整结果。"""

    model_config = ConfigDict(arbitrary_types_allowed=True, extra="forbid")

    ticker: str
    benchmark_ticker: str
    session: MarketSession
    pricing_state: PricingStateLabel
    display_label: str

    adv20_ratio: float | None = None
    min_adv20_ratio: float
    is_liquid: bool

    target_return: float | None = None
    benchmark_return: float | None = None
    beta: float
    raw_excess_return: float | None = None
    alpha: float | None = None
    historical_volatility: float | None = None
    z_score: float | None = None
    abs_z_score: float | None = None

    expected_direction: ExpectedDirection
    direction_consistent: bool | None = None
    reason: str

    beta_estimate_method: str = "static"
    beta_quality_status: Literal[
        "ok", "insufficient_history", "degenerate_benchmark", "stale"
    ] = "ok"
    amihud_illiquidity: float | None = None
    amihud_self_quantile: float | None = None
    price_impact_proxy: float | None = None
    microstructure_warning: bool = False
    microstructure_note: str | None = None

    explanation: str | None = None
    explanation_key_drivers: list[str] = Field(default_factory=list)
    explanation_caveats: list[str] = Field(default_factory=list)
    explanation_model: str | None = None
    explanation_error: str | None = None
    call_records: list[LLMCallRecord] = Field(default_factory=list)


def compute_adv20_ratio(window_dollar_volume: float, adv20_dollar_volume: float) -> float:
    """确定性计算事件窗口成交额占过去 20 日日均成交额比例。"""
    if window_dollar_volume < 0.0:
        raise ValueError("window_dollar_volume must be non-negative")
    if adv20_dollar_volume <= 0.0:
        raise ValueError("adv20_dollar_volume must be positive")
    return window_dollar_volume / adv20_dollar_volume


def compute_excess_return(
    target_return: float,
    benchmark_return: float,
    *,
    beta: float = 1.0,
) -> float:
    """确定性计算剥离基准收益后的超额收益 alpha。

    默认 ``beta=1.0`` 时，``alpha = target_return - benchmark_return``；
    传入自定义 ``beta`` 时，``alpha = target_return - beta * benchmark_return``。
    """
    return target_return - beta * benchmark_return


def compute_z_score(alpha: float, historical_volatility: float) -> float:
    """确定性计算历史波动率标准化 z_score。"""
    if historical_volatility <= 0.0:
        raise ValueError("historical_volatility must be positive")
    return alpha / historical_volatility


def _make_assessment(
    data: PricingWindowInput,
    rules: PricingStateRules,
    *,
    pricing_state: PricingStateLabel,
    adv20_ratio: float | None,
    is_liquid: bool,
    raw_excess_return: float | None,
    alpha: float | None,
    z_score: float | None,
    direction_consistent: bool | None,
    reason: str,
) -> PricingStateAssessment:
    return PricingStateAssessment(
        ticker=data.ticker,
        benchmark_ticker=data.benchmark_ticker,
        session=data.session,
        pricing_state=pricing_state,
        display_label=PRICING_STATE_DISPLAY_NAMES[pricing_state],
        adv20_ratio=adv20_ratio,
        min_adv20_ratio=rules.min_adv20_ratio,
        is_liquid=is_liquid,
        target_return=data.target_return,
        benchmark_return=data.benchmark_return,
        beta=data.beta,
        raw_excess_return=raw_excess_return,
        alpha=alpha,
        historical_volatility=data.historical_volatility,
        z_score=z_score,
        abs_z_score=abs(z_score) if z_score is not None else None,
        expected_direction=data.expected_direction,
        direction_consistent=direction_consistent,
        reason=reason,
        beta_estimate_method=data.beta_estimate_method,
        beta_quality_status=data.beta_quality_status,
        amihud_illiquidity=data.amihud_illiquidity,
        amihud_self_quantile=data.amihud_self_quantile,
        price_impact_proxy=data.price_impact_proxy,
        microstructure_warning=data.microstructure_warning,
        microstructure_note=data.microstructure_note,
    )


def evaluate_pricing_state(
    data: PricingWindowInput,
    rules: PricingStateRules | None = None,
) -> PricingStateAssessment:
    """纯确定性执行市场窗口统计与定价状态判定。"""
    active_rules = rules or PricingStateRules()

    adv20_ratio: float | None = None
    if (
        data.window_dollar_volume is not None
        and data.adv20_dollar_volume is not None
        and data.adv20_dollar_volume > 0.0
    ):
        adv20_ratio = compute_adv20_ratio(data.window_dollar_volume, data.adv20_dollar_volume)

    raw_excess_return: float | None = None
    alpha: float | None = None
    if data.target_return is not None and data.benchmark_return is not None:
        raw_excess_return = compute_excess_return(
            data.target_return,
            data.benchmark_return,
            beta=1.0,
        )
        alpha = compute_excess_return(
            data.target_return,
            data.benchmark_return,
            beta=data.beta,
        )

    z_score: float | None = None
    vol_denominator = (
        data.historical_volatility
        if data.historical_volatility is not None and data.historical_volatility > 0.0
        else data.innovation_std
    )
    if alpha is not None and vol_denominator is not None and vol_denominator > 0.0:
        z_score = compute_z_score(alpha, vol_denominator)

    # 1. 强制执行流动性硬门槛
    if adv20_ratio is None or adv20_ratio < active_rules.min_adv20_ratio:
        ratio_desc = "缺失" if adv20_ratio is None else f"{adv20_ratio:.4%}"
        return _make_assessment(
            data,
            active_rules,
            pricing_state="indeterminate_low_liquidity",
            adv20_ratio=adv20_ratio,
            is_liquid=False,
            raw_excess_return=raw_excess_return,
            alpha=alpha,
            z_score=z_score,
            direction_consistent=None,
            reason=(
                f"时段 {data.session} 成交额占比 adv20_ratio={ratio_desc} "
                f"未达到流动性硬门槛 {active_rules.min_adv20_ratio:.4%}，"
                "强制判定为无法判断（流动性不足）。"
            ),
        )

    # 2. 校验预期与重叠事件上下文、以及行情/波动率完备性
    if data.has_confounding_overlap:
        return _make_assessment(
            data,
            active_rules,
            pricing_state="indeterminate",
            adv20_ratio=adv20_ratio,
            is_liquid=True,
            raw_excess_return=raw_excess_return,
            alpha=alpha,
            z_score=z_score,
            direction_consistent=None,
            reason=(
                f"存在重叠干扰事件（overlapping_events_count={data.overlapping_events_count}），"
                "无法独立归因，判定为无法判断。"
            ),
        )

    if not data.has_sufficient_expectation_context or data.expected_direction == "unknown":
        return _make_assessment(
            data,
            active_rules,
            pricing_state="indeterminate",
            adv20_ratio=adv20_ratio,
            is_liquid=True,
            raw_excess_return=raw_excess_return,
            alpha=alpha,
            z_score=z_score,
            direction_consistent=None,
            reason="事件预期方向或上下文信息不足，无法判定定价状态。",
        )

    if alpha is None or z_score is None:
        return _make_assessment(
            data,
            active_rules,
            pricing_state="indeterminate",
            adv20_ratio=adv20_ratio,
            is_liquid=True,
            raw_excess_return=raw_excess_return,
            alpha=alpha,
            z_score=z_score,
            direction_consistent=None,
            reason="缺少收益率或有效历史波动率数据，无法计算 z_score，判定为无法判断。",
        )

    # 3. 流动性达标且上下文充足：按 |z_score| 与方向一致性判定
    abs_z = abs(z_score)
    if data.expected_direction == "neutral":
        if abs_z < active_rules.zscore_partial_threshold:
            return _make_assessment(
                data,
                active_rules,
                pricing_state="priced_in",
                adv20_ratio=adv20_ratio,
                is_liquid=True,
                raw_excess_return=raw_excess_return,
                alpha=alpha,
                z_score=z_score,
                direction_consistent=True,
                reason=(
                    f"预期中性且 |z_score|={abs_z:.2f} < "
                    f"{active_rules.zscore_partial_threshold:.2f}，"
                    "市场波动符合中性预期（已定价）。"
                ),
            )
        return _make_assessment(
            data,
            active_rules,
            pricing_state="indeterminate",
            adv20_ratio=adv20_ratio,
            is_liquid=True,
            raw_excess_return=raw_excess_return,
            alpha=alpha,
            z_score=z_score,
            direction_consistent=False,
            reason=(
                f"预期中性但出现显著超额波动 |z_score|={abs_z:.2f} "
                f">= {active_rules.zscore_partial_threshold:.2f}，判定为无法判断。"
            ),
        )

    expected_sign = 1.0 if data.expected_direction == "positive" else -1.0
    signed_z = z_score * expected_sign

    if signed_z >= active_rules.zscore_priced_threshold:
        return _make_assessment(
            data,
            active_rules,
            pricing_state="priced_in",
            adv20_ratio=adv20_ratio,
            is_liquid=True,
            raw_excess_return=raw_excess_return,
            alpha=alpha,
            z_score=z_score,
            direction_consistent=True,
            reason=(
                f"超额收益 alpha={alpha:+.4f} 与预期方向 {data.expected_direction} 一致，"
                f"且 |z_score|={abs_z:.2f} >= {active_rules.zscore_priced_threshold:.2f}，"
                "判定为已定价。"
            ),
        )

    if signed_z >= active_rules.zscore_partial_threshold:
        return _make_assessment(
            data,
            active_rules,
            pricing_state="partially_priced",
            adv20_ratio=adv20_ratio,
            is_liquid=True,
            raw_excess_return=raw_excess_return,
            alpha=alpha,
            z_score=z_score,
            direction_consistent=True,
            reason=(
                f"超额收益 alpha={alpha:+.4f} 与预期方向 {data.expected_direction} 一致，"
                f"|z_score|={abs_z:.2f} 位于 [{active_rules.zscore_partial_threshold:.2f}, "
                f"{active_rules.zscore_priced_threshold:.2f}) 区间，判定为部分定价。"
            ),
        )

    if abs_z < active_rules.zscore_partial_threshold:
        return _make_assessment(
            data,
            active_rules,
            pricing_state="unpriced",
            adv20_ratio=adv20_ratio,
            is_liquid=True,
            raw_excess_return=raw_excess_return,
            alpha=alpha,
            z_score=z_score,
            direction_consistent=signed_z >= 0.0,
            reason=(
                f"剥离基准 {data.benchmark_ticker} 后超额收益 alpha={alpha:+.4f}，"
                f"|z_score|={abs_z:.2f} < {active_rules.zscore_partial_threshold:.2f}，"
                "尚未体现显著超额定价（未定价）。"
            ),
        )

    return _make_assessment(
        data,
        active_rules,
        pricing_state="indeterminate",
        adv20_ratio=adv20_ratio,
        is_liquid=True,
        raw_excess_return=raw_excess_return,
        alpha=alpha,
        z_score=z_score,
        direction_consistent=False,
        reason=(
            f"超额收益 alpha={alpha:+.4f}（z_score={z_score:+.2f}）与预期方向 "
            f"{data.expected_direction} 显著背离，判定为无法判断。"
        ),
    )


def explain_pricing_state(
    assessment: PricingStateAssessment,
    *,
    router: ModelRouter,
    run_id: str = "pricing-state",
    task_type: str = "pricing_explain",
    event_summary: str = "",
) -> PricingStateAssessment:
    """可选调用 ModelRouter（默认 Sonnet）生成定价状态文字解释（模型只解释，不算数）。"""
    semi_static_context = (
        "定价状态标签定义："
        "priced_in=已定价，partially_priced=部分定价，unpriced=未定价，"
        "indeterminate=无法判断，indeterminate_low_liquidity=无法判断（流动性不足）。"
    )
    dynamic_user_input = (
        f"标的: {assessment.ticker} | 基准: {assessment.benchmark_ticker} "
        f"| 时段: {assessment.session}\n"
        f"确定性结论: {assessment.pricing_state} ({assessment.display_label})\n"
        f"adv20_ratio: {assessment.adv20_ratio} (门槛: {assessment.min_adv20_ratio})\n"
        f"target_return: {assessment.target_return}, "
        f"benchmark_return: {assessment.benchmark_return}, "
        f"beta: {assessment.beta}, alpha: {assessment.alpha}, z_score: {assessment.z_score}\n"
        f"预期方向: {assessment.expected_direction}, 方向一致: {assessment.direction_consistent}\n"
        f"确定性依据: {assessment.reason}\n"
        f"事件摘要: {event_summary or '无'}"
    )

    try:
        routed = router.generate(
            run_id=run_id,
            task_type=task_type,
            static_system_prompt=DEFAULT_EXPLAIN_SYSTEM_PROMPT,
            semi_static_context=semi_static_context,
            dynamic_user_input=dynamic_user_input,
            response_schema=PricingExplanationOutput,
        )
    except (ModelRoutingError, BudgetExceededError, ValueError) as exc:
        return assessment.model_copy(update={"explanation_error": str(exc)})

    parsed = PricingExplanationOutput.model_validate(routed.response.parsed_output)
    return assessment.model_copy(
        update={
            "explanation": parsed.explanation,
            "explanation_key_drivers": parsed.key_drivers,
            "explanation_caveats": parsed.caveats,
            "explanation_model": routed.response.model_id,
            "explanation_error": None,
            "call_records": [*assessment.call_records, routed.record],
        }
    )


def assess_pricing_state(
    data: PricingWindowInput,
    *,
    rules: PricingStateRules | None = None,
    router: ModelRouter | None = None,
    run_id: str = "pricing-state",
    task_type: str = "pricing_explain",
) -> PricingStateAssessment:
    """一站式执行确定性定价状态判定，并按需调用 ModelRouter 生成文字解释。"""
    assessment = evaluate_pricing_state(data, rules=rules)
    if router is None:
        return assessment
    return explain_pricing_state(
        assessment,
        router=router,
        run_id=run_id,
        task_type=task_type,
        event_summary=data.event_summary,
    )
