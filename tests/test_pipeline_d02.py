"""Phase D-02 单元测试：Haiku 分类抽取、段落锚点引用校验与 Sonnet 降级/needs_review 流程。"""

from __future__ import annotations

from typing import Any

from pydantic import BaseModel

from app.llm import BudgetConfig, BudgetGuard, ModelRouter
from app.providers.base import LLMResponse
from domain.models.governance import LLMCallRecord
from pipeline.classify_extract import (
    ClassificationOutput,
    classify_and_extract_item,
    compute_token_containment,
    load_classify_prompt,
    verify_anchor_quote,
)


class MockLLMProvider:
    """按模型返回预设结构化输出的 Mock LLMProvider。"""

    def __init__(
        self,
        outputs_by_model: dict[str, dict[str, Any]],
        *,
        provider_name: str = "mock-anthropic",
        fail_models: set[str] | None = None,
    ) -> None:
        self.provider_name = provider_name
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
            raise RuntimeError(f"Simulated provider error for {model_id}")

        payload = self._outputs_by_model[model_id]
        return LLMResponse(
            parsed_output=payload,
            provider=self.provider_name,
            model_id=model_id,
            input_tokens=1500,
            cached_input_tokens=1000,
            output_tokens=220,
            cost_usd=0.02 if "haiku" in model_id else 0.10,
            latency_ms=85,
            finish_reason="stop",
        )


def _sample_anchors() -> dict[str, str]:
    return {
        "P001": (
            "NVIDIA Corporation (NVDA) reported Q3 FY2025 revenue of $35.1 billion, "
            "up 94% year-over-year, driven by Blackwell architecture demand."
        ),
        "P002": (
            "管理层预计第四季度毛利率维持在 73.0% 左右，"
            "并计划在 2025 年继续扩大 CoWoS 先进封装产能。"
        ),
    }


def _sample_snapshot() -> str:
    anchors = _sample_anchors()
    return f"[P001] {anchors['P001']}\n\n[P002] {anchors['P002']}"


def test_load_classify_prompt_contains_taxonomy_and_rules() -> None:
    prompt = load_classify_prompt()
    for category in ("公司公告", "产业链", "监管与政策", "宏观", "地缘与突发", "市场信号"):
        assert category in prompt
    for level in ("S1", "S2", "S3", "S4"):
        assert level in prompt
    assert "[P001]" in prompt


def test_verify_anchor_quote_exact_fuzzy_and_missing() -> None:
    anchors = _sample_anchors()

    # 精确匹配与 [P001] 格式兼容
    assert verify_anchor_quote(
        anchors,
        "[P001]",
        "Q3 FY2025 revenue of $35.1 billion, up 94% year-over-year",
    )

    # 空白、换行与标点（含全角标点）轻微差异仍应通过
    assert verify_anchor_quote(
        anchors,
        "P001",
        "reported   Q3 FY2025\nrevenue of $35.1 billion — up 94% year over year!",
    )
    assert verify_anchor_quote(
        anchors,
        "P002",
        "管理层预计第四季度毛利率维持在73.0%左右，并计划在2025年继续扩大CoWoS先进封装产能",
    )

    # 锚点不存在直接返回 False
    assert not verify_anchor_quote(anchors, "P999", "revenue of $35.1 billion")

    # 幻觉引文（大量原文未出现的数字/词汇）应返回 False
    hallucinated = "NVIDIA announced a $500 billion share buyback and acquired Intel"
    assert compute_token_containment(anchors["P001"], hallucinated) < 0.90
    assert not verify_anchor_quote(anchors, "P001", hallucinated)


def test_classify_and_extract_normal_haiku_success() -> None:
    haiku_payload: dict[str, Any] = {
        "primary_category": "公司公告",
        "secondary_category": "财报与业绩指引",
        "event_type": "earnings_release",
        "subject_tickers": ["NVDA"],
        "fact_or_rumor": "fact",
        "impact_level": "S1",
        "evidence_level": "A",
        "summary": "NVDA Q3 营收同比增长 94% 至 351 亿美元，Blackwell 需求强劲。",
        "key_numbers": ["Q3 revenue: $35.1B (+94% YoY)", "Q4 gross margin guidance: ~73.0%"],
        "claims": [
            {
                "claim_text": "NVDA Q3 FY2025 revenue reached $35.1B, up 94% YoY.",
                "quote_anchor_id": "P001",
                "quote_text": "reported Q3 FY2025 revenue of $35.1 billion, up 94% year-over-year",
            },
            {
                "claim_text": "Management guides Q4 gross margin around 73.0%.",
                "quote_anchor_id": "P002",
                "quote_text": "管理层预计第四季度毛利率维持在 73.0% 左右",
            },
        ],
    }
    provider = MockLLMProvider({"claude-haiku-5-5": haiku_payload})
    sink: list[LLMCallRecord] = []
    router = ModelRouter(
        default_provider=provider,
        budget_guard=BudgetGuard(BudgetConfig(daily_limit_usd=10.0, monthly_limit_usd=100.0)),
        record_sink=sink.append,
    )

    result = classify_and_extract_item(
        router=router,
        run_id="run-d02-01",
        markdown_snapshot=_sample_snapshot(),
        snapshot_anchors=_sample_anchors(),
        semi_static_context="UNIVERSE: NVDA (T1, semiconductors)",
    )

    assert result.status == "verified"
    assert result.needs_review is False
    assert result.used_fallback is False
    assert result.attempted_models == ["claude-haiku-5-5"]
    assert len(result.verified_claims) == 2
    assert result.unverified_claims == []
    assert isinstance(result.classification, ClassificationOutput)
    assert result.classification.primary_category == "公司公告"
    assert len(provider.calls) == 1
    assert provider.calls[0]["semi_static_context"] == "UNIVERSE: NVDA (T1, semiconductors)"
    assert len(sink) == 1
    assert sink[0].model_id == "claude-haiku-5-5"


