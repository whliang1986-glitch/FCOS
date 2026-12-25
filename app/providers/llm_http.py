"""真实 LLM HTTP Provider 实现（Anthropic Messages API & OpenAI Chat Completions API）。

核心特性：
1. 严格遵循 ``app.providers.base.LLMProvider`` 协议，支持直接注入 ``ModelRouter``；
2. Anthropic 适配器原生实现三段式 Prompt Caching（``cache_control={"type": "ephemeral"}``）；
3. 输出严格经 JSON 解析与 Pydantic ``response_schema.model_validate`` 校验；
4. 异常错误信息经 ``redact_secrets`` 强制脱敏，绝不泄露 API Key / Bearer Token。
"""

from __future__ import annotations

import json
import os
import time
from typing import Any

import httpx
from pydantic import BaseModel

from app.providers.base import LLMResponse
from app.security import redact_secrets
from app.settings import settings

# 参考单价（USD / 1M tokens），用于本地成本账本估算；可通过子类或构造参数覆盖
_DEFAULT_PRICING_PER_M: dict[str, tuple[float, float, float]] = {
    # (input, cached_input, output)
    "claude-haiku": (0.80, 0.08, 4.00),
    "claude-sonnet": (3.00, 0.30, 15.00),
    "claude-opus": (15.00, 1.50, 75.00),
    "gpt-4o-mini": (0.15, 0.075, 0.60),
    "gpt-4o": (2.50, 1.25, 10.00),
}


class LLMProviderHTTPError(RuntimeError):
    """LLM 上游 HTTP 请求失败、超时或响应格式非法时抛出（已脱敏）。"""


def _estimate_cost_usd(
    model_id: str,
    input_tokens: int,
    cached_input_tokens: int,
    output_tokens: int,
) -> float:
    norm = model_id.strip().lower()
    in_price, cache_price, out_price = (3.00, 0.30, 15.00)
    for prefix, rates in _DEFAULT_PRICING_PER_M.items():
        if prefix in norm:
            in_price, cache_price, out_price = rates
            break
    uncached = max(0, input_tokens - cached_input_tokens)
    cost = (
        (uncached * in_price)
        + (cached_input_tokens * cache_price)
        + (output_tokens * out_price)
    ) / 1_000_000.0
    return round(cost, 6)


def _extract_json_object(raw_text: str) -> dict[str, Any]:
    """从模型文本回复中提取并解析 JSON 对象（兼容 ```json 代码块包裹）。"""
    text = raw_text.strip()
    if text.startswith("```"):
        lines = text.splitlines()
        if lines and lines[0].startswith("```"):
            lines = lines[1:]
        if lines and lines[-1].strip() == "```":
            lines = lines[:-1]
        text = "\n".join(lines).strip()

    try:
        parsed: object = json.loads(text)
    except json.JSONDecodeError:
        start = text.find("{")
        end = text.rfind("}")
        if start == -1 or end == -1 or end <= start:
            raise LLMProviderHTTPError("LLM 响应中未找到有效 JSON 对象") from None
        try:
            parsed = json.loads(text[start : end + 1])
        except json.JSONDecodeError as exc:
            raise LLMProviderHTTPError(f"LLM 响应 JSON 解析失败: {exc}") from exc

    if not isinstance(parsed, dict):
        raise LLMProviderHTTPError(f"LLM 响应顶层必须是 JSON 对象，实际为 {type(parsed).__name__}")
    return parsed


class AnthropicLLMProvider:
    """Anthropic Messages API 适配器（支持三段式 Ephemeral Prompt Caching）。"""

    provider_name: str = "anthropic"

    def __init__(
        self,
        *,
        api_key: str | None = None,
        base_url: str = "https://api.anthropic.com",
        anthropic_version: str = "2023-06-01",
        transport: httpx.BaseTransport | None = None,
        model_aliases: dict[str, str] | None = None,
    ) -> None:
        self._api_key = (api_key if api_key is not None else settings.anthropic_api_key).strip()
        self._base_url = base_url.rstrip("/")
        self._anthropic_version = anthropic_version
        self._transport = transport
        aliases: dict[str, str] = {}
        env_raw = os.environ.get("FCOS_ANTHROPIC_MODEL_MAP", "").strip()
        if env_raw:
            parsed = json.loads(env_raw)
            if isinstance(parsed, dict):
                aliases.update({str(k): str(v) for k, v in parsed.items()})
        if model_aliases:
            aliases.update(model_aliases)
        self._model_aliases = aliases

    def _resolve_model_id(self, model_id: str) -> str:
        return self._model_aliases.get(model_id, model_id)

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
        if not self._api_key:
            raise LLMProviderHTTPError("未配置 FCOS_ANTHROPIC_API_KEY，无法调用 Anthropic API")

        schema_json = json.dumps(response_schema.model_json_schema(), ensure_ascii=False)
        system_text = (
            f"{static_system_prompt.strip()}\n\n"
            f"请严格仅输出符合以下 JSON Schema 的单个 JSON 对象，不要包含额外解释：\n{schema_json}"
        )

        user_blocks: list[dict[str, Any]] = []
        if semi_static_context.strip():
            user_blocks.append(
                {
                    "type": "text",
                    "text": semi_static_context,
                    "cache_control": {"type": "ephemeral"},
                }
            )
        user_blocks.append({"type": "text", "text": dynamic_user_input})

        resolved_model_id = self._resolve_model_id(model_id)
        payload: dict[str, Any] = {
            "model": resolved_model_id,
            "max_tokens": max_tokens,
            "temperature": 0.0,
            "system": [
                {
                    "type": "text",
                    "text": system_text,
                    "cache_control": {"type": "ephemeral"},
                }
            ],
            "messages": [{"role": "user", "content": user_blocks}],
        }

        headers = {
            "x-api-key": self._api_key,
            "anthropic-version": self._anthropic_version,
            "content-type": "application/json",
        }

        t0 = time.perf_counter()
        try:
            with httpx.Client(
                base_url=self._base_url,
                timeout=timeout_seconds,
                transport=self._transport,
            ) as client:
                resp = client.post("/v1/messages", headers=headers, json=payload)
        except httpx.HTTPError as exc:
            raise LLMProviderHTTPError(
                redact_secrets(f"Anthropic 请求异常: {exc}")
            ) from exc
        latency_ms = max(1, int((time.perf_counter() - t0) * 1000))

        if resp.status_code >= 400:
            raise LLMProviderHTTPError(
                redact_secrets(f"Anthropic HTTP {resp.status_code}: {resp.text[:300]}")
            )

        body = resp.json()
        content_blocks = body.get("content", [])
        text_parts = [
            str(b.get("text", ""))
            for b in content_blocks
            if isinstance(b, dict) and b.get("type") == "text"
        ]
        raw_text = "\n".join(text_parts).strip()
        raw_obj = _extract_json_object(raw_text)
        validated = response_schema.model_validate(raw_obj)

        usage = body.get("usage", {}) if isinstance(body.get("usage"), dict) else {}
        input_tokens = int(usage.get("input_tokens", 0) or 0)
        cached_tokens = int(usage.get("cache_read_input_tokens", 0) or 0)
        output_tokens = int(usage.get("output_tokens", 0) or 0)
        total_input = input_tokens + cached_tokens

        return LLMResponse(
            parsed_output=validated.model_dump(mode="json"),
            provider=self.provider_name,
            model_id=str(body.get("model") or model_id),
            input_tokens=total_input,
            cached_input_tokens=cached_tokens,
            output_tokens=output_tokens,
            cost_usd=_estimate_cost_usd(model_id, total_input, cached_tokens, output_tokens),
            latency_ms=latency_ms,
            finish_reason=str(body.get("stop_reason") or "stop"),
        )


