"""Phase B-05 单元测试：ModelRouter 三段式 Cache 排序、降级链与 BudgetGuard 边界。"""

from datetime import UTC, datetime

import pytest
from pydantic import BaseModel

from app.llm import (
    BudgetConfig,
    BudgetExceededError,
    BudgetGuard,
    BudgetStatus,
    ModelRouter,
    ModelRouteSpec,
    ModelRoutingError,
    build_cache_messages,
)
from app.providers.base import LLMResponse
from domain.models.governance import LLMCallRecord


class DummySchema(BaseModel):
    summary: str


class FakeLLMProvider:
    """可编程的测试用 LLMProvider 实现。"""

    def __init__(
        self,
        provider_name: str = "fake-anthropic",
        *,
        fail_models: set[str] | None = None,
        cost_usd: float = 1.0,
    ) -> None:
        self.provider_name = provider_name
        self.fail_models = fail_models or set()
        self.cost_usd = cost_usd
        self.calls: list[dict[str, str]] = []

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
        if model_id in self.fail_models:
            raise RuntimeError(f"Simulated failure for {model_id}")

        return LLMResponse(
            parsed_output={"summary": f"ok:{model_id}"},
            provider=self.provider_name,
            model_id=model_id,
            input_tokens=1200,
            cached_input_tokens=900,
            output_tokens=150,
            cost_usd=self.cost_usd,
            latency_ms=42,
            finish_reason="stop",
        )


def test_three_stage_cache_message_ordering() -> None:
    blocks = build_cache_messages(
        static_system_prompt="SYS_STATIC",
        semi_static_context="UNIVERSE_INDEX",
        dynamic_user_input="NEWS_ITEM",
    )
    assert len(blocks) == 3
    assert [b.content for b in blocks] == ["SYS_STATIC", "UNIVERSE_INDEX", "NEWS_ITEM"]
    assert [b.role for b in blocks] == ["system", "user", "user"]
    assert [b.cache_control for b in blocks] == [True, True, False]

    with pytest.raises(ValueError, match="static_system_prompt"):
        build_cache_messages(
            static_system_prompt="   ",
            semi_static_context="CTX",
            dynamic_user_input="INPUT",
        )

    with pytest.raises(ValueError, match="dynamic_user_input"):
        build_cache_messages(
            static_system_prompt="SYS",
            semi_static_context="CTX",
            dynamic_user_input="",
        )


def test_router_task_routing_and_cost_ledger() -> None:
    provider = FakeLLMProvider(cost_usd=0.25)
    sink_records: list[LLMCallRecord] = []
    router = ModelRouter(
        default_provider=provider,
        budget_guard=BudgetGuard(BudgetConfig(daily_limit_usd=10.0, monthly_limit_usd=100.0)),
        record_sink=sink_records.append,
    )

    result = router.generate(
        run_id="run-001",
        task_type="classify_extract",
        static_system_prompt="STATIC_RULES",
        semi_static_context="ENTITY_ALIAS_TABLE",
        dynamic_user_input="[P001] NVDA announced new GPU.",
        response_schema=DummySchema,
        prompt_version="v2",
        schema_version="v3",
    )

    assert result.response.model_id == "claude-haiku-5-5"
    assert not result.used_fallback
    assert result.attempted_models == ["claude-haiku-5-5"]
    assert [m.content for m in result.messages] == [
        "STATIC_RULES",
        "ENTITY_ALIAS_TABLE",
        "[P001] NVDA announced new GPU.",
    ]
    assert [m.cache_control for m in result.messages] == [True, True, False]

    assert len(provider.calls) == 1
    assert provider.calls[0]["static_system_prompt"] == "STATIC_RULES"
    assert provider.calls[0]["semi_static_context"] == "ENTITY_ALIAS_TABLE"
    assert provider.calls[0]["dynamic_user_input"] == "[P001] NVDA announced new GPU."

    assert len(sink_records) == 1
    rec = sink_records[0]
    assert rec.run_id == "run-001"
    assert rec.task_type == "classify_extract"
    assert rec.provider == "fake-anthropic"
    assert rec.model_id == "claude-haiku-5-5"
    assert rec.prompt_version == "v2"
    assert rec.schema_version == "v3"
    assert rec.input_tokens == 1200
    assert rec.cached_input_tokens == 900
    assert rec.output_tokens == 150
    assert rec.cost_usd == pytest.approx(0.25)
    assert rec.latency_ms == 42
    assert rec.status == "succeeded"


