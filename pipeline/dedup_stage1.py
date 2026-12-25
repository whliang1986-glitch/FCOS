"""Phase D-01 阶段一粗去重（URL 精确匹配、规范正文 Hash 精确匹配、常见通讯社转载识别）。

职责：
1. 规范 URL 精确匹配（忽略 `utm_*` 等追踪参数、大小写与末尾斜杠差异）。
2. 规范正文 Hash 精确匹配（基于清洗后的段落正文 SHA-256）。
3. 常见通讯社转载特征识别（Reuters/AP/Bloomberg/PRNewswire/BusinessWire/财联社等电头与署名）。
4. 命中重复时归并写入 `ItemSource`（`is_primary=False`），保留原始 `external_url` 与 `raw_item_id`。
"""

from __future__ import annotations

import re
from dataclasses import dataclass

from sqlalchemy import select
from sqlalchemy.orm import Session

from domain.models.ingestion import ItemSource, RawItem
from domain.models.intelligence import NormalizedItem
from pipeline.normalize import (
    clean_html_to_paragraphs,
    compute_canonical_hash,
    extract_raw_body,
    normalize_raw_item,
    normalize_url,
)

_ANCHOR_PREFIX_RE = re.compile(r"^\[P\d{3,}\]\s*", re.MULTILINE)

_WIRE_DATELINE_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    (
        "reuters",
        re.compile(
            r"^(?:[A-Z][A-Za-z0-9\s.,'-]{0,50}\s*)?\(\s*Reuters\s*\)\s*[-—–:]+\s*",
            re.IGNORECASE,
        ),
    ),
    (
        "ap",
        re.compile(
            r"^(?:[A-Z][A-Za-z0-9\s.,'-]{0,50}\s*)?\(\s*(?:AP|Associated Press)\s*\)\s*[-—–:]+\s*",
            re.IGNORECASE,
        ),
    ),
    (
        "bloomberg",
        re.compile(
            r"^(?:[A-Z][A-Za-z0-9\s.,'-]{0,50}\s*)?\(\s*Bloomberg\s*\)\s*[-—–:]+\s*",
            re.IGNORECASE,
        ),
    ),
    (
        "afp",
        re.compile(
            r"^(?:[A-Z][A-Za-z0-9\s.,'-]{0,50}\s*)?\(\s*AFP\s*\)\s*[-—–:]+\s*",
            re.IGNORECASE,
        ),
    ),
    (
        "dow_jones",
        re.compile(
            r"^(?:[A-Z][A-Za-z0-9\s.,'-]{0,50}\s*)?\(\s*Dow Jones\s*\)\s*[-—–:]+\s*",
            re.IGNORECASE,
        ),
    ),
    (
        "pr_newswire",
        re.compile(
            r"^(?:[A-Z][A-Za-z0-9\s.,'-]{0,60}\s*)?"
            r"(?:/PRNewswire/|[-—]{2}\(\s*PR NEWSWIRE\s*\)[-—]{2})\s*[-—–:]*\s*",
            re.IGNORECASE,
        ),
    ),
    (
        "business_wire",
        re.compile(
            r"^(?:[A-Z][A-Za-z0-9\s.,'-]{0,60}\s*)?"
            r"(?:/Business Wire/|[-—]{2}\(\s*BUSINESS WIRE\s*\)[-—]{2})\s*[-—–:]*\s*",
            re.IGNORECASE,
        ),
    ),
    (
        "globenewswire",
        re.compile(
            r"^(?:[A-Z][A-Za-z0-9\s.,'-]{0,60}\s*)?(?:\(\s*GlobeNewswire\s*\)|/GlobeNewswire/|[-—]{2}\(\s*GLOBENEWSWIRE\s*\)[-—]{2})\s*[-—–:]*\s*",
            re.IGNORECASE,
        ),
    ),
    (
        "cailianshe",
        re.compile(
            r"^[【\[（(]?(?:财联社|CLS)[^】\]）)]{0,24}[】\]）)]\s*[:：]?\s*",
        ),
    ),
    (
        "xinhua",
        re.compile(
            r"^[【\[（(]?(?:新华社|新华网)[^】\]）)]{0,24}[】\]）)]\s*[:：]?\s*",
        ),
    ),
)

