"""Phase D-02: Haiku 分类抽取与段落锚点引用校验（含 Sonnet 降级重试与 needs_review 标记）。"""

from __future__ import annotations

import re
import unicodedata
from collections import Counter
from datetime import datetime
from functools import lru_cache
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, Field

from app.llm.router import ModelRouter, ModelRouteSpec, ModelRoutingError, RoutedLLMResult
from domain.models.governance import LLMCallRecord

PrimaryCategory = Literal[
    "公司公告",
    "产业链",
    "监管与政策",
    "宏观",
    "地缘与突发",
    "市场信号",
]
ImpactLevel = Literal["S1", "S2", "S3", "S4"]
EvidenceLevel = Literal["A", "B", "C", "D"]
FactOrRumor = Literal["fact", "rumor", "mixed"]

DEFAULT_PROMPT_PATH = Path(__file__).resolve().parent.parent / "prompts" / "classify_v1.md"
_TOKEN_PATTERN = re.compile(r"[a-z0-9]+|[\u4e00-\u9fff]")


class ExtractedClaim(BaseModel):
    """单条抽取主张及其段落锚点引用。"""

    claim_text: str = Field(..., min_length=1)
    quote_anchor_id: str = Field(..., min_length=1)
    quote_text: str = Field(..., min_length=1)
    claim_type: str = "fact"
    confidence: float = Field(default=0.8, ge=0.0, le=1.0)


class ClassificationOutput(BaseModel):
    """D-02 结构化分类与事实抽取输出（Pydantic v2）。"""

    primary_category: PrimaryCategory
    secondary_category: str = Field(..., min_length=1)
    event_type: str = Field(..., min_length=1)
    subject_tickers: list[str] = Field(default_factory=list)
    fact_or_rumor: FactOrRumor = "fact"
    impact_level: ImpactLevel
    evidence_level: EvidenceLevel
    summary: str = Field(..., min_length=1)
    key_numbers: list[str] = Field(default_factory=list)
    claims: list[ExtractedClaim] = Field(default_factory=list)


class ClassifyExtractResult(BaseModel):
    """分类抽取与锚点校验的完整执行结果（严禁静默丢弃）。"""

    model_config = {"arbitrary_types_allowed": True}

    classification: ClassificationOutput
    status: Literal["verified", "needs_review"]
    needs_review: bool
    verified_claims: list[ExtractedClaim] = Field(default_factory=list)
    unverified_claims: list[ExtractedClaim] = Field(default_factory=list)
    attempted_models: list[str] = Field(default_factory=list)
    used_fallback: bool = False
    review_reason: str | None = None
    call_records: list[LLMCallRecord] = Field(default_factory=list)


@lru_cache(maxsize=4)
def load_classify_prompt(prompt_path: Path | None = None) -> str:
    """读取静态分类提示词文件（Block 1）。"""
    target = prompt_path or DEFAULT_PROMPT_PATH
    return target.read_text(encoding="utf-8")


def _normalize_anchor_id(anchor_id: str) -> str:
    return anchor_id.strip().strip("[]").strip()


def _resolve_anchor_text(snapshot_anchors: dict[str, str], anchor_id: str) -> str | None:
    if anchor_id in snapshot_anchors:
        return snapshot_anchors[anchor_id]
    normalized = _normalize_anchor_id(anchor_id)
    if normalized in snapshot_anchors:
        return snapshot_anchors[normalized]
    bracketed = f"[{normalized}]"
    if bracketed in snapshot_anchors:
        return snapshot_anchors[bracketed]
    return None


def _tokenize_normalized(text: str) -> list[str]:
    """对中英文混合文本做 NFKC 归一化、去标点/空白并切分为 Token 序列。"""
    normalized = unicodedata.normalize("NFKC", text).lower()
    return _TOKEN_PATTERN.findall(normalized)


def compute_token_containment(anchor_text: str, quote_text: str) -> float:
    """计算 quote_text 相对于 anchor_text 的归一化 Token Containment（多重集覆盖率）。"""
    quote_tokens = _tokenize_normalized(quote_text)
    if not quote_tokens:
        return 0.0
    anchor_tokens = _tokenize_normalized(anchor_text)
    if not anchor_tokens:
        return 0.0

    quote_counts = Counter(quote_tokens)
    anchor_counts = Counter(anchor_tokens)
    overlap = sum((quote_counts & anchor_counts).values())
    return overlap / len(quote_tokens)


def verify_anchor_quote(
    snapshot_anchors: dict[str, str],
    anchor_id: str,
    quote_text: str,
    min_containment: float = 0.90,
) -> bool:
    """校验段落锚点存在性，并验证归一化后的 Token Containment >= min_containment。"""
    if not quote_text.strip():
        return False
    anchor_text = _resolve_anchor_text(snapshot_anchors, anchor_id)
    if anchor_text is None:
        return False
    return compute_token_containment(anchor_text, quote_text) >= min_containment


def _partition_claims(
    claims: list[ExtractedClaim],
    snapshot_anchors: dict[str, str],
    min_containment: float,
) -> tuple[list[ExtractedClaim], list[ExtractedClaim]]:
    verified: list[ExtractedClaim] = []
    unverified: list[ExtractedClaim] = []
    for claim in claims:
        if verify_anchor_quote(
            snapshot_anchors,
            claim.quote_anchor_id,
            claim.quote_text,
            min_containment=min_containment,
        ):
            verified.append(claim)
        else:
            unverified.append(claim)
    return verified, unverified


