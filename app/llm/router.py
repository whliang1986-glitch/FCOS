"""统一 Model Router：封装 LLMProvider、三段式 Prompt Caching 编排、降级链与成本账本记录。"""

from collections.abc import Callable, Mapping
from datetime import UTC, datetime

from pydantic import BaseModel, Field

from app.llm.budget import BudgetExceededError, BudgetGuard, BudgetStatus
from app.providers.base import LLMMessageBlock, LLMProvider, LLMResponse
from domain.models.governance import LLMCallRecord


class ModelRouteSpec(BaseModel):
    """单个任务类型的模型路由与降级链配置。"""

    default_model: str
    fallback_models: list[str] = Field(default_factory=list)
    is_s1: bool = False


class RoutedLLMResult(BaseModel):
    """路由调用结果（含响应、成本账本记录、预算状态与三段式消息序列）。"""

    model_config = {"arbitrary_types_allowed": True}

    response: LLMResponse
    record: LLMCallRecord
    budget_status: BudgetStatus
    messages: list[LLMMessageBlock]
    used_fallback: bool
    attempted_models: list[str]


class ModelRoutingError(RuntimeError):
    """当主模型与全部降级链均失败或无法路由时抛出。"""


DEFAULT_ROUTING_TABLE: dict[str, ModelRouteSpec] = {
    "classify_extract": ModelRouteSpec(
        default_model="claude-haiku-5-5",
        fallback_models=["claude-sonnet-5-5"],
        is_s1=False,
    ),
    "anchor_quote": ModelRouteSpec(
        default_model="claude-haiku-5-5",
        fallback_models=["claude-sonnet-5-5"],
        is_s1=False,
    ),
    "summarize": ModelRouteSpec(
        default_model="claude-haiku-5-5",
        fallback_models=["claude-sonnet-5-5"],
        is_s1=False,
    ),
    "entity_resolution": ModelRouteSpec(
        default_model="claude-sonnet-5-5",
        fallback_models=["claude-haiku-5-5"],
        is_s1=False,
    ),
    "relation_extract": ModelRouteSpec(
        default_model="claude-sonnet-5-5",
        fallback_models=["claude-haiku-5-5"],
        is_s1=False,
    ),
    "sciie_impact": ModelRouteSpec(
        default_model="claude-sonnet-5-5",
        fallback_models=["claude-haiku-5-5"],
        is_s1=False,
    ),
    "pricing_explain": ModelRouteSpec(
        default_model="claude-sonnet-5-5",
        fallback_models=["claude-haiku-5-5"],
        is_s1=False,
    ),
    "postmarket_review": ModelRouteSpec(
        default_model="claude-sonnet-5-5",
        fallback_models=["claude-haiku-5-5"],
        is_s1=False,
    ),
    "s1_deep_analysis": ModelRouteSpec(
        default_model="claude-opus-5-5",
        fallback_models=["claude-sonnet-5-5", "claude-haiku-5-5"],
        is_s1=True,
    ),
    "premarket_forecast": ModelRouteSpec(
        default_model="claude-opus-5-5",
        fallback_models=["claude-sonnet-5-5"],
        is_s1=False,
    ),
    "reviewer": ModelRouteSpec(
        default_model="claude-opus-5-5",
        fallback_models=["claude-sonnet-5-5"],
        is_s1=False,
    ),
}


def build_cache_messages(
    *,
    static_system_prompt: str,
    semi_static_context: str,
    dynamic_user_input: str,
) -> list[LLMMessageBlock]:
    """强制按三段式 Prompt Caching 顺序构造消息块。

    顺序固定为：
    1. static_system_prompt (Static, Cached)
    2. semi_static_context  (Semi-Static, Cached)
    3. dynamic_user_input   (Dynamic, Uncached)
    """
    if not static_system_prompt.strip():
        raise ValueError("static_system_prompt must not be empty")
    if not dynamic_user_input.strip():
        raise ValueError("dynamic_user_input must not be empty")

    return [
        LLMMessageBlock(
            role="system",
            content=static_system_prompt,
            cache_control=True,
        ),
        LLMMessageBlock(
            role="user",
            content=semi_static_context,
            cache_control=True,
        ),
        LLMMessageBlock(
            role="user",
            content=dynamic_user_input,
            cache_control=False,
        ),
    ]