_WIRE_ATTRIBUTION_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    (
        "reuters",
        re.compile(
            r"(?:\b(?:via|from|reprinted from|source\s*:)\s+(?:Thomson\s+)?Reuters\b|据路透社报道)",
            re.IGNORECASE,
        ),
    ),
    (
        "ap",
        re.compile(
            r"\b(?:via|from|reprinted from|source\s*:)\s+(?:Associated Press|AP)\b",
            re.IGNORECASE,
        ),
    ),
    (
        "bloomberg",
        re.compile(
            r"(?:\b(?:via|from|reprinted from|source\s*:)\s+Bloomberg\b|据彭博社报道)",
            re.IGNORECASE,
        ),
    ),
    (
        "pr_newswire",
        re.compile(
            r"\b(?:via|from|source\s*:)\s+PR\s*Newswire\b",
            re.IGNORECASE,
        ),
    ),
    (
        "business_wire",
        re.compile(
            r"\b(?:via|from|source\s*:)\s+Business\s*Wire\b",
            re.IGNORECASE,
        ),
    ),
    (
        "globenewswire",
        re.compile(
            r"\b(?:via|from|source\s*:)\s+GlobeNewswire\b",
            re.IGNORECASE,
        ),
    ),
    (
        "cailianshe",
        re.compile(r"(?:转自财联社|来源[：:]\s*财联社|据财联社报道)"),
    ),
)

_WIRE_FOOTER_RE = re.compile(
    r"(?:\s*(?:Reporting by\s+[^.\n]+(?:;\s*Editing by\s+[^.\n]+)?\.?|"
    r"(?:Copyright|©)\s*\d{4}\s*(?:Thomson\s+)?"
    r"(?:Reuters|Bloomberg|Associated Press|AP|Dow Jones|AFP)[^\n]*|"
    r"(?:Reprinted from|Source\s*:|Via)\s+(?:Thomson\s+)?"
    r"(?:Reuters|Associated Press|AP|Bloomberg|PR\s*Newswire|Business\s*Wire|"
    r"GlobeNewswire|Dow Jones|AFP)[^\n]*|"
    r"转自(?:财联社|路透社|彭博社|新华社)[^\n]*|"
    r"来源[：:]\s*(?:财联社|路透社|彭博社|新华社)[^\n]*))+\s*$",
    re.IGNORECASE,
)

_WIRE_TITLE_PREFIX_RE = re.compile(
    r"^(?:(?:Reuters|AP|Bloomberg|AFP|PR Newswire|Business Wire|GlobeNewswire)\s*[-:|]\s*|"
    r"\[(?:Reuters|AP|Bloomberg|财联社|新华社)\]\s*)",
    re.IGNORECASE,
)


@dataclass(frozen=True, slots=True)
class WireReprintInfo:
    """通讯社转载特征识别结果与剥离电头/署名后的正文摘要。"""

    is_wire_reprint: bool
    wire_source: str | None
    stripped_text: str
    stripped_hash: str


@dataclass(frozen=True, slots=True)
class Stage1DedupResult:
    """阶段一粗去重执行结果。"""

    is_duplicate: bool
    match_type: str | None
    canonical_normalized_item_id: int
    item_source: ItemSource
    wire_source: str | None = None


