"""L2 RSS 2.0 / Atom 连接器（纯标准库 XML 解析，无 LLM 调用）。

职责：
1. 使用标准库 `xml.etree.ElementTree` 解析 RSS 2.0 与 Atom 订阅源。
2. 幂等写入 `RawItem`（按 `(source_id, external_id)` 去重，保留双时间字段）。
3. 在每次抓取成功/失败时更新 `SourceHealth`（连续失败达到阈值标记为 `unhealthy`）。
"""

from __future__ import annotations

import hashlib
import time
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from datetime import UTC, datetime
from email.utils import parsedate_to_datetime
from typing import Any

import httpx
from sqlalchemy import select
from sqlalchemy.orm import Session

from domain.models.ingestion import RawItem, SourceHealth

_ATOM_NS = "http://www.w3.org/2005/Atom"
_CONTENT_NS = "http://purl.org/rss/1.0/modules/content/"


@dataclass(frozen=True, slots=True)
class ParsedFeedEntry:
    """标准化后的 RSS/Atom 单条解析结果。"""

    external_id: str
    url: str | None
    title: str | None
    raw_text: str | None
    published_at: datetime | None
    raw_payload: dict[str, Any]


@dataclass(frozen=True, slots=True)
class RSSIngestResult:
    """RSS 单次抓取与落库结果摘要。"""

    source_id: int
    feed_url: str
    ok: bool
    health_status: str
    consecutive_failures: int
    fetched_count: int
    inserted_count: int
    skipped_count: int
    error: str | None = None


def _ensure_utc(dt: datetime | None) -> datetime | None:
    if dt is None:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


def _parse_datetime(raw_value: str | None) -> datetime | None:
    if not raw_value:
        return None
    text = raw_value.strip()
    if not text:
        return None

    # 优先尝试 ISO 8601（Atom 常用）
    iso_candidate = text[:-1] + "+00:00" if text.endswith("Z") else text
    try:
        return _ensure_utc(datetime.fromisoformat(iso_candidate))
    except ValueError:
        pass

    # 回退到 RFC 2822（RSS 2.0 pubDate 常用）
    try:
        return _ensure_utc(parsedate_to_datetime(text))
    except (TypeError, ValueError, IndexError):
        return None


def _clean_text(element: ET.Element | None) -> str | None:
    if element is None:
        return None
    text = "".join(element.itertext()).strip()
    return text or None


def _compute_external_id(candidate: str | None, url: str | None, title: str | None) -> str:
    raw_key = (candidate or url or title or "").strip()
    if not raw_key:
        raw_key = repr((candidate, url, title))
    if len(raw_key) <= 255:
        return raw_key
    return hashlib.sha256(raw_key.encode("utf-8")).hexdigest()


def _parse_rss_items(root: ET.Element) -> list[ParsedFeedEntry]:
    channel = root.find("channel")
    items = channel.findall("item") if channel is not None else root.findall("item")

    entries: list[ParsedFeedEntry] = []
    for item in items:
        title = _clean_text(item.find("title"))
        link = _clean_text(item.find("link"))
        guid = _clean_text(item.find("guid"))
        description = _clean_text(item.find("description"))
        content_encoded = _clean_text(item.find(f"{{{_CONTENT_NS}}}encoded"))
        pub_date_raw = _clean_text(item.find("pubDate"))
        author = _clean_text(item.find("author"))
        categories = [c for cat in item.findall("category") if (c := _clean_text(cat))]

        raw_text = content_encoded or description
        published_at = _parse_datetime(pub_date_raw)
        external_id = _compute_external_id(guid, link, title)

        entries.append(
            ParsedFeedEntry(
                external_id=external_id,
                url=link[:1024] if link else None,
                title=title[:512] if title else None,
                raw_text=raw_text,
                published_at=published_at,
                raw_payload={
                    "feed_format": "rss2",
                    "guid": guid,
                    "link": link,
                    "author": author,
                    "categories": categories,
                    "pub_date_raw": pub_date_raw,
                },
            )
        )
    return entries


