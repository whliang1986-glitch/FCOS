"""Phase D-03：阶段二结构化事件聚类归并与独立证据源计数。

基于抽取出的 `(primary_ticker/entity_id, event_type, effective_date 窗口)` 与摘要/关键数值的
词汇 Jaccard + 余弦相似度，将不同媒体对同一事件的报道归并到同一 `ClusteredEvent`；
严格保证不同日期或不同事件类型绝不误合并，并按原始来源/转载链去重计算独立证据源数。
"""

from __future__ import annotations

import math
import re
from collections import Counter
from collections.abc import Sequence
from datetime import date, datetime
from hashlib import sha1
from typing import Any
from urllib.parse import urlparse

from pydantic import BaseModel, Field, field_validator

_STOPWORDS: frozenset[str] = frozenset(
    {
        "a",
        "an",
        "and",
        "are",
        "as",
        "at",
        "be",
        "by",
        "for",
        "from",
        "has",
        "have",
        "in",
        "is",
        "it",
        "its",
        "of",
        "on",
        "or",
        "that",
        "the",
        "this",
        "to",
        "was",
        "were",
        "will",
        "with",
    }
)

_NUMBER_COMMA_RE = re.compile(r"(?<=\d),(?=\d)")
_ASCII_TOKEN_RE = re.compile(r"[a-z0-9]+(?:\.[a-z0-9]+)?")
_CJK_RUN_RE = re.compile(r"[\u4e00-\u9fff]+")
_DOMAIN_SUFFIX_RE = re.compile(r"\.(?:com|org|net|co\.uk|io|biz|info)$")


class EventItemInput(BaseModel):
    """阶段二事件聚类输入条目（来自 D-02 分类抽取结果）。"""

    item_id: str
    primary_ticker: str | None = None
    entity_id: int | str | None = None
    event_type: str
    effective_date: date
    headline: str = ""
    summary: str
    key_metrics: dict[str, Any] = Field(default_factory=dict)
    source_name: str
    origin_source: str | None = None
    reprint_chain: list[str] = Field(default_factory=list)
    origin_report_id: str | None = None
    source_url: str | None = None

    @field_validator("effective_date", mode="before")
    @classmethod
    def _coerce_effective_date(cls, value: date | datetime | str) -> date:
        if isinstance(value, datetime):
            return value.date()
        if isinstance(value, date):
            return value
        return date.fromisoformat(value)


class ClusteredEvent(BaseModel):
    """阶段二聚类归并后的结构化事件（对应领域模型 `Event`）。"""

    event_key: str
    event_type: str
    primary_ticker: str | None = None
    entity_id: int | str | None = None
    effective_date: date
    headline: str
    summary: str
    key_metrics: dict[str, Any] = Field(default_factory=dict)
    items: list[EventItemInput] = Field(default_factory=list)
    independent_source_count: int = 0
    metadata_json: dict[str, Any] = Field(default_factory=dict)


def _normalize_metric_value(value: Any) -> str:
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value)


def tokenize_text(text: str) -> list[str]:
    """将中英文文本与数值规范化为词汇 Token 序列（支持英文词、数字与中文二元组）。"""
    if not text:
        return []

    cleaned = _NUMBER_COMMA_RE.sub("", text.lower())
    tokens: list[str] = []

    for match in _ASCII_TOKEN_RE.findall(cleaned):
        if match in _STOPWORDS:
            continue
        if "." in match and match.replace(".", "", 1).isdigit():
            try:
                num = float(match)
                match = str(int(num)) if num.is_integer() else match
            except ValueError:
                pass
        tokens.append(match)

    for run in _CJK_RUN_RE.findall(cleaned):
        if len(run) == 1:
            tokens.append(run)
        else:
            for idx in range(len(run) - 1):
                tokens.append(run[idx : idx + 2])

    return tokens


def extract_item_tokens(item: EventItemInput) -> list[str]:
    """提取条目的摘要、标题与关键数值词汇 Token。"""
    parts: list[str] = []
    if item.headline:
        parts.append(item.headline)
    if item.summary:
        parts.append(item.summary)
    for key, value in sorted(item.key_metrics.items()):
        normalized_key = key.replace("_", " ")
        parts.append(f"{normalized_key} {_normalize_metric_value(value)}")
    return tokenize_text(" ".join(parts))


