"""Phase D-01 规范化与段落锚点快照生成（纯标准库，无 LLM 调用）。

职责：
1. HTML / iXBRL（含表格）清洗为规范段落列表 `clean_html_to_paragraphs`。
2. 生成 `[P001] ...` 段落锚点 Markdown 快照与锚点映射字典 `build_anchored_snapshot`。
3. URL 标准化（小写 scheme/host、移除追踪参数、规范排序 query）与 UTC 时间标准化。
4. 将 `RawItem` 规范化写入 `NormalizedItem`。
"""

from __future__ import annotations

import hashlib
import re
import unicodedata
from collections.abc import Sequence
from datetime import UTC, datetime
from email.utils import parsedate_to_datetime
from html.parser import HTMLParser
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from sqlalchemy import select
from sqlalchemy.orm import Session

from domain.models.ingestion import RawItem
from domain.models.intelligence import NormalizedItem

_TRACKING_QUERY_PARAMS: frozenset[str] = frozenset(
    {
        "fbclid",
        "gclid",
        "dclid",
        "msclkid",
        "mc_cid",
        "mc_eid",
        "yclid",
        "_hsenc",
        "_hsmi",
        "igshid",
        "ref",
        "ref_src",
        "spm",
        "from",
        "share_token",
        "mkt_tok",
        "vero_id",
        "nr_email_referer",
        "ncid",
        "guccounter",
        "guce_referrer",
        "guce_referrer_sig",
        "cmpid",
        "taid",
        "ito",
    }
)

_SKIP_TAGS: frozenset[str] = frozenset(
    {
        "script",
        "style",
        "noscript",
        "svg",
        "head",
        "title",
        "meta",
        "link",
        "ix:header",
        "ix:hidden",
        "ix:references",
        "ix:resources",
        "xbrli:context",
        "xbrli:unit",
    }
)

_BLOCK_TAGS: frozenset[str] = frozenset(
    {
        "p",
        "div",
        "section",
        "article",
        "blockquote",
        "pre",
        "li",
        "dt",
        "dd",
        "figcaption",
        "header",
        "footer",
        "aside",
        "main",
    }
)

_HEADING_TAGS: dict[str, int] = {
    "h1": 1,
    "h2": 2,
    "h3": 3,
    "h4": 4,
    "h5": 5,
    "h6": 6,
}

_HIDDEN_STYLE_RE = re.compile(
    r"(?:display\s*:\s*none|visibility\s*:\s*hidden)", re.IGNORECASE
)
_HTML_TAG_RE = re.compile(r"<[a-zA-Z][a-zA-Z0-9:_-]*(?:\s[^>]*)?>")
_WHITESPACE_RE = re.compile(r"\s+")
_BLANK_LINE_SPLIT_RE = re.compile(r"\r?\n\s*\r?\n")
_MULTI_SLASH_RE = re.compile(r"/{2,}")
_CJK_RE = re.compile(r"[\u4e00-\u9fff]")
_LATIN_RE = re.compile(r"[A-Za-z]")


def _clean_inline_text(text: str) -> str:
    """规范化单段文本中的不可见字符与空白。"""
    normalized = unicodedata.normalize("NFKC", text)
    normalized = (
        normalized.replace("\xa0", " ")
        .replace("\u200b", "")
        .replace("\ufeff", "")
    )
    return _WHITESPACE_RE.sub(" ", normalized).strip()