def _invoke_fallback_models(
    *,
    router: ModelRouter,
    fallback_models: list[str],
    is_s1: bool,
    run_id: str,
    task_type: str,
    static_system_prompt: str,
    semi_static_context: str,
    dynamic_user_input: str,
    prompt_version: str,
    schema_version: str,
    estimated_cost_usd: float,
    max_tokens: int,
    timeout_seconds: float,
    as_of: datetime | None,
) -> RoutedLLMResult:
    fallback_router = ModelRouter(
        default_provider=router._default_provider,
        model_providers=router._model_providers,
        routing_table={
            task_type: ModelRouteSpec(
                default_model=fallback_models[0],
                fallback_models=fallback_models[1:],
                is_s1=is_s1,
            )
        },
        budget_guard=router.budget_guard,
        record_sink=router._emit_record,
    )
    return fallback_router.generate(
        run_id=run_id,
        task_type=task_type,
        static_system_prompt=static_system_prompt,
        semi_static_context=semi_static_context,
        dynamic_user_input=dynamic_user_input,
        response_schema=ClassificationOutput,
        estimated_cost_usd=estimated_cost_usd,
        prompt_version=prompt_version,
        schema_version=schema_version,
        max_tokens=max_tokens,
        timeout_seconds=timeout_seconds,
        as_of=as_of,
    )


def classify_and_extract_item(
    *,
    router: ModelRouter,
    run_id: str,
    markdown_snapshot: str,
    snapshot_anchors: dict[str, str],
    semi_static_context: str = "",
    static_system_prompt: str | None = None,
    min_containment: float = 0.90,
    task_type: str = "classify_extract",
    prompt_version: str = "v1",
    schema_version: str = "v1",
    estimated_cost_usd: float = 0.0,
    max_tokens: int = 2048,
    timeout_seconds: float = 60.0,
    as_of: datetime | None = None,
) -> ClassifyExtractResult:
    """执行三段式 Cache 分类抽取，校验段落锚点引用，失败时自动降级 Sonnet 或标记 needs_review。"""
    system_prompt = (
        static_system_prompt if static_system_prompt is not None else load_classify_prompt()
    )

    primary_result = router.generate(
        run_id=run_id,
        task_type=task_type,
        static_system_prompt=system_prompt,
        semi_static_context=semi_static_context,
        dynamic_user_input=markdown_snapshot,
        response_schema=ClassificationOutput,
        estimated_cost_usd=estimated_cost_usd,
        prompt_version=prompt_version,
        schema_version=schema_version,
        max_tokens=max_tokens,
        timeout_seconds=timeout_seconds,
        as_of=as_of,
    )
    primary_output = ClassificationOutput.model_validate(primary_result.response.parsed_output)
    verified, unverified = _partition_claims(
        primary_output.claims, snapshot_anchors, min_containment
    )
    call_records: list[LLMCallRecord] = [primary_result.record]
    attempted_models = list(primary_result.attempted_models)

    if not unverified:
        return ClassifyExtractResult(
            classification=primary_output,
            status="verified",
            needs_review=False,
            verified_claims=verified,
            unverified_claims=[],
            attempted_models=attempted_models,
            used_fallback=primary_result.used_fallback,
            call_records=call_records,
        )

    route = router.get_route(task_type)
    if not primary_result.used_fallback and route.fallback_models:
        try:
            fallback_result = _invoke_fallback_models(
                router=router,
                fallback_models=route.fallback_models,
                is_s1=route.is_s1,
                run_id=run_id,
                task_type=task_type,
                static_system_prompt=system_prompt,
                semi_static_context=semi_static_context,
                dynamic_user_input=markdown_snapshot,
                prompt_version=prompt_version,
                schema_version=schema_version,
                estimated_cost_usd=estimated_cost_usd,
                max_tokens=max_tokens,
                timeout_seconds=timeout_seconds,
                as_of=as_of,
            )
        except ModelRoutingError as exc:
            return ClassifyExtractResult(
                classification=primary_output,
                status="needs_review",
                needs_review=True,
                verified_claims=verified,
                unverified_claims=unverified,
                attempted_models=attempted_models,
                used_fallback=True,
                review_reason=f"anchor_verification_failed_and_fallback_errored: {exc}",
                call_records=call_records,
            )

        call_records.append(fallback_result.record)
        attempted_models.extend(fallback_result.attempted_models)
        fallback_output = ClassificationOutput.model_validate(
            fallback_result.response.parsed_output
        )
        fb_verified, fb_unverified = _partition_claims(
            fallback_output.claims, snapshot_anchors, min_containment
        )
        if not fb_unverified:
            return ClassifyExtractResult(
                classification=fallback_output,
                status="verified",
                needs_review=False,
                verified_claims=fb_verified,
                unverified_claims=[],
                attempted_models=attempted_models,
                used_fallback=True,
                call_records=call_records,
            )

        return ClassifyExtractResult(
            classification=fallback_output,
            status="needs_review",
            needs_review=True,
            verified_claims=fb_verified,
            unverified_claims=fb_unverified,
            attempted_models=attempted_models,
            used_fallback=True,
            review_reason="anchor_verification_failed_after_fallback",
            call_records=call_records,
        )

    return ClassifyExtractResult(
        classification=primary_output,
        status="needs_review",
        needs_review=True,
        verified_claims=verified,
        unverified_claims=unverified,
        attempted_models=attempted_models,
        used_fallback=primary_result.used_fallback,
        review_reason="anchor_verification_failed",
        call_records=call_records,
    )