def detect_wire_reprint(text: str, *, title: str | None = None) -> WireReprintInfo:
    """识别常见通讯社转载特征，并生成剥离电头/署名/版权尾注后的规范正文与哈希。"""
    working = text.strip()
    wire_source: str | None = None

    for source_name, pattern in _WIRE_DATELINE_PATTERNS:
        matched = pattern.match(working)
        if matched:
            wire_source = source_name
            working = working[matched.end() :].lstrip()
            break

    if wire_source is None:
        combined = f"{title or ''}\n{working}"
        for source_name, pattern in _WIRE_ATTRIBUTION_PATTERNS:
            if pattern.search(combined):
                wire_source = source_name
                break

    if wire_source is None and title and _WIRE_TITLE_PREFIX_RE.match(title.strip()):
        wire_source = "wire"

    stripped = _WIRE_FOOTER_RE.sub("", working).strip()
    if not stripped:
        stripped = working

    return WireReprintInfo(
        is_wire_reprint=wire_source is not None,
        wire_source=wire_source,
        stripped_text=stripped,
        stripped_hash=compute_canonical_hash(stripped),
    )


def _strip_snapshot_anchors(markdown_snapshot: str) -> str:
    """将 `[P001] ` 段落锚点还原为纯段落文本，用于跨条目正文比对。"""
    return _ANCHOR_PREFIX_RE.sub("", markdown_snapshot).strip()


def _upsert_item_source(
    session: Session,
    *,
    raw_item_id: int,
    source_id: int,
    normalized_item_id: int,
    external_url: str | None,
    is_primary: bool,
) -> ItemSource:
    """幂等写入或更新 `ItemSource`，确保原始 `external_url` 不丢失。"""
    existing = session.scalar(
        select(ItemSource).where(
            ItemSource.raw_item_id == raw_item_id,
            ItemSource.source_id == source_id,
        )
    )
    if existing is not None:
        existing.normalized_item_id = normalized_item_id
        if external_url is not None and existing.external_url is None:
            existing.external_url = external_url
        existing.is_primary = is_primary
        session.flush()
        return existing

    item_source = ItemSource(
        raw_item_id=raw_item_id,
        source_id=source_id,
        normalized_item_id=normalized_item_id,
        external_url=external_url,
        is_primary=is_primary,
    )
    session.add(item_source)
    session.flush()
    return item_source


def _find_canonical_by_url(
    session: Session,
    *,
    raw_item_id: int,
    canonical_url: str,
) -> int | None:
    """按标准化 URL 精确匹配已归档的规范条目 ID。"""
    candidates = session.scalars(
        select(ItemSource)
        .where(
            ItemSource.normalized_item_id.is_not(None),
            ItemSource.external_url.is_not(None),
            ItemSource.raw_item_id != raw_item_id,
        )
        .order_by(ItemSource.id.asc())
    ).all()
    for candidate in candidates:
        if (
            candidate.normalized_item_id is not None
            and normalize_url(candidate.external_url) == canonical_url
        ):
            return candidate.normalized_item_id
    return None


def _find_canonical_by_wire_reprint(
    session: Session,
    *,
    raw_item_id: int,
    wire_info: WireReprintInfo,
) -> int | None:
    """按通讯社转载剥离电头/署名后的正文哈希匹配已归档的规范条目 ID。"""
    direct_match = session.scalar(
        select(NormalizedItem)
        .where(
            NormalizedItem.canonical_hash == wire_info.stripped_hash,
            NormalizedItem.raw_item_id != raw_item_id,
        )
        .order_by(NormalizedItem.id.asc())
    )
    if direct_match is not None:
        return direct_match.id

    if not wire_info.is_wire_reprint:
        return None

    candidates = session.scalars(
        select(NormalizedItem)
        .where(NormalizedItem.raw_item_id != raw_item_id)
        .order_by(NormalizedItem.id.asc())
    ).all()
    for candidate in candidates:
        plain_body = _strip_snapshot_anchors(candidate.markdown_snapshot)
        candidate_wire = detect_wire_reprint(plain_body, title=candidate.title)
        if candidate_wire.stripped_hash == wire_info.stripped_hash:
            return candidate.id
    return None