def compute_jaccard_similarity(tokens_a: Sequence[str], tokens_b: Sequence[str]) -> float:
    """计算两个 Token 序列的集合 Jaccard 相似度。"""
    set_a = set(tokens_a)
    set_b = set(tokens_b)
    if not set_a or not set_b:
        return 0.0
    union_size = len(set_a | set_b)
    if union_size == 0:
        return 0.0
    return len(set_a & set_b) / union_size


def compute_cosine_similarity(tokens_a: Sequence[str], tokens_b: Sequence[str]) -> float:
    """计算两个 Token 序列的词频余弦相似度。"""
    if not tokens_a or not tokens_b:
        return 0.0
    counts_a = Counter(tokens_a)
    counts_b = Counter(tokens_b)
    dot = sum(counts_a[token] * counts_b[token] for token in counts_a.keys() & counts_b.keys())
    if dot == 0:
        return 0.0
    norm_a = math.sqrt(sum(freq * freq for freq in counts_a.values()))
    norm_b = math.sqrt(sum(freq * freq for freq in counts_b.values()))
    if norm_a == 0.0 or norm_b == 0.0:
        return 0.0
    return dot / (norm_a * norm_b)


def compute_item_similarity(
    item_a: EventItemInput,
    item_b: EventItemInput,
    *,
    jaccard_weight: float = 0.5,
    cosine_weight: float = 0.5,
) -> float:
    """计算两条事件报道在摘要与关键数值上的加权词汇相似度（Jaccard + 余弦）。"""
    total_weight = jaccard_weight + cosine_weight
    if total_weight <= 0.0:
        raise ValueError("jaccard_weight + cosine_weight must be positive")

    tokens_a = extract_item_tokens(item_a)
    tokens_b = extract_item_tokens(item_b)
    jaccard = compute_jaccard_similarity(tokens_a, tokens_b)
    cosine = compute_cosine_similarity(tokens_a, tokens_b)
    return (jaccard_weight * jaccard + cosine_weight * cosine) / total_weight


def normalize_source_name(source_name: str) -> str:
    """规范化媒体/数据源名称，去除 URL 包装与常见顶级域名后缀。"""
    raw = source_name.strip().lower()
    if not raw:
        return ""
    if "://" in raw:
        parsed = urlparse(raw)
        raw = parsed.netloc or parsed.path
    if raw.startswith("www."):
        raw = raw[4:]
    raw = raw.split("/")[0].strip()
    raw = _DOMAIN_SUFFIX_RE.sub("", raw)
    return re.sub(r"\s+", " ", raw)


def resolve_origin_source(item: EventItemInput) -> str:
    """解析条目的最原始发布源（`origin_source` -> `reprint_chain[0]` -> `source_name`）。"""
    if item.origin_source and item.origin_source.strip():
        return normalize_source_name(item.origin_source)
    for hop in item.reprint_chain:
        if hop.strip():
            return normalize_source_name(hop)
    return normalize_source_name(item.source_name)


def compute_independent_source_count(
    target: ClusteredEvent | Sequence[EventItemInput],
) -> int:
    """按原始来源/转载链去重统计独立证据源数量。

    同一原始报道的多次转载（例如路透社原文被 Yahoo Finance 与 MSN 转载）只计为 1 个独立源。
    """
    items = target.items if isinstance(target, ClusteredEvent) else target
    unique_origins = {
        origin for item in items if (origin := resolve_origin_source(item)) != ""
    }
    return len(unique_origins)


def _entities_match(item: EventItemInput, event: ClusteredEvent) -> bool:
    if item.entity_id is not None and event.entity_id is not None:
        return str(item.entity_id) == str(event.entity_id)
    if item.primary_ticker and event.primary_ticker:
        return item.primary_ticker.strip().upper() == event.primary_ticker.strip().upper()
    return False


def _event_type_matches(item: EventItemInput, event: ClusteredEvent) -> bool:
    return item.event_type.strip().lower() == event.event_type.strip().lower()


def _within_date_window(
    item: EventItemInput,
    event: ClusteredEvent,
    *,
    date_window_days: int,
) -> bool:
    return abs((item.effective_date - event.effective_date).days) <= date_window_days


