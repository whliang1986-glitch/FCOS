"""L3 多供应商搜索适配器与预算受控采集连接器（无 LLM 调用）。

职责：
1. 实现 `TavilySearchAdapter`, `ExaSearchAdapter`, `BraveSearchAdapter`，均符合
   `app.providers.base.SearchProvider` 协议并支持注入 `httpx.BaseTransport`。
2. 提供 `SearchIngestionConnector`，按预算条数上限拉取搜索结果并幂等写入 `RawItem`。
"""

from __future__ import annotations

import hashlib
import math
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any
from urllib.parse import urlparse

import httpx
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.providers.base import SearchProvider, SearchResultItem
from app.settings import settings
from domain.models.ingestion import RawItem

_TAVILY_SEARCH_URL = "https://api.tavily.com/search"
_EXA_SEARCH_URL = "https://api.exa.ai/search"
_BRAVE_SEARCH_URL = "https://api.search.brave.com/res/v1/web/search"


@dataclass(frozen=True, slots=True)
class SearchIngestResult:
    """L3 搜索单次采集与幂等落库摘要。"""

    provider_name: str
    source_id: int
    budget_limit: int
    fetched_count: int
    inserted_count: int
    skipped_count: int


def _ensure_utc(dt: datetime | None) -> datetime | None:
    if dt is None:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


def _parse_iso_datetime(raw_value: Any) -> datetime | None:
    if not isinstance(raw_value, str):
        return None
    text = raw_value.strip()
    if not text:
        return None
    candidate = text[:-1] + "+00:00" if text.endswith("Z") else text
    try:
        return _ensure_utc(datetime.fromisoformat(candidate))
    except ValueError:
        return None


def _extract_domain(url: str) -> str:
    parsed = urlparse(url.strip())
    return parsed.netloc.lower()


class TavilySearchAdapter:
    """Tavily 搜索适配器（实现 `SearchProvider` 协议）。"""

    provider_name: str = "tavily"

    def __init__(
        self,
        *,
        api_key: str | None = None,
        base_url: str = _TAVILY_SEARCH_URL,
        transport: httpx.BaseTransport | None = None,
        timeout_seconds: float = 15.0,
    ) -> None:
        self._api_key = settings.tavily_api_key if api_key is None else api_key
        self._base_url = base_url
        self._transport = transport
        self._timeout_seconds = timeout_seconds

    def search(
        self,
        query: str,
        *,
        recency_hours: int | None = None,
        max_results: int = 10,
        include_domains: list[str] | None = None,
    ) -> list[SearchResultItem]:
        """调用 Tavily Search API 并映射为统一 `SearchResultItem` 列表。"""
        clean_query = query.strip()
        if not clean_query or max_results <= 0:
            return []

        payload: dict[str, Any] = {
            "api_key": self._api_key,
            "query": clean_query,
            "max_results": max_results,
            "include_raw_content": True,
        }
        if recency_hours is not None and recency_hours > 0:
            payload["days"] = max(1, math.ceil(recency_hours / 24))
        if include_domains:
            payload["include_domains"] = list(include_domains)

        with httpx.Client(transport=self._transport, timeout=self._timeout_seconds) as client:
            response = client.post(self._base_url, json=payload)
            response.raise_for_status()
            data: dict[str, Any] = response.json()

        results: list[SearchResultItem] = []
        for row in data.get("results") or []:
            if not isinstance(row, dict):
                continue
            url = str(row.get("url") or "").strip()
            if not url:
                continue
            title = str(row.get("title") or "").strip()
            snippet = str(row.get("content") or row.get("snippet") or "").strip()
            raw_content_val = row.get("raw_content")
            raw_content = str(raw_content_val) if raw_content_val is not None else None
            results.append(
                SearchResultItem(
                    url=url,
                    title=title,
                    snippet=snippet,
                    published_at=_parse_iso_datetime(row.get("published_date")),
                    source_domain=_extract_domain(url),
                    raw_content=raw_content,
                )
            )
        return results[:max_results]