def normalize_utc(
    value: datetime | str | None,
    *,
    fallback: datetime | None = None,
) -> datetime | None:
    """将日期时间或 ISO/RFC2822 字符串标准化为 UTC aware `datetime`。"""
    if value is None:
        if fallback is None:
            return None
        return normalize_utc(fallback)

    if isinstance(value, datetime):
        if value.tzinfo is None:
            return value.replace(tzinfo=UTC)
        return value.astimezone(UTC)

    text = value.strip()
    if not text:
        return normalize_utc(fallback) if fallback is not None else None

    iso_candidate = f"{text[:-1]}+00:00" if text.endswith(("Z", "z")) else text
    try:
        parsed = datetime.fromisoformat(iso_candidate)
        return normalize_utc(parsed)
    except ValueError:
        pass

    try:
        parsed_rfc = parsedate_to_datetime(text)
        return normalize_utc(parsed_rfc)
    except (TypeError, ValueError, IndexError):
        if fallback is not None:
            return normalize_utc(fallback)
        raise ValueError(f"Unsupported datetime format: {value!r}") from None


def normalize_url(url: str | None) -> str | None:
    """标准化 URL：小写 scheme/host、移除默认端口与追踪参数、排序查询参数、去掉 fragment。"""
    if url is None:
        return None
    raw = url.strip()
    if not raw:
        return None

    parts = urlsplit(raw)
    scheme = parts.scheme.lower()
    if not scheme or not parts.netloc:
        return raw

    hostname = (parts.hostname or "").lower()
    port = parts.port
    if (scheme == "http" and port == 80) or (scheme == "https" and port == 443):
        port = None

    netloc = f"[{hostname}]" if ":" in hostname else hostname
    if port is not None:
        netloc = f"{netloc}:{port}"

    path = _MULTI_SLASH_RE.sub("/", parts.path or "/")
    if len(path) > 1 and path.endswith("/"):
        path = path.rstrip("/")
    if not path:
        path = "/"

    filtered_params = [
        (k, v)
        for k, v in parse_qsl(parts.query, keep_blank_values=False)
        if not k.lower().startswith("utm_") and k.lower() not in _TRACKING_QUERY_PARAMS
    ]
    filtered_params.sort(key=lambda pair: (pair[0], pair[1]))
    query = urlencode(filtered_params)

    return urlunsplit((scheme, netloc, path, query, ""))