def test_router_fallback_chain_and_total_failure() -> None:
    provider = FakeLLMProvider(fail_models={"claude-opus-5-5"}, cost_usd=0.5)
    router = ModelRouter(
        default_provider=provider,
        routing_table={
            "s1_deep_analysis": ModelRouteSpec(
                default_model="claude-opus-5-5",
                fallback_models=["claude-sonnet-5-5", "claude-haiku-5-5"],
                is_s1=True,
            )
        },
    )

    result = router.generate(
        run_id="run-fallback",
        task_type="s1_deep_analysis",
        static_system_prompt="SYS",
        semi_static_context="CTX",
        dynamic_user_input="EVENT",
        response_schema=DummySchema,
    )

    assert result.used_fallback is True
    assert result.attempted_models == ["claude-opus-5-5", "claude-sonnet-5-5"]
    assert result.response.model_id == "claude-sonnet-5-5"
    assert len(router.call_records) == 2
    assert router.call_records[0].status == "failed"
    assert router.call_records[0].cost_usd == 0.0
    assert router.call_records[1].status == "succeeded"
    assert router.call_records[1].cost_usd == pytest.approx(0.5)

    all_fail_provider = FakeLLMProvider(
        fail_models={"claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"}
    )
    failing_router = ModelRouter(default_provider=all_fail_provider)
    with pytest.raises(ModelRoutingError, match="All models failed"):
        failing_router.generate(
            run_id="run-fail-all",
            task_type="s1_deep_analysis",
            static_system_prompt="SYS",
            semi_static_context="CTX",
            dynamic_user_input="EVENT",
            response_schema=DummySchema,
        )
    assert len(failing_router.call_records) == 3
    assert all(r.status == "failed" for r in failing_router.call_records)


def test_budget_guard_soft_alert_at_80_percent() -> None:
    alerts: list[BudgetStatus] = []
    guard = BudgetGuard(
        BudgetConfig(
            daily_limit_usd=100.0,
            monthly_limit_usd=1000.0,
            soft_alert_ratio=0.80,
            s1_reserve_ratio=0.15,
        ),
        on_soft_alert=alerts.append,
    )
    t0 = datetime(2026, 11, 16, 12, 0, tzinfo=UTC)

    status_below = guard.record_spend(79.99, as_of=t0)
    assert status_below.allowed is True
    assert status_below.soft_alert is False
    assert status_below.status == "ok"
    assert len(alerts) == 0

    status_at_80 = guard.record_spend(0.01, as_of=t0)
    assert status_at_80.allowed is True
    assert status_at_80.soft_alert is True
    assert status_at_80.degraded is False
    assert status_at_80.status == "soft_alert"
    assert status_at_80.daily_utilization == pytest.approx(0.80)
    assert len(alerts) == 1