class OpenAILLMProvider:
    """OpenAI Chat Completions API 适配器（兼容任何 OpenAI 协议网关 / 本地 Ollama）。"""

    provider_name: str = "openai"

    def __init__(
        self,
        *,
        api_key: str | None = None,
        base_url: str = "https://api.openai.com",
        transport: httpx.BaseTransport | None = None,
    ) -> None:
        self._api_key = (api_key if api_key is not None else settings.openai_api_key).strip()
        self._base_url = base_url.rstrip("/")
        self._transport = transport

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
        if not self._api_key:
            raise LLMProviderHTTPError("未配置 FCOS_OPENAI_API_KEY，无法调用 OpenAI API")

        schema_json = json.dumps(response_schema.model_json_schema(), ensure_ascii=False)
        system_content = (
            f"{static_system_prompt.strip()}\n\n"
            f"请严格仅输出符合以下 JSON Schema 的单个 JSON 对象：\n{schema_json}"
        )

        messages: list[dict[str, str]] = [{"role": "system", "content": system_content}]
        if semi_static_context.strip():
            messages.append({"role": "user", "content": semi_static_context})
        messages.append({"role": "user", "content": dynamic_user_input})

        payload: dict[str, Any] = {
            "model": model_id,
            "temperature": 0.0,
            "max_tokens": max_tokens,
            "response_format": {"type": "json_object"},
            "messages": messages,
        }
        headers = {
            "Authorization": f"Bearer {self._api_key}",
            "Content-Type": "application/json",
        }

        t0 = time.perf_counter()
        try:
            with httpx.Client(
                base_url=self._base_url,
                timeout=timeout_seconds,
                transport=self._transport,
            ) as client:
                resp = client.post("/v1/chat/completions", headers=headers, json=payload)
        except httpx.HTTPError as exc:
            raise LLMProviderHTTPError(
                redact_secrets(f"OpenAI 请求异常: {exc}")
            ) from exc
        latency_ms = max(1, int((time.perf_counter() - t0) * 1000))

        if resp.status_code >= 400:
            raise LLMProviderHTTPError(
                redact_secrets(f"OpenAI HTTP {resp.status_code}: {resp.text[:300]}")
            )

        body = resp.json()
        choices = body.get("choices", [])
        if not choices or not isinstance(choices[0], dict):
            raise LLMProviderHTTPError("OpenAI 响应缺少 choices 字段")
        msg = choices[0].get("message", {})
        raw_text = str(msg.get("content", "")) if isinstance(msg, dict) else ""
        raw_obj = _extract_json_object(raw_text)
        validated = response_schema.model_validate(raw_obj)

        usage = body.get("usage", {}) if isinstance(body.get("usage"), dict) else {}
        prompt_tokens = int(usage.get("prompt_tokens", 0) or 0)
        prompt_details = usage.get("prompt_tokens_details", {})
        cached_tokens = (
            int(prompt_details.get("cached_tokens", 0) or 0)
            if isinstance(prompt_details, dict)
            else 0
        )
        completion_tokens = int(usage.get("completion_tokens", 0) or 0)

        return LLMResponse(
            parsed_output=validated.model_dump(mode="json"),
            provider=self.provider_name,
            model_id=str(body.get("model") or model_id),
            input_tokens=prompt_tokens,
            cached_input_tokens=cached_tokens,
            output_tokens=completion_tokens,
            cost_usd=_estimate_cost_usd(model_id, prompt_tokens, cached_tokens, completion_tokens),
            latency_ms=latency_ms,
            finish_reason=str(choices[0].get("finish_reason") or "stop"),
        )
