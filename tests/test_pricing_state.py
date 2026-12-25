"""Phase F1-01 单元测试：市场窗口统计、流动性硬门槛、Beta 剥离与定价状态判定。"""

from __future__ import annotations

from typing import Any

import pytest
from pydantic import BaseModel

from app.config_service import PricingStateConfig
from app.llm import BudgetConfig, BudgetGuard, ModelRouter
from app.providers.base import LLMResponse
from pipeline.pricing_state import (
    PricingStateRules,
    PricingWindowInput,
    assess_pricing_state,
    compute_adv20_ratio,
    compute_excess_return,
    compute_z_score,
    evaluate_pricing_state,
)


class MockExplainLLMProvider:
    """仅用于测试可选定价解释生成的 Mock LLMProvider。"""

    def __init__(
        self,
        outputs_by_model: dict[str, dict[str, Any]],
        *,
        fail_models: set[str] | None = None,
    ) -> None:
        self.provider_name = "mock-anthropic"
        self._outputs_by_model = outputs_by_model
        self._fail_models = fail_models or set()
        self.calls: list[dict[str, Any]] = []

    def generate_structured(
        self,
        *,
        static_system_prompt: str,
        semi_static_context: str,
        dynamic_user_input: str,
        response_schema: type[BaseModel],
        model_id: str,
        max_tokens: int = 2048,
        timeout_seconds: float = 60.0,
    ) -> LLMResponse:
        self.calls.append(
            {
                "model_id": model_id,
                "static_system_prompt": static_system_prompt,
                "semi_static_context": semi_static_context,
                "dynamic_user_input": dynamic_user_input,
                "schema_name": response_schema.__name__,
            }
        )
        if model_id in self._fail_models:
            raise RuntimeError(f"Simulated error for {model_id}")

        return LLMResponse(
            parsed_output=self._outputs_by_model[model_id],
            provider=self.provider_name,
            model_id=model_id,
            input_tokens=600,
            cached_input_tokens=400,
            output_tokens=120,
            cost_usd=0.015,
            latency_ms=65,
            finish_reason="stop",
        )


def test_deterministic_metrics_and_beta_stripped_alpha() -> None:
    """验证 adv20_ratio、Beta 剥离超额收益 alpha 与 z_score 的纯确定性计算。"""
    assert compute_adv20_ratio(2_500_000.0, 100_000_000.0) == pytest.approx(0.025)
    # 默认 beta=1.0 时 alpha = target_return - benchmark_return
    assert compute_excess_return(0.045, 0.015) == pytest.approx(0.03)
    # 自定义 beta=1.4 时 alpha = target_return - 1.4 * benchmark_return
    assert compute_excess_return(0.045, 0.015, beta=1.4) == pytest.approx(0.024)
    assert compute_z_score(0.03, 0.015) == pytest.approx(2.0)

    with pytest.raises(ValueError, match="adv20_dollar_volume"):
        compute_adv20_ratio(100.0, 0.0)
    with pytest.raises(ValueError, match="historical_volatility"):
        compute_z_score(0.02, 0.0)


def test_premarket_thin_liquidity_forces_indeterminate_low_liquidity() -> None:
    """盘前/夜盘极薄成交（adv20_ratio < 0.005）即使涨跌幅极大也必须强制判定为流动性不足。"""
    premarket_thin = PricingWindowInput(
        ticker="NVDA",
        benchmark_ticker="QQQ",
        session="premarket",
        window_dollar_volume=1_200_000.0,
        adv20_dollar_volume=500_000_000.0,  # adv20_ratio = 0.0024 < 0.005
        target_return=0.085,
        benchmark_return=0.002,
        historical_volatility=0.02,
        expected_direction="positive",
        event_summary="盘前少量撮合拉升 8.5%",
    )

    result = evaluate_pricing_state(premarket_thin)

    assert result.adv20_ratio == pytest.approx(0.0024)
    assert result.is_liquid is False
    assert result.pricing_state == "indeterminate_low_liquidity"
    assert result.display_label == "无法判断（流动性不足）"
    # 统计指标仍如实记录，不被篡改
    assert result.alpha == pytest.approx(0.083)
    assert result.z_score == pytest.approx(4.15)