def test_budget_guard_s1_reserve_and_hard_limit_boundaries() -> None:
    guard = BudgetGuard(
        BudgetConfig(
            daily_limit_usd=100.0,
            monthly_limit_usd=200.0,
            soft_alert_ratio=0.80,
            s1_reserve_ratio=0.15,
        )
    )
    t0 = datetime(2026, 11, 16, 12, 0, tzinfo=UTC)

    assert guard.s1_daily_reserve_usd == pytest.approx(15.0)
    assert guard.s1_monthly_reserve_usd == pytest.approx(30.0)

    # 花费 84.0，非 S1 仍有 1.0 可用（85.0 为非 S1 上限）
    guard.record_spend(84.0, as_of=t0)
    assert guard.evaluate(1.0, is_s1=False, as_of=t0).allowed is True

    # 若非 S1 尝试跨过 85% 线（84.0 + 1.01 = 85.01），必须被拦截以保护 15% S1 预留额度
    blocked_non_s1 = guard.evaluate(1.01, is_s1=False, as_of=t0)
    assert blocked_non_s1.allowed is False
    assert blocked_non_s1.degraded is True
    assert blocked_non_s1.status == "degraded_non_s1"

    # 推进到 85.0 边界后，非 S1 彻底降级暂停，但 S1 仍可使用 15% 预留额度
    guard.record_spend(1.0, as_of=t0)
    assert guard.evaluate(0.0, is_s1=False, as_of=t0).allowed is False

    s1_in_reserve = guard.evaluate(10.0, is_s1=True, as_of=t0)
    assert s1_in_reserve.allowed is True
    assert s1_in_reserve.soft_alert is True
    assert s1_in_reserve.degraded is False

    # S1 花费到 99.0，剩余 1.0；S1 尝试超出 100% 硬上限（1.01）时必须被拒绝
    guard.record_spend(14.0, is_s1=True, as_of=t0)
    assert guard.evaluate(1.0, is_s1=True, as_of=t0).allowed is True
    s1_over_hard = guard.evaluate(1.01, is_s1=True, as_of=t0)
    assert s1_over_hard.allowed is False
    assert s1_over_hard.degraded is True
    assert s1_over_hard.status == "hard_limit_exceeded"

    # 达到 100.0 硬上限后，即使 S1 也绝不可绕过硬上限
    guard.record_spend(1.0, is_s1=True, as_of=t0)
    s1_at_hard = guard.evaluate(0.0, is_s1=True, as_of=t0)
    assert s1_at_hard.allowed is False
    assert s1_at_hard.status == "hard_limit_exceeded"

    # 次日日预算重置，但月累计仍保留 100.0
    t_next_day = datetime(2026, 11, 17, 12, 0, tzinfo=UTC)
    assert guard.get_daily_spent(t_next_day) == 0.0
    assert guard.get_monthly_spent(t_next_day) == pytest.approx(100.0)
    # 次日再花 70.0，月累计达到 170.0（85% 月上限），非 S1 受月度 15% S1 预留保护
    guard.record_spend(70.0, as_of=t_next_day)
    assert guard.evaluate(0.0, is_s1=False, as_of=t_next_day).allowed is False
    assert guard.evaluate(30.0, is_s1=True, as_of=t_next_day).allowed is True
    assert guard.evaluate(30.01, is_s1=True, as_of=t_next_day).allowed is False


def test_router_enforces_budget_guard_degradation() -> None:
    provider = FakeLLMProvider(cost_usd=5.0)
    guard = BudgetGuard(
        BudgetConfig(
            daily_limit_usd=10.0,
            monthly_limit_usd=100.0,
            soft_alert_ratio=0.80,
            s1_reserve_ratio=0.15,
        )
    )
    router = ModelRouter(default_provider=provider, budget_guard=guard)
    t0 = datetime(2026, 11, 16, 14, 0, tzinfo=UTC)

    # 先花掉 8.5（85%），触及非 S1 边界
    guard.record_spend(8.5, as_of=t0)

    # 非 S1 任务被 BudgetGuard 自动降级拦截，不触发 Provider 调用
    with pytest.raises(BudgetExceededError) as exc_info:
        router.generate(
            run_id="run-blocked-non-s1",
            task_type="classify_extract",
            static_system_prompt="SYS",
            semi_static_context="CTX",
            dynamic_user_input="NEWS",
            response_schema=DummySchema,
            estimated_cost_usd=0.5,
            as_of=t0,
        )
    assert exc_info.value.status.status == "degraded_non_s1"
    assert len(provider.calls) == 0

    # S1 任务可使用预留的 15% 额度（1.5 USD）
    s1_res = router.generate(
        run_id="run-s1-ok",
        task_type="s1_deep_analysis",
        static_system_prompt="SYS",
        semi_static_context="CTX",
        dynamic_user_input="S1_EVENT",
        response_schema=DummySchema,
        estimated_cost_usd=1.0,
        as_of=t0,
    )
    assert s1_res.response.model_id == "claude-opus-5-5"
    assert len(provider.calls) == 1