def dedup_stage1_item(
    session: Session,
    raw_item: RawItem,
    *,
    entity_id: int | None = None,
) -> Stage1DedupResult:
    """对单条 `RawItem` 执行阶段一粗去重并归并写入 `ItemSource` 或 `NormalizedItem`。"""
    existing_norm = session.scalar(
        select(NormalizedItem).where(NormalizedItem.raw_item_id == raw_item.id)
    )
    if existing_norm is not None:
        item_source = _upsert_item_source(
            session,
            raw_item_id=raw_item.id,
            source_id=raw_item.source_id,
            normalized_item_id=existing_norm.id,
            external_url=raw_item.url,
            is_primary=True,
        )
        return Stage1DedupResult(
            is_duplicate=False,
            match_type=None,
            canonical_normalized_item_id=existing_norm.id,
            item_source=item_source,
        )

    raw_body = extract_raw_body(raw_item)
    paragraphs = clean_html_to_paragraphs(raw_body, content_type=raw_item.content_type)
    if not paragraphs and raw_item.title and raw_item.title.strip():
        paragraphs = [raw_item.title.strip()]
    canonical_body = "\n".join(paragraphs)
    canonical_hash = compute_canonical_hash(canonical_body)
    canonical_url = normalize_url(raw_item.url)

    # 1. 规范 URL 精确匹配
    if canonical_url is not None:
        matched_norm_id = _find_canonical_by_url(
            session, raw_item_id=raw_item.id, canonical_url=canonical_url
        )
        if matched_norm_id is not None:
            item_source = _upsert_item_source(
                session,
                raw_item_id=raw_item.id,
                source_id=raw_item.source_id,
                normalized_item_id=matched_norm_id,
                external_url=raw_item.url,
                is_primary=False,
            )
            raw_item.fetch_status = "dedup_stage1"
            session.flush()
            return Stage1DedupResult(
                is_duplicate=True,
                match_type="canonical_url",
                canonical_normalized_item_id=matched_norm_id,
                item_source=item_source,
            )

    # 2. 规范正文 Hash 精确匹配
    hash_match = session.scalar(
        select(NormalizedItem)
        .where(
            NormalizedItem.canonical_hash == canonical_hash,
            NormalizedItem.raw_item_id != raw_item.id,
        )
        .order_by(NormalizedItem.id.asc())
    )
    if hash_match is not None:
        item_source = _upsert_item_source(
            session,
            raw_item_id=raw_item.id,
            source_id=raw_item.source_id,
            normalized_item_id=hash_match.id,
            external_url=raw_item.url,
            is_primary=False,
        )
        raw_item.fetch_status = "dedup_stage1"
        session.flush()
        return Stage1DedupResult(
            is_duplicate=True,
            match_type="canonical_hash",
            canonical_normalized_item_id=hash_match.id,
            item_source=item_source,
        )

    # 3. 常见通讯社转载特征识别
    wire_info = detect_wire_reprint(canonical_body, title=raw_item.title)
    wire_match_id = _find_canonical_by_wire_reprint(
        session, raw_item_id=raw_item.id, wire_info=wire_info
    )
    if wire_match_id is not None:
        item_source = _upsert_item_source(
            session,
            raw_item_id=raw_item.id,
            source_id=raw_item.source_id,
            normalized_item_id=wire_match_id,
            external_url=raw_item.url,
            is_primary=False,
        )
        raw_item.fetch_status = "dedup_stage1"
        session.flush()
        return Stage1DedupResult(
            is_duplicate=True,
            match_type="wire_reprint",
            canonical_normalized_item_id=wire_match_id,
            item_source=item_source,
            wire_source=wire_info.wire_source,
        )

    # 未命中重复：规范化写入 NormalizedItem 与主 ItemSource
    normalized = normalize_raw_item(
        session,
        raw_item,
        entity_id=entity_id,
        novelty_status="novel",
        dedup_cluster_id=f"c_{canonical_hash[:16]}",
    )
    item_source = _upsert_item_source(
        session,
        raw_item_id=raw_item.id,
        source_id=raw_item.source_id,
        normalized_item_id=normalized.id,
        external_url=raw_item.url,
        is_primary=True,
    )
    return Stage1DedupResult(
        is_duplicate=False,
        match_type=None,
        canonical_normalized_item_id=normalized.id,
        item_source=item_source,
        wire_source=wire_info.wire_source,
    )