def test_overnight_missing_volume_triggers_low_liquidity() -> None:
    """夜盘缺失成交额数据时同样触发流动性硬门槛保护。"""
    overnight_missing = PricingWindowInput(
        ticker="AAPL",
        session="overnight",
        window_dollar_volume=None,
        adv20_dollar_volume=200_000_000.0,
        target_return=0.03,
        benchmark_return=0.005,
        historical_volatility=0.015,
        expected_direction="positive",
    )

    result = evaluate_pricing_state(overnight_missing)
    assert result.is_liquid is False
    assert result.pricing_state == "indeterminate_low_liquidity"
    assert result.display_label == "无法判断（流动性不足）"


def test_broad_market_rally_debunks_false_pricing_in() -> None:
    """大盘同涨去伪存真：个股随大盘上涨 +4.0%，但 SPY 同期 +3.8%，剥离后实为未定价。"""
    rally_together = PricingWindowInput(
        ticker="MSFT",
        benchmark_ticker="SPY",
        session="regular",
        window_dollar_volume=80_000_000.0,
        adv20_dollar_volume=1_000_000_000.0,  # adv20_ratio = 0.08 >= 0.005
        target_return=0.040,
        benchmark_return=0.038,
        beta=1.0,
        historical_volatility=0.015,
        expected_direction="positive",
        event_summary="公司发布 AI 产品更新，当日大盘普涨",
    )

    result = evaluate_pricing_state(rally_together)

    assert result.is_liquid is True
    assert result.alpha == pytest.approx(0.002)
    assert result.z_score == pytest.approx(0.002 / 0.015)
    assert result.pricing_state == "unpriced"
    assert result.display_label == "未定价"


def test_beta_adjusted_rally_debunks_high_beta_stock() -> None:
    """高 Beta 股在大盘大涨时表面超涨，经 Beta 剥离后实际 alpha 为负/极低 -> 未定价。"""
    high_beta = PricingWindowInput(
        ticker="AMD",
        benchmark_ticker="QQQ",
        session="regular",
        window_dollar_volume=50_000_000.0,
        adv20_dollar_volume=800_000_000.0,
        target_return=0.045,
        benchmark_return=0.030,
        beta=1.5,  # beta * benchmark_return = 0.045 -> alpha = 0.0
        historical_volatility=0.02,
        expected_direction="positive",
    )

    result = evaluate_pricing_state(high_beta)

    assert result.raw_excess_return == pytest.approx(0.015)
    assert result.alpha == pytest.approx(0.0)
    assert result.z_score == pytest.approx(0.0)
    assert result.pricing_state == "unpriced"


def test_priced_in_and_partially_priced_states() -> None:
    """流动性达标且方向一致时，按 |z_score| 正确区分已定价与部分定价（含负向事件）。"""
    priced_in_case = PricingWindowInput(
        ticker="TSM",
        benchmark_ticker="SPY",
        session="regular",
        window_dollar_volume=60_000_000.0,
        adv20_dollar_volume=1_000_000_000.0,
        target_return=0.055,
        benchmark_return=0.005,
        historical_volatility=0.02,  # alpha = 0.05, z = 2.5 >= 2.0
        expected_direction="positive",
    )
    partial_negative_case = PricingWindowInput(
        ticker="INTC",
        benchmark_ticker="SPY",
        session="regular",
        window_dollar_volume=30_000_000.0,
        adv20_dollar_volume=500_000_000.0,
        target_return=-0.025,
        benchmark_return=0.005,
        historical_volatility=0.02,  # alpha = -0.03, z = -1.5, |z| in [1.0, 2.0)
        expected_direction="negative",
    )

    res_priced = evaluate_pricing_state(priced_in_case)
    res_partial = evaluate_pricing_state(partial_negative_case)

    assert res_priced.pricing_state == "priced_in"
    assert res_priced.display_label == "已定价"
    assert res_priced.direction_consistent is True

    assert res_partial.pricing_state == "partially_priced"
    assert res_partial.display_label == "部分定价"
    assert res_partial.direction_consistent is True