class ModelRouter:
    """统一模型路由器：三段式 Cache 编排、按 task_type 路由与降级、预算护栏与成本记录。"""

    def __init__(
        self,
        *,
        default_provider: LLMProvider | None = None,
        model_providers: Mapping[str, LLMProvider] | None = None,
        routing_table: Mapping[str, ModelRouteSpec] | None = None,
        budget_guard: BudgetGuard | None = None,
        record_sink: Callable[[LLMCallRecord], None] | None = None,
    ) -> None:
        if default_provider is None and not model_providers:
            raise ValueError("At least one of default_provider or model_providers is required")

        self._default_provider = default_provider
        self._model_providers: dict[str, LLMProvider] = dict(model_providers or {})
        self._routing_table: dict[str, ModelRouteSpec] = (
            dict(routing_table) if routing_table is not None else dict(DEFAULT_ROUTING_TABLE)
        )
        self.budget_guard = budget_guard or BudgetGuard()
        self._record_sink = record_sink
        self.call_records: list[LLMCallRecord] = []

    def get_route(self, task_type: str) -> ModelRouteSpec:
        """获取指定任务类型的路由配置。"""
        if task_type not in self._routing_table:
            raise ValueError(f"Unknown task_type: {task_type}")
        return self._routing_table[task_type]

    def _resolve_provider(self, model_id: str) -> LLMProvider:
        if model_id in self._model_providers:
            return self._model_providers[model_id]
        if self._default_provider is not None:
            return self._default_provider
        raise ModelRoutingError(f"No LLMProvider registered for model_id={model_id}")

    def _emit_record(self, record: LLMCallRecord) -> None:
        self.call_records.append(record)
        if self._record_sink is not None:
            self._record_sink(record)

    def generate(
        self,
        *,
        run_id: str,
        task_type: str,
        static_system_prompt: str,
        semi_static_context: str,
        dynamic_user_input: str,
        response_schema: type[BaseModel],
        estimated_cost_usd: float = 0.0,
        is_s1: bool | None = None,
        prompt_version: str = "v1",
        schema_version: str = "v1",
        max_tokens: int = 2048,
        timeout_seconds: float = 60.0,
        as_of: datetime | None = None,
    ) -> RoutedLLMResult:
        """执行路由后的结构化模型调用，强制三段式 Cache 顺序并记录成本账本。"""
        route = self.get_route(task_type)
        effective_is_s1 = route.is_s1 if is_s1 is None else is_s1

        # 强制三段式 Cache 消息顺序校验与构造
        messages = build_cache_messages(
            static_system_prompt=static_system_prompt,
            semi_static_context=semi_static_context,
            dynamic_user_input=dynamic_user_input,
        )

        # 预算硬护栏检查（80% 软告警 / 15% S1 预留 / 100% 硬上限）
        now = as_of if as_of is not None else datetime.now(UTC)
        if now.tzinfo is None:
            now = now.replace(tzinfo=UTC)
        budget_status = self.budget_guard.evaluate(
            estimated_cost_usd,
            is_s1=effective_is_s1,
            as_of=now,
        )
        if not budget_status.allowed:
            raise BudgetExceededError(budget_status)

        candidate_models = [route.default_model, *route.fallback_models]
        attempted_models: list[str] = []
        errors: list[str] = []

        for idx, model_id in enumerate(candidate_models):
            attempted_models.append(model_id)
            provider = self._resolve_provider(model_id)
            try:
                response = provider.generate_structured(
                    static_system_prompt=messages[0].content,
                    semi_static_context=messages[1].content,
                    dynamic_user_input=messages[2].content,
                    response_schema=response_schema,
                    model_id=model_id,
                    max_tokens=max_tokens,
                    timeout_seconds=timeout_seconds,
                )
            except Exception as exc:  # noqa: BLE001
                errors.append(f"{model_id}: {exc}")
                failed_record = LLMCallRecord(
                    run_id=run_id,
                    task_type=task_type,
                    provider=provider.provider_name,
                    model_id=model_id,
                    prompt_version=prompt_version,
                    schema_version=schema_version,
                    input_tokens=0,
                    cached_input_tokens=0,
                    output_tokens=0,
                    cost_usd=0.0,
                    latency_ms=0,
                    status="failed",
                    created_at=now,
                )
                self._emit_record(failed_record)
                continue

            record = LLMCallRecord(
                run_id=run_id,
                task_type=task_type,
                provider=response.provider,
                model_id=response.model_id,
                prompt_version=prompt_version,
                schema_version=schema_version,
                input_tokens=response.input_tokens,
                cached_input_tokens=response.cached_input_tokens,
                output_tokens=response.output_tokens,
                cost_usd=response.cost_usd,
                latency_ms=response.latency_ms,
                status="succeeded",
                created_at=now,
            )
            self._emit_record(record)
            updated_budget = self.budget_guard.record_spend(
                response.cost_usd,
                is_s1=effective_is_s1,
                as_of=now,
            )
            return RoutedLLMResult(
                response=response,
                record=record,
                budget_status=updated_budget,
                messages=messages,
                used_fallback=idx > 0,
                attempted_models=attempted_models,
            )

        raise ModelRoutingError(
            f"All models failed for task_type={task_type}: {'; '.join(errors)}"
        )