def test_classify_and_extract_hallucination_escalates_to_sonnet_and_succeeds() -> None:
    haiku_hallucinated: dict[str, Any] = {
        "primary_category": "公司公告",
        "secondary_category": "财报与业绩指引",
        "event_type": "earnings_release",
        "subject_tickers": ["NVDA"],
        "fact_or_rumor": "fact",
        "impact_level": "S1",
        "evidence_level": "A",
        "summary": "NVDA Q3 营收超预期。",
        "key_numbers": ["$35.1B"],
        "claims": [
            {
                "claim_text": "NVDA announced a $500B buyback.",
                "quote_anchor_id": "P001",
                "quote_text": "NVIDIA announced a $500 billion share buyback program today",
            }
        ],
    }
    sonnet_fixed: dict[str, Any] = {
        "primary_category": "公司公告",
        "secondary_category": "财报与业绩指引",
        "event_type": "earnings_release",
        "subject_tickers": ["NVDA"],
        "fact_or_rumor": "fact",
        "impact_level": "S1",
        "evidence_level": "A",
        "summary": "NVDA Q3 营收同比增长 94% 至 351 亿美元。",
        "key_numbers": ["$35.1B (+94% YoY)"],
        "claims": [
            {
                "claim_text": "NVDA Q3 FY2025 revenue was $35.1 billion.",
                "quote_anchor_id": "P001",
                "quote_text": "Q3 FY2025 revenue of $35.1 billion, up 94% year-over-year",
            }
        ],
    }
    provider = MockLLMProvider(
        {
            "claude-haiku-5-5": haiku_hallucinated,
            "claude-sonnet-5-5": sonnet_fixed,
        }
    )
    router = ModelRouter(default_provider=provider)

    result = classify_and_extract_item(
        router=router,
        run_id="run-d02-02",
        markdown_snapshot=_sample_snapshot(),
        snapshot_anchors=_sample_anchors(),
    )

    assert result.status == "verified"
    assert result.needs_review is False
    assert result.used_fallback is True
    assert result.attempted_models == ["claude-haiku-5-5", "claude-sonnet-5-5"]
    assert len(result.verified_claims) == 1
    assert result.unverified_claims == []
    assert len(router.call_records) == 2
    assert [r.model_id for r in router.call_records] == [
        "claude-haiku-5-5",
        "claude-sonnet-5-5",
    ]


def test_classify_and_extract_marks_needs_review_when_sonnet_also_fails_anchor() -> None:
    bad_payload: dict[str, Any] = {
        "primary_category": "产业链",
        "secondary_category": "晶圆代工与先进封装",
        "event_type": "capacity_expansion",
        "subject_tickers": ["NVDA", "TSM"],
        "fact_or_rumor": "rumor",
        "impact_level": "S2",
        "evidence_level": "C",
        "summary": "传闻 CoWoS 产能将翻倍。",
        "key_numbers": [],
        "claims": [
            {
                "claim_text": (
                    "CoWoS capacity will triple next quarter according to unnamed sources."
                ),
                "quote_anchor_id": "P002",
                "quote_text": "TSMC will triple CoWoS packaging capacity next quarter immediately",
            }
        ],
    }
    provider = MockLLMProvider(
        {
            "claude-haiku-5-5": bad_payload,
            "claude-sonnet-5-5": bad_payload,
        }
    )
    router = ModelRouter(default_provider=provider)

    result = classify_and_extract_item(
        router=router,
        run_id="run-d02-03",
        markdown_snapshot=_sample_snapshot(),
        snapshot_anchors=_sample_anchors(),
    )

    assert result.status == "needs_review"
    assert result.needs_review is True
    assert result.used_fallback is True
    assert result.attempted_models == ["claude-haiku-5-5", "claude-sonnet-5-5"]
    assert result.review_reason == "anchor_verification_failed_after_fallback"
    # 严禁静默丢弃：原始抽取结果与未校验 claims 必须完整保留
    assert len(result.classification.claims) == 1
    assert len(result.unverified_claims) == 1
    assert result.verified_claims == []