def _build_event_key(item: EventItemInput, existing_events: Sequence[ClusteredEvent]) -> str:
    entity_part = (
        str(item.entity_id)
        if item.entity_id is not None
        else (item.primary_ticker or "unknown").strip().upper()
    )
    event_type_part = item.event_type.strip().lower()
    date_part = item.effective_date.isoformat()
    raw_key = f"{entity_part}:{event_type_part}:{date_part}:{item.item_id}"
    digest = sha1(raw_key.encode()).hexdigest()[:10]
    candidate = f"{entity_part}:{event_type_part}:{date_part}:{digest}"
    existing_keys = {ev.event_key for ev in existing_events}
    if candidate not in existing_keys:
        return candidate
    suffix = 1
    while f"{candidate}-{suffix}" in existing_keys:
        suffix += 1
    return f"{candidate}-{suffix}"


def _refresh_event_metadata(event: ClusteredEvent) -> None:
    event.independent_source_count = compute_independent_source_count(event)
    origins = sorted(
        {origin for item in event.items if (origin := resolve_origin_source(item)) != ""}
    )
    event.metadata_json = {
        **event.metadata_json,
        "independent_sources": origins,
        "item_ids": [item.item_id for item in event.items],
    }


def cluster_item_to_event(
    item: EventItemInput,
    existing_events: list[ClusteredEvent],
    *,
    date_window_days: int = 0,
    similarity_threshold: float = 0.25,
    jaccard_weight: float = 0.5,
    cosine_weight: float = 0.5,
) -> tuple[ClusteredEvent, bool]:
    """将单条抽取条目聚类归并到已有 `ClusteredEvent`，或创建新事件并加入 `existing_events`。

    硬约束：
    - 仅当实体（`entity_id` 或 `primary_ticker`）匹配、`event_type` 一致且在 `date_window_days`
      窗口内（默认 `0`，即严格同日）时，才允许进入相似度比较；不同日或不同事件类型绝不误合并。
    - 合并后自动更新 `independent_source_count`（按原始来源/转载链去重）。

    返回 `(event, is_new)`：`is_new=True` 表示新建事件，`False` 表示归并到已有事件。
    """
    if date_window_days < 0:
        raise ValueError("date_window_days must be >= 0")

    best_event: ClusteredEvent | None = None
    best_similarity = -1.0

    for event in existing_events:
        if not _entities_match(item, event):
            continue
        if not _event_type_matches(item, event):
            continue
        if not _within_date_window(item, event, date_window_days=date_window_days):
            continue

        if event.items:
            event_sim = max(
                compute_item_similarity(
                    item,
                    existing_item,
                    jaccard_weight=jaccard_weight,
                    cosine_weight=cosine_weight,
                )
                for existing_item in event.items
            )
        else:
            synthetic = EventItemInput(
                item_id=event.event_key,
                primary_ticker=event.primary_ticker,
                entity_id=event.entity_id,
                event_type=event.event_type,
                effective_date=event.effective_date,
                headline=event.headline,
                summary=event.summary,
                key_metrics=event.key_metrics,
                source_name="event",
            )
            event_sim = compute_item_similarity(
                item,
                synthetic,
                jaccard_weight=jaccard_weight,
                cosine_weight=cosine_weight,
            )

        if event_sim >= similarity_threshold and event_sim > best_similarity:
            best_similarity = event_sim
            best_event = event

    if best_event is not None:
        if all(existing.item_id != item.item_id for existing in best_event.items):
            best_event.items.append(item)
            for k, v in item.key_metrics.items():
                best_event.key_metrics.setdefault(k, v)
        _refresh_event_metadata(best_event)
        return best_event, False

    new_event = ClusteredEvent(
        event_key=_build_event_key(item, existing_events),
        event_type=item.event_type.strip().lower(),
        primary_ticker=item.primary_ticker.strip().upper() if item.primary_ticker else None,
        entity_id=item.entity_id,
        effective_date=item.effective_date,
        headline=item.headline or item.summary[:120],
        summary=item.summary,
        key_metrics=dict(item.key_metrics),
        items=[item],
    )
    _refresh_event_metadata(new_event)
    existing_events.append(new_event)
    return new_event, True


def cluster_items(
    items: Sequence[EventItemInput],
    *,
    date_window_days: int = 0,
    similarity_threshold: float = 0.25,
    jaccard_weight: float = 0.5,
    cosine_weight: float = 0.5,
) -> list[ClusteredEvent]:
    """批量将多条抽取条目聚类为 `ClusteredEvent` 列表。"""
    events: list[ClusteredEvent] = []
    for item in items:
        cluster_item_to_event(
            item,
            events,
            date_window_days=date_window_days,
            similarity_threshold=similarity_threshold,
            jaccard_weight=jaccard_weight,
            cosine_weight=cosine_weight,
        )
    return events