def _extract_atom_link(entry: ET.Element, ns_prefix: str) -> str | None:
    links = entry.findall(f"{ns_prefix}link")
    fallback_href: str | None = None
    for link_el in links:
        href = (link_el.attrib.get("href") or "").strip()
        if not href:
            continue
        rel = (link_el.attrib.get("rel") or "alternate").strip().lower()
        if rel == "alternate":
            return href
        if fallback_href is None:
            fallback_href = href
    return fallback_href


def _parse_atom_entries(root: ET.Element) -> list[ParsedFeedEntry]:
    ns_prefix = f"{{{_ATOM_NS}}}" if root.tag.startswith(f"{{{_ATOM_NS}}}") else ""
    atom_entries = root.findall(f"{ns_prefix}entry")

    entries: list[ParsedFeedEntry] = []
    for entry in atom_entries:
        title = _clean_text(entry.find(f"{ns_prefix}title"))
        entry_id = _clean_text(entry.find(f"{ns_prefix}id"))
        link = _extract_atom_link(entry, ns_prefix)
        summary = _clean_text(entry.find(f"{ns_prefix}summary"))
        content = _clean_text(entry.find(f"{ns_prefix}content"))
        published_raw = _clean_text(entry.find(f"{ns_prefix}published"))
        updated_raw = _clean_text(entry.find(f"{ns_prefix}updated"))
        author_name = _clean_text(entry.find(f"{ns_prefix}author/{ns_prefix}name"))

        raw_text = content or summary
        published_at = _parse_datetime(published_raw) or _parse_datetime(updated_raw)
        external_id = _compute_external_id(entry_id, link, title)

        entries.append(
            ParsedFeedEntry(
                external_id=external_id,
                url=link[:1024] if link else None,
                title=title[:512] if title else None,
                raw_text=raw_text,
                published_at=published_at,
                raw_payload={
                    "feed_format": "atom",
                    "entry_id": entry_id,
                    "link": link,
                    "author": author_name,
                    "published_raw": published_raw,
                    "updated_raw": updated_raw,
                },
            )
        )
    return entries


def parse_feed_xml(xml_text: str) -> list[ParsedFeedEntry]:
    """使用标准库 ElementTree 解析 RSS 2.0 或 Atom XML 文本。"""
    root = ET.fromstring(xml_text)
    tag_name = root.tag.rsplit("}", 1)[-1].lower()
    if tag_name == "rss" or root.find("channel") is not None:
        return _parse_rss_items(root)
    if tag_name == "feed":
        return _parse_atom_entries(root)
    raise ValueError(f"Unsupported feed root tag: {root.tag}")