def test_indeterminate_for_direction_divergence_overlap_and_missing_context() -> None:
    """方向显著背离、存在重叠干扰事件或预期上下文不足时，均输出 indeterminate。"""
    divergent = PricingWindowInput(
        ticker="META",
        window_dollar_volume=20_000_000.0,
        adv20_dollar_volume=500_000_000.0,
        target_return=-0.04,
        benchmark_return=0.01,
        historical_volatility=0.02,  # z = -2.5 vs expected positive
        expected_direction="positive",
    )
    confounded = PricingWindowInput(
        ticker="META",
        window_dollar_volume=20_000_000.0,
        adv20_dollar_volume=500_000_000.0,
        target_return=0.05,
        benchmark_return=0.0,
        historical_volatility=0.02,
        expected_direction="positive",
        has_confounding_overlap=True,
        overlapping_events_count=2,
    )
    missing_context = PricingWindowInput(
        ticker="META",
        window_dollar_volume=20_000_000.0,
        adv20_dollar_volume=500_000_000.0,
        target_return=0.05,
        benchmark_return=0.0,
        historical_volatility=0.02,
        expected_direction="unknown",
        has_sufficient_expectation_context=False,
    )

    res_div = evaluate_pricing_state(divergent)
    res_conf = evaluate_pricing_state(confounded)
    res_ctx = evaluate_pricing_state(missing_context)

    assert res_div.pricing_state == "indeterminate"
    assert res_div.direction_consistent is False
    assert res_conf.pricing_state == "indeterminate"
    assert res_ctx.pricing_state == "indeterminate"


def test_rules_from_config_service() -> None:
    """验证可从 app.config_service.PricingStateConfig 转换判定规则。"""
    cfg = PricingStateConfig(
        liquidity_min_pct_adv20=0.01,
        excess_return_zscore_priced=2.5,
        excess_return_zscore_partial=1.2,
        benchmark_default="QQQ",
    )
    rules = PricingStateRules.from_pricing_state_config(cfg)
    assert rules.min_adv20_ratio == pytest.approx(0.01)
    assert rules.zscore_priced_threshold == pytest.approx(2.5)
    assert rules.zscore_partial_threshold == pytest.approx(1.2)
    assert rules.benchmark_default == "QQQ"


def test_optional_model_router_explains_without_altering_numbers() -> None:
    """ModelRouter（Sonnet）仅生成文字解释，不修改确定性数值与定价状态。"""
    provider = MockExplainLLMProvider(
        outputs_by_model={
            "claude-sonnet-5-5": {
                "explanation": "标的随 SPY 同涨，剥离基准后超额收益接近零，事件尚未被定价。",
                "key_drivers": ["target_return=4.0%", "benchmark_return=3.8%", "z_score=0.13"],
                "caveats": ["需关注盘后进一步量能变化"],
            }
        }
    )
    router = ModelRouter(
        default_provider=provider,
        budget_guard=BudgetGuard(BudgetConfig(daily_limit_usd=10.0, monthly_limit_usd=100.0)),
    )
    payload = PricingWindowInput(
        ticker="MSFT",
        benchmark_ticker="SPY",
        session="regular",
        window_dollar_volume=80_000_000.0,
        adv20_dollar_volume=1_000_000_000.0,
        target_return=0.040,
        benchmark_return=0.038,
        historical_volatility=0.015,
        expected_direction="positive",
        event_summary="AI 产品更新",
    )

    result = assess_pricing_state(payload, router=router, run_id="run-f1-01")

    assert result.pricing_state == "unpriced"
    assert result.alpha == pytest.approx(0.002)
    assert result.explanation_model == "claude-sonnet-5-5"
    assert result.explanation is not None and "未" in result.explanation
    assert len(result.call_records) == 1
    assert result.call_records[0].task_type == "pricing_explain"
    assert provider.calls[0]["model_id"] == "claude-sonnet-5-5"


def test_model_router_failure_preserves_deterministic_assessment() -> None:
    """即使 ModelRouter 调用失败，确定性定价状态结果依然完整保留。"""
    provider = MockExplainLLMProvider(
        outputs_by_model={},
        fail_models={"claude-sonnet-5-5", "claude-haiku-5-5"},
    )
    router = ModelRouter(default_provider=provider)
    payload = PricingWindowInput(
        ticker="NVDA",
        session="premarket",
        window_dollar_volume=500_000.0,
        adv20_dollar_volume=500_000_000.0,
        target_return=0.06,
        benchmark_return=0.0,
        historical_volatility=0.02,
        expected_direction="positive",
    )

    result = assess_pricing_state(payload, router=router)

    assert result.pricing_state == "indeterminate_low_liquidity"
    assert result.explanation is None
    assert result.explanation_error is not None