class ExaSearchAdapter:
    """Exa 搜索适配器（实现 `SearchProvider` 协议）。"""

    provider_name: str = "exa"

    def __init__(
        self,
        *,
        api_key: str | None = None,
        base_url: str = _EXA_SEARCH_URL,
        transport: httpx.BaseTransport | None = None,
        timeout_seconds: float = 15.0,
    ) -> None:
        self._api_key = settings.exa_api_key if api_key is None else api_key
        self._base_url = base_url
        self._transport = transport
        self._timeout_seconds = timeout_seconds

    def search(
        self,
        query: str,
        *,
        recency_hours: int | None = None,
        max_results: int = 10,
        include_domains: list[str] | None = None,
    ) -> list[SearchResultItem]:
        """调用 Exa Search API 并映射为统一 `SearchResultItem` 列表。"""
        clean_query = query.strip()
        if not clean_query or max_results <= 0:
            return []

        payload: dict[str, Any] = {
            "query": clean_query,
            "numResults": max_results,
            "contents": {"text": True},
        }
        if recency_hours is not None and recency_hours > 0:
            start_dt = datetime.now(UTC) - timedelta(hours=recency_hours)
            payload["startPublishedDate"] = start_dt.isoformat()
        if include_domains:
            payload["includeDomains"] = list(include_domains)

        headers = {"Content-Type": "application/json"}
        if self._api_key:
            headers["x-api-key"] = self._api_key

        with httpx.Client(transport=self._transport, timeout=self._timeout_seconds) as client:
            response = client.post(self._base_url, json=payload, headers=headers)
            response.raise_for_status()
            data: dict[str, Any] = response.json()

        results: list[SearchResultItem] = []
        for row in data.get("results") or []:
            if not isinstance(row, dict):
                continue
            url = str(row.get("url") or "").strip()
            if not url:
                continue
            title = str(row.get("title") or "").strip()
            text_val = row.get("text")
            raw_content = str(text_val) if text_val is not None else None
            highlights = row.get("highlights")
            if isinstance(highlights, list) and highlights:
                snippet = " ... ".join(str(h).strip() for h in highlights if str(h).strip())
            else:
                snippet = (raw_content or "")[:400].strip()

            results.append(
                SearchResultItem(
                    url=url,
                    title=title,
                    snippet=snippet,
                    published_at=_parse_iso_datetime(row.get("publishedDate")),
                    source_domain=_extract_domain(url),
                    raw_content=raw_content,
                )
            )
        return results[:max_results]


class BraveSearchAdapter:
    """Brave Web Search 适配器（实现 `SearchProvider` 协议）。"""

    provider_name: str = "brave"

    def __init__(
        self,
        *,
        api_key: str | None = None,
        base_url: str = _BRAVE_SEARCH_URL,
        transport: httpx.BaseTransport | None = None,
        timeout_seconds: float = 15.0,
    ) -> None:
        self._api_key = settings.brave_api_key if api_key is None else api_key
        self._base_url = base_url
        self._transport = transport
        self._timeout_seconds = timeout_seconds

    @staticmethod
    def _map_freshness(recency_hours: int) -> str:
        if recency_hours <= 24:
            return "pd"
        if recency_hours <= 24 * 7:
            return "pw"
        if recency_hours <= 24 * 31:
            return "pm"
        return "py"

    def search(
        self,
        query: str,
        *,
        recency_hours: int | None = None,
        max_results: int = 10,
        include_domains: list[str] | None = None,
    ) -> list[SearchResultItem]:
        """调用 Brave Web Search API 并映射为统一 `SearchResultItem` 列表。"""
        clean_query = query.strip()
        if not clean_query or max_results <= 0:
            return []

        effective_query = clean_query
        if include_domains:
            site_clause = " OR ".join(f"site:{d.strip()}" for d in include_domains if d.strip())
            if site_clause:
                effective_query = f"({effective_query}) ({site_clause})"

        params: dict[str, str | int] = {
            "q": effective_query,
            "count": max_results,
        }
        if recency_hours is not None and recency_hours > 0:
            params["freshness"] = self._map_freshness(recency_hours)

        headers = {"Accept": "application/json"}
        if self._api_key:
            headers["X-Subscription-Token"] = self._api_key

        with httpx.Client(transport=self._transport, timeout=self._timeout_seconds) as client:
            response = client.get(self._base_url, params=params, headers=headers)
            response.raise_for_status()
            data: dict[str, Any] = response.json()

        web_block = data.get("web") or {}
        raw_results = web_block.get("results") if isinstance(web_block, dict) else []

        results: list[SearchResultItem] = []
        for row in raw_results or []:
            if not isinstance(row, dict):
                continue
            url = str(row.get("url") or "").strip()
            if not url:
                continue
            title = str(row.get("title") or "").strip()
            snippet = str(row.get("description") or "").strip()
            results.append(
                SearchResultItem(
                    url=url,
                    title=title,
                    snippet=snippet,
                    published_at=_parse_iso_datetime(row.get("page_age")),
                    source_domain=_extract_domain(url),
                    raw_content=None,
                )
            )
        return results[:max_results]