class RSSConnector:
    """L2 RSS 2.0 / Atom 采集连接器（支持注入 httpx.BaseTransport 与健康度追踪）。"""

    def __init__(
        self,
        *,
        transport: httpx.BaseTransport | None = None,
        timeout_seconds: float = 15.0,
        unhealthy_threshold: int = 3,
        user_agent: str = "FCOS-RSS-Connector/1.0",
    ) -> None:
        if unhealthy_threshold < 1:
            raise ValueError("unhealthy_threshold must be >= 1")
        self._transport = transport
        self._timeout_seconds = timeout_seconds
        self._unhealthy_threshold = unhealthy_threshold
        self._user_agent = user_agent

    def fetch_feed(self, feed_url: str) -> list[ParsedFeedEntry]:
        """抓取并解析指定 RSS/Atom URL。"""
        with httpx.Client(
            transport=self._transport,
            timeout=self._timeout_seconds,
            headers={"User-Agent": self._user_agent},
            follow_redirects=True,
        ) as client:
            response = client.get(feed_url)
            response.raise_for_status()
            return parse_feed_xml(response.text)

    def _get_or_create_health(self, session: Session, source_id: int) -> SourceHealth:
        health = session.scalar(select(SourceHealth).where(SourceHealth.source_id == source_id))
        if health is None:
            health = SourceHealth(source_id=source_id, status="healthy", consecutive_failures=0)
            session.add(health)
            session.flush()
        return health

    def _record_success(
        self,
        session: Session,
        source_id: int,
        *,
        observed_at: datetime,
        latency_ms: float,
    ) -> SourceHealth:
        health = self._get_or_create_health(session, source_id)
        health.status = "healthy"
        health.consecutive_failures = 0
        health.last_success_at = observed_at
        health.last_error = None
        if health.avg_latency_ms is None:
            health.avg_latency_ms = latency_ms
        else:
            health.avg_latency_ms = round((health.avg_latency_ms * 0.7) + (latency_ms * 0.3), 2)
        session.flush()
        return health

    def _record_failure(
        self,
        session: Session,
        source_id: int,
        *,
        observed_at: datetime,
        error_message: str,
    ) -> SourceHealth:
        health = self._get_or_create_health(session, source_id)
        health.consecutive_failures += 1
        health.last_failure_at = observed_at
        health.last_error = error_message[:2000]
        if health.consecutive_failures >= self._unhealthy_threshold:
            health.status = "unhealthy"
        else:
            health.status = "degraded"
        session.flush()
        return health

    def ingest_feed(
        self,
        session: Session,
        *,
        source_id: int,
        feed_url: str,
        now: datetime | None = None,
    ) -> RSSIngestResult:
        """抓取 RSS/Atom 并幂等写入 `RawItem`，同时更新 `SourceHealth`。"""
        observed_at = _ensure_utc(now) or datetime.now(UTC)
        started = time.perf_counter()

        try:
            entries = self.fetch_feed(feed_url)
        except (httpx.HTTPError, ET.ParseError, ValueError) as exc:
            health = self._record_failure(
                session,
                source_id,
                observed_at=observed_at,
                error_message=f"{type(exc).__name__}: {exc}",
            )
            return RSSIngestResult(
                source_id=source_id,
                feed_url=feed_url,
                ok=False,
                health_status=health.status,
                consecutive_failures=health.consecutive_failures,
                fetched_count=0,
                inserted_count=0,
                skipped_count=0,
                error=str(exc),
            )

        latency_ms = round((time.perf_counter() - started) * 1000.0, 2)
        health = self._record_success(
            session,
            source_id,
            observed_at=observed_at,
            latency_ms=latency_ms,
        )

        external_ids = [entry.external_id for entry in entries]
        existing_ids: set[str] = set()
        if external_ids:
            existing_rows = session.scalars(
                select(RawItem.external_id).where(
                    RawItem.source_id == source_id,
                    RawItem.external_id.in_(external_ids),
                )
            ).all()
            existing_ids = set(existing_rows)

        inserted_count = 0
        skipped_count = 0
        seen_in_batch: set[str] = set()

        for entry in entries:
            if entry.external_id in existing_ids or entry.external_id in seen_in_batch:
                skipped_count += 1
                continue

            seen_in_batch.add(entry.external_id)
            hash_source = entry.raw_text or entry.title or entry.url or entry.external_id
            content_hash = hashlib.sha256(hash_source.encode("utf-8")).hexdigest()
            effective_at = entry.published_at or observed_at

            raw_item = RawItem(
                source_id=source_id,
                external_id=entry.external_id,
                url=entry.url,
                title=entry.title,
                content_type="application/xml",
                content_hash=content_hash,
                raw_text=entry.raw_text,
                raw_payload=entry.raw_payload,
                fetch_status="fetched",
                published_at=entry.published_at,
                effective_at=effective_at,
                observed_at=observed_at,
            )
            session.add(raw_item)
            inserted_count += 1

        session.flush()
        return RSSIngestResult(
            source_id=source_id,
            feed_url=feed_url,
            ok=True,
            health_status=health.status,
            consecutive_failures=health.consecutive_failures,
            fetched_count=len(entries),
            inserted_count=inserted_count,
            skipped_count=skipped_count,
        )