class _FinancialHTMLParser(HTMLParser):
    """将 HTML / iXBRL（含表格）解析为有序段落块与 Markdown 表格块。"""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.paragraphs: list[str] = []
        self._skip_stack: list[str] = []
        self._inline_buf: list[str] = []
        self._heading_level: int | None = None
        self._in_li: bool = False

        # 表格状态
        self._table_depth: int = 0
        self._table_rows: list[list[str]] = []
        self._current_row: list[str] | None = None
        self._in_cell: bool = False
        self._cell_buf: list[str] = []

    def _is_skipping(self) -> bool:
        return bool(self._skip_stack)

    def _flush_inline(self) -> None:
        if not self._inline_buf:
            return
        text = _clean_inline_text("".join(self._inline_buf))
        self._inline_buf.clear()
        if not text:
            return
        if self._heading_level is not None:
            prefix = "#" * self._heading_level
            self.paragraphs.append(f"{prefix} {text}")
        elif self._in_li:
            self.paragraphs.append(f"- {text}")
        else:
            self.paragraphs.append(text)

    def _flush_table(self) -> None:
        if not self._table_rows:
            return
        max_cols = max(len(row) for row in self._table_rows)
        if max_cols == 0:
            self._table_rows.clear()
            return
        normalized_rows = [row + [""] * (max_cols - len(row)) for row in self._table_rows]
        lines = ["| " + " | ".join(normalized_rows[0]) + " |"]
        lines.append("| " + " | ".join(["---"] * max_cols) + " |")
        for row in normalized_rows[1:]:
            lines.append("| " + " | ".join(row) + " |")
        self.paragraphs.append("\n".join(lines))
        self._table_rows.clear()

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        tag_lower = tag.lower()
        attr_map = {k.lower(): (v or "") for k, v in attrs}

        if self._is_skipping():
            if tag_lower in _SKIP_TAGS or _HIDDEN_STYLE_RE.search(attr_map.get("style", "")):
                self._skip_stack.append(tag_lower)
            return

        if tag_lower in _SKIP_TAGS or _HIDDEN_STYLE_RE.search(attr_map.get("style", "")):
            self._skip_stack.append(tag_lower)
            return

        if tag_lower == "table":
            self._flush_inline()
            self._table_depth += 1
            if self._table_depth == 1:
                self._table_rows = []
            return

        if self._table_depth > 0:
            if tag_lower == "tr":
                self._current_row = []
            elif tag_lower in {"td", "th"}:
                self._in_cell = True
                self._cell_buf = []
            elif tag_lower == "br" and self._in_cell:
                self._cell_buf.append(" ")
            return

        if tag_lower in _HEADING_TAGS:
            self._flush_inline()
            self._heading_level = _HEADING_TAGS[tag_lower]
            return

        if tag_lower == "li":
            self._flush_inline()
            self._in_li = True
            return

        if tag_lower in _BLOCK_TAGS:
            self._flush_inline()
            return

        if tag_lower == "br":
            self._inline_buf.append(" ")
        elif tag_lower == "hr":
            self._flush_inline()

    def handle_endtag(self, tag: str) -> None:
        tag_lower = tag.lower()
        if self._is_skipping():
            if tag_lower == self._skip_stack[-1]:
                self._skip_stack.pop()
            return

        if tag_lower == "table" and self._table_depth > 0:
            if self._table_depth == 1:
                if self._in_cell:
                    self._finish_cell()
                if self._current_row:
                    self._finish_row()
                self._flush_table()
            self._table_depth -= 1
            return

        if self._table_depth > 0:
            if tag_lower in {"td", "th"} and self._in_cell:
                self._finish_cell()
            elif tag_lower == "tr" and self._current_row is not None:
                self._finish_row()
            return

        if tag_lower in _HEADING_TAGS:
            self._flush_inline()
            self._heading_level = None
            return

        if tag_lower == "li":
            self._flush_inline()
            self._in_li = False
            return

        if tag_lower in _BLOCK_TAGS:
            self._flush_inline()

    def _finish_cell(self) -> None:
        cell_text = _clean_inline_text("".join(self._cell_buf)).replace("|", "\\|")
        self._cell_buf.clear()
        self._in_cell = False
        if self._current_row is not None:
            self._current_row.append(cell_text)

    def _finish_row(self) -> None:
        if self._current_row is not None and any(cell for cell in self._current_row):
            self._table_rows.append(self._current_row)
        self._current_row = None

    def handle_data(self, data: str) -> None:
        if self._is_skipping():
            return
        if self._table_depth > 0:
            if self._in_cell:
                self._cell_buf.append(data)
            return
        self._inline_buf.append(data)

    def close(self) -> None:
        super().close()
        self._flush_inline()
        if self._table_depth > 0:
            self._flush_table()


def clean_html_to_paragraphs(raw_content: str, content_type: str = "text/html") -> list[str]:
    """将 HTML / iXBRL 或纯文本清洗为规范化的非空段落列表。"""
    if not raw_content or not raw_content.strip():
        return []

    is_plain = content_type.lower().startswith(("text/plain", "text/markdown"))
    if is_plain or not _HTML_TAG_RE.search(raw_content):
        paragraphs: list[str] = []
        for chunk in _BLANK_LINE_SPLIT_RE.split(raw_content):
            cleaned = _clean_inline_text(chunk)
            if cleaned:
                paragraphs.append(cleaned)
        return paragraphs

    parser = _FinancialHTMLParser()
    parser.feed(raw_content)
    parser.close()
    return parser.paragraphs