class SearchIngestionConnector:
    """L3 搜索采集连接器：按预算条数上限拉取并幂等写入 `RawItem`。"""

    def __init__(
        self,
        provider: SearchProvider,
        *,
        max_items_per_run: int = 100,
    ) -> None:
        if max_items_per_run < 1:
            raise ValueError("max_items_per_run must be >= 1")
        self._provider = provider
        self._max_items_per_run = max_items_per_run

    @staticmethod
    def _external_id_for_url(url: str) -> str:
        return hashlib.sha256(url.strip().encode("utf-8")).hexdigest()

    def ingest_queries(
        self,
        session: Session,
        *,
        source_id: int,
        queries: Sequence[str],
        recency_hours: int | None = None,
        per_query_limit: int = 10,
        include_domains: list[str] | None = None,
        max_items_per_run: int | None = None,
        now: datetime | None = None,
    ) -> SearchIngestResult:
        """按条数预算上限执行多关键词搜索并幂等写入 `RawItem`。"""
        budget_limit = (
            max_items_per_run if max_items_per_run is not None else self._max_items_per_run
        )
        if budget_limit < 1:
            raise ValueError("max_items_per_run must be >= 1")
        if per_query_limit < 1:
            raise ValueError("per_query_limit must be >= 1")

        observed_at = _ensure_utc(now) or datetime.now(UTC)
        collected: list[tuple[str, SearchResultItem]] = []

        for query in queries:
            remaining = budget_limit - len(collected)
            if remaining <= 0:
                break
            clean_query = query.strip()
            if not clean_query:
                continue
            items = self._provider.search(
                clean_query,
                recency_hours=recency_hours,
                max_results=min(per_query_limit, remaining),
                include_domains=include_domains,
            )
            for item in items:
                if len(collected) >= budget_limit:
                    break
                collected.append((clean_query, item))

        external_ids = [self._external_id_for_url(item.url) for _, item in collected]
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

        for query, item in collected:
            external_id = self._external_id_for_url(item.url)
            if external_id in existing_ids or external_id in seen_in_batch:
                skipped_count += 1
                continue

            seen_in_batch.add(external_id)
            raw_text = item.raw_content if item.raw_content is not None else item.snippet
            hash_source = raw_text or item.title or item.url
            content_hash = hashlib.sha256(hash_source.encode("utf-8")).hexdigest()
            published_at = _ensure_utc(item.published_at)
            effective_at = published_at or observed_at

            raw_item = RawItem(
                source_id=source_id,
                external_id=external_id,
                url=item.url[:1024],
                title=item.title[:512] if item.title else None,
                content_type="text/html",
                content_hash=content_hash,
                raw_text=raw_text,
                raw_payload={
                    "provider": self._provider.provider_name,
                    "query": query,
                    "source_domain": item.source_domain,
                    "snippet": item.snippet,
                },
                fetch_status="fetched",
                published_at=published_at,
                effective_at=effective_at,
                observed_at=observed_at,
            )
            session.add(raw_item)
            inserted_count += 1

        session.flush()
        return SearchIngestResult(
            provider_name=self._provider.provider_name,
            source_id=source_id,
            budget_limit=budget_limit,
            fetched_count=len(collected),
            inserted_count=inserted_count,
            skipped_count=skipped_count,
        )