def build_anchored_snapshot(
    paragraphs: Sequence[str],
    *,
    title: str | None = None,
) -> tuple[str, dict[str, str]]:
    """生成 `[P001] ...`, `[P002] ...` 格式的段落锚点 Markdown 快照与锚点映射字典。"""
    anchor_map: dict[str, str] = {}
    blocks: list[str] = []

    idx = 0
    for para in paragraphs:
        stripped = para.strip()
        if not stripped:
            continue
        idx += 1
        anchor_id = f"P{idx:03d}"
        anchor_map[anchor_id] = stripped
        blocks.append(f"[{anchor_id}] {stripped}")

    if not blocks:
        return ("", {})

    snapshot = "\n\n".join(blocks)
    if title and title.strip():
        snapshot = f"# {title.strip()}\n\n{snapshot}"
    return (snapshot, anchor_map)


def compute_canonical_hash(text: str, *, title: str | None = None) -> str:
    """计算规范化正文（及可选标题）的 SHA-256 哈希，用于阶段一精确去重。"""
    norm_body = _WHITESPACE_RE.sub(" ", unicodedata.normalize("NFKC", text)).strip().lower()
    if title and title.strip():
        norm_title = (
            _WHITESPACE_RE.sub(" ", unicodedata.normalize("NFKC", title)).strip().lower()
        )
        combined = f"{norm_title}\n{norm_body}"
    else:
        combined = norm_body
    return hashlib.sha256(combined.encode("utf-8")).hexdigest()


def detect_language(text: str) -> str:
    """轻量语言检测（区分中文 `zh` 与英文 `en`）。"""
    cjk_count = len(_CJK_RE.findall(text))
    latin_count = len(_LATIN_RE.findall(text))
    total = cjk_count + latin_count
    if total == 0:
        return "en"
    if cjk_count >= 5 and (cjk_count / total) >= 0.15:
        return "zh"
    return "en"


def extract_raw_body(raw_item: RawItem) -> str:
    """从 `RawItem` 中提取原始文本或 payload 中的回退正文。"""
    if raw_item.raw_text and raw_item.raw_text.strip():
        return raw_item.raw_text
    payload = raw_item.raw_payload or {}
    for key in ("content", "summary", "description", "text", "snippet"):
        val = payload.get(key)
        if isinstance(val, str) and val.strip():
            return val
    return ""


def normalize_raw_item(
    session: Session,
    raw_item: RawItem,
    *,
    entity_id: int | None = None,
    novelty_status: str = "novel",
    dedup_cluster_id: str | None = None,
) -> NormalizedItem:
    """将 `RawItem` 规范化并幂等写入 `NormalizedItem`（含锚点快照与 UTC 双时间）。"""
    existing = session.scalar(
        select(NormalizedItem).where(NormalizedItem.raw_item_id == raw_item.id)
    )
    if existing is not None:
        return existing

    raw_body = extract_raw_body(raw_item)
    paragraphs = clean_html_to_paragraphs(raw_body, content_type=raw_item.content_type)
    if not paragraphs and raw_item.title and raw_item.title.strip():
        paragraphs = [_clean_inline_text(raw_item.title)]

    snapshot, anchor_map = build_anchored_snapshot(paragraphs)
    canonical_body = "\n".join(paragraphs)
    canonical_hash = compute_canonical_hash(canonical_body)
    language = detect_language(canonical_body or (raw_item.title or ""))

    now_utc = datetime.now(UTC)
    published_at = normalize_utc(raw_item.published_at)
    effective_at = normalize_utc(raw_item.effective_at, fallback=now_utc) or now_utc
    observed_at = normalize_utc(raw_item.observed_at, fallback=now_utc) or now_utc
    title = _clean_inline_text(raw_item.title or "")[:512] or "Untitled"

    normalized = NormalizedItem(
        raw_item_id=raw_item.id,
        entity_id=entity_id,
        canonical_hash=canonical_hash,
        simhash=None,
        title=title,
        language=language,
        markdown_snapshot=snapshot,
        anchor_offsets=anchor_map,
        novelty_status=novelty_status,
        dedup_cluster_id=dedup_cluster_id,
        published_at=published_at,
        effective_at=effective_at,
        observed_at=observed_at,
    )
    session.add(normalized)
    session.flush()
    return normalized
