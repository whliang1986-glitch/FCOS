"""L1 SEC EDGAR 官方连接器（无 LLM 调用，支持限频、增量游标与幂等入库）。"""

from __future__ import annotations

import hashlib
import json
import threading
import time
from collections.abc import Callable, Collection, Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

import httpx
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.settings import settings
from domain.models.ingestion import RawItem, Source, SourceCursor

SUPPORTED_FORMS: frozenset[str] = frozenset({"10-K", "10-Q", "8-K", "20-F", "6-K", "40-F", "4"})
MAX_RATE_LIMIT_RPS: float = 8.0
DEFAULT_BASE_URL: str = "https://data.sec.gov"
SEC_ARCHIVES_BASE_URL: str = "https://www.sec.gov/Archives/edgar/data"


def normalize_cik(cik: str | int) -> str:
    """将 CIK 规范化为 10 位前导零补齐字符串。"""
    raw = str(cik).strip().upper()
    if raw.startswith("CIK"):
        raw = raw[3:].strip()
    if not raw or not raw.isdigit():
        raise ValueError(f"Invalid CIK value: {cik!r}")
    return str(int(raw)).zfill(10)


def _parse_sec_datetime(value: str | None, fallback_date: str | None = None) -> datetime:
    """将 SEC acceptanceDateTime 或 filingDate 解析为 UTC 时区感知 datetime。"""
    if value:
        text = value.strip()
        if text.endswith("Z"):
            text = f"{text[:-1]}+00:00"
        dt = datetime.fromisoformat(text)
        if dt.tzinfo is None:
            return dt.replace(tzinfo=UTC)
        return dt.astimezone(UTC)

    if fallback_date:
        date_text = fallback_date.strip()
        dt = datetime.fromisoformat(date_text)
        if dt.tzinfo is None:
            return dt.replace(tzinfo=UTC)
        return dt.astimezone(UTC)

    raise ValueError("Missing both acceptanceDateTime and filingDate in SEC filing record.")


def _safe_seq_item(seq: Sequence[Any] | None, index: int, default: Any = "") -> Any:
    if seq is None or index >= len(seq):
        return default
    value = seq[index]
    return default if value is None else value


def _compute_content_hash(payload: Mapping[str, Any]) -> str:
    canonical = json.dumps(payload, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


@dataclass(frozen=True, slots=True)
class EdgarFiling:
    """解析后的单条 SEC EDGAR 申报记录。"""

    cik: str
    company_name: str
    tickers: tuple[str, ...]
    accession_number: str
    form: str
    filing_date: str
    report_date: str | None
    acceptance_datetime: datetime | None
    effective_at: datetime
    primary_document: str
    primary_doc_description: str
    items: str
    size: int | None
    is_xbrl: bool
    is_inline_xbrl: bool
    url: str
    content_hash: str
    raw_text: str
    raw_payload: dict[str, Any]


@dataclass(frozen=True, slots=True)
class EdgarSyncResult:
    """单次 CIK 增量同步统计结果。"""

    cik: str
    source_id: int
    fetched_total: int
    matched_forms: int
    after_cursor: int
    inserted: int
    updated: int
    skipped_duplicate: int
    cursor_value: str | None


class TokenBucketRateLimiter:
    """线程安全的令牌桶限频器（SEC EDGAR 限制 <= 8 req/s）。"""

    def __init__(
        self,
        rate: float = MAX_RATE_LIMIT_RPS,
        capacity: float = 1.0,
        clock: Callable[[], float] | None = None,
        sleeper: Callable[[float], None] | None = None,
    ) -> None:
        if rate <= 0 or rate > MAX_RATE_LIMIT_RPS:
            raise ValueError(
                f"SEC EDGAR rate limit must be in (0, {MAX_RATE_LIMIT_RPS}], got {rate}"
            )
        if capacity < 1.0:
            raise ValueError(f"Token bucket capacity must be >= 1.0, got {capacity}")

        self.rate = float(rate)
        self.capacity = float(capacity)
        self._clock: Callable[[], float] = clock or time.monotonic
        self._sleeper: Callable[[float], None] = sleeper or time.sleep
        self._tokens: float = float(capacity)
        self._last_refill: float = self._clock()
        self._lock = threading.Lock()

    @property
    def min_interval_seconds(self) -> float:
        """相邻请求平均最小间隔（秒）。"""
        return 1.0 / self.rate

    def acquire(self) -> float:
        """获取 1 个请求令牌；若不足则按速率等待并返回等待秒数。"""
        with self._lock:
            now = self._clock()
            elapsed = max(0.0, now - self._last_refill)
            self._tokens = min(self.capacity, self._tokens + elapsed * self.rate)
            self._last_refill = now

            wait_seconds = 0.0
            if self._tokens < 1.0:
                wait_seconds = (1.0 - self._tokens) / self.rate
                self._sleeper(wait_seconds)
                after_sleep = self._clock()
                slept = max(wait_seconds, after_sleep - now)
                self._tokens = min(self.capacity, self._tokens + slept * self.rate)
                self._last_refill = after_sleep

            self._tokens = max(0.0, self._tokens - 1.0)
            return wait_seconds


class EdgarConnector:
    """SEC EDGAR 官方 submissions JSON 连接器。"""

    def __init__(
        self,
        *,
        user_agent: str | None = None,
        rate_limit_rps: float = MAX_RATE_LIMIT_RPS,
        timeout: float = 30.0,
        transport: httpx.BaseTransport | None = None,
        base_url: str = DEFAULT_BASE_URL,
        clock: Callable[[], float] | None = None,
        sleeper: Callable[[float], None] | None = None,
    ) -> None:
        resolved_ua = (
            user_agent if user_agent is not None else settings.sec_edgar_user_agent
        ).strip()
        if not resolved_ua:
            raise ValueError("SEC EDGAR User-Agent must not be empty.")

        self.user_agent = resolved_ua
        self.base_url = base_url.rstrip("/")
        self.rate_limiter = TokenBucketRateLimiter(
            rate=rate_limit_rps,
            capacity=1.0,
            clock=clock,
            sleeper=sleeper,
        )
        self._client = httpx.Client(
            base_url=self.base_url,
            transport=transport,
            timeout=timeout,
            headers={
                "User-Agent": self.user_agent,
                "Accept": "application/json",
            },
        )

    def __enter__(self) -> EdgarConnector:
        return self

    def __exit__(self, *args: object) -> None:
        self.close()

    def close(self) -> None:
        """关闭底层 HTTP 客户端。"""
        self._client.close()

    def fetch_submissions(self, cik: str | int) -> dict[str, Any]:
        """限频拉取指定 CIK 的 SEC submissions JSON。"""
        cik10 = normalize_cik(cik)
        self.rate_limiter.acquire()
        response = self._client.get(
            f"/submissions/CIK{cik10}.json",
            headers={"User-Agent": self.user_agent, "Accept": "application/json"},
        )
        response.raise_for_status()
        data = response.json()
        if not isinstance(data, dict):
            raise ValueError(f"Expected JSON object from SEC submissions API, got {type(data)}")
        return data

    def parse_submissions(
        self,
        payload: Mapping[str, Any],
        *,
        forms: Collection[str] | None = None,
    ) -> list[EdgarFiling]:
        """解析 SEC submissions JSON 并过滤受支持的申报表类型。"""
        allowed_forms = {
            f.strip().upper() for f in (forms if forms is not None else SUPPORTED_FORMS)
        }
        cik10 = normalize_cik(str(payload.get("cik", "")))
        cik_int_str = str(int(cik10))
        company_name = str(payload.get("name") or f"CIK {cik10}").strip()
        raw_tickers = payload.get("tickers") or []
        tickers = tuple(str(t).strip() for t in raw_tickers if str(t).strip())

        filings_obj = payload.get("filings")
        if not isinstance(filings_obj, Mapping):
            return []
        recent = filings_obj.get("recent")
        if not isinstance(recent, Mapping):
            return []

        accession_numbers = recent.get("accessionNumber")
        form_list = recent.get("form")
        if not isinstance(accession_numbers, Sequence) or not isinstance(form_list, Sequence):
            return []

        filing_dates = recent.get("filingDate")
        report_dates = recent.get("reportDate")
        acceptance_dts = recent.get("acceptanceDateTime")
        primary_docs = recent.get("primaryDocument")
        primary_descs = recent.get("primaryDocDescription")
        items_list = recent.get("items")
        sizes = recent.get("size")
        xbrl_flags = recent.get("isXBRL")
        ixbrl_flags = recent.get("isInlineXBRL")

        count = min(len(accession_numbers), len(form_list))
        parsed: list[EdgarFiling] = []

        for idx in range(count):
            form = str(_safe_seq_item(form_list, idx, "")).strip().upper()
            if form not in allowed_forms:
                continue

            accession_number = str(_safe_seq_item(accession_numbers, idx, "")).strip()
            if not accession_number:
                continue

            filing_date = str(_safe_seq_item(filing_dates, idx, "")).strip()
            report_date_raw = str(_safe_seq_item(report_dates, idx, "")).strip()
            report_date = report_date_raw or None
            acceptance_raw = str(_safe_seq_item(acceptance_dts, idx, "")).strip()
            acceptance_dt = _parse_sec_datetime(acceptance_raw, None) if acceptance_raw else None
            effective_at = acceptance_dt or _parse_sec_datetime(None, filing_date)

            primary_document = str(_safe_seq_item(primary_docs, idx, "")).strip()
            primary_doc_description = str(_safe_seq_item(primary_descs, idx, "")).strip()
            raw_items_val = _safe_seq_item(items_list, idx, "")
            if isinstance(raw_items_val, Sequence) and not isinstance(raw_items_val, str):
                items_str = ",".join(str(x).strip() for x in raw_items_val if str(x).strip())
            else:
                items_str = str(raw_items_val).strip()

            raw_size = _safe_seq_item(sizes, idx, None)
            size_val = int(raw_size) if raw_size not in (None, "") else None
            is_xbrl = bool(_safe_seq_item(xbrl_flags, idx, 0))
            is_inline_xbrl = bool(_safe_seq_item(ixbrl_flags, idx, 0))

            acc_nodash = accession_number.replace("-", "")
            doc_path = primary_document or "index.json"
            url = f"{SEC_ARCHIVES_BASE_URL}/{cik_int_str}/{acc_nodash}/{doc_path}"

            ticker_label = f" ({','.join(tickers)})" if tickers else ""

            normalized_payload: dict[str, Any] = {
                "cik": cik10,
                "company_name": company_name,
                "tickers": list(tickers),
                "accession_number": accession_number,
                "form": form,
                "filing_date": filing_date,
                "report_date": report_date,
                "acceptance_datetime": acceptance_dt.isoformat() if acceptance_dt else None,
                "primary_document": primary_document,
                "primary_doc_description": primary_doc_description,
                "items": items_str,
                "size": size_val,
                "is_xbrl": is_xbrl,
                "is_inline_xbrl": is_inline_xbrl,
                "url": url,
            }
            content_hash = _compute_content_hash(normalized_payload)
            raw_text = (
                f"SEC {form} | {company_name}{ticker_label} | CIK {cik10} | "
                f"Accession {accession_number} | Filed {filing_date} | "
                f"Items: {items_str or 'N/A'} | {primary_doc_description or primary_document}"
            )

            parsed.append(
                EdgarFiling(
                    cik=cik10,
                    company_name=company_name,
                    tickers=tickers,
                    accession_number=accession_number,
                    form=form,
                    filing_date=filing_date,
                    report_date=report_date,
                    acceptance_datetime=acceptance_dt,
                    effective_at=effective_at,
                    primary_document=primary_document,
                    primary_doc_description=primary_doc_description,
                    items=items_str,
                    size=size_val,
                    is_xbrl=is_xbrl,
                    is_inline_xbrl=is_inline_xbrl,
                    url=url,
                    content_hash=content_hash,
                    raw_text=raw_text,
                    raw_payload=normalized_payload,
                )
            )

        parsed.sort(key=lambda item: (item.effective_at, item.accession_number))
        return parsed

    def ensure_source(self, session: Session, *, source_key: str = "sec_edgar") -> Source:
        """获取或创建 SEC EDGAR 数据源注册记录。"""
        existing = session.scalar(select(Source).where(Source.source_key == source_key))
        if existing is not None:
            return existing

        source = Source(
            source_key=source_key,
            name="SEC EDGAR",
            layer="L1",
            source_type="sec_edgar",
            base_url=self.base_url,
            is_enabled=True,
            config_json={"supported_forms": sorted(SUPPORTED_FORMS)},
        )
        session.add(source)
        session.flush()
        return source

    def sync_cik(
        self,
        session: Session,
        cik: str | int,
        *,
        source: Source | None = None,
        source_key: str = "sec_edgar",
        forms: Collection[str] | None = None,
        ignore_cursor: bool = False,
    ) -> EdgarSyncResult:
        """增量拉取指定 CIK 的申报记录并幂等写入 RawItem 与 SourceCursor。"""
        cik10 = normalize_cik(cik)
        resolved_source = source or self.ensure_source(session, source_key=source_key)
        cursor_key = f"edgar:cik:{cik10}"

        cursor = session.scalar(
            select(SourceCursor).where(
                SourceCursor.source_id == resolved_source.id,
                SourceCursor.cursor_key == cursor_key,
            )
        )
        cursor_dt: datetime | None = None
        if cursor is not None and not ignore_cursor and cursor.cursor_value.strip():
            cursor_dt = _parse_sec_datetime(cursor.cursor_value.strip(), None)

        payload = self.fetch_submissions(cik10)
        recent = payload.get("filings", {}).get("recent", {})
        fetched_total = len(recent.get("accessionNumber", [])) if isinstance(recent, Mapping) else 0

        matched_filings = self.parse_submissions(payload, forms=forms)
        if cursor_dt is not None:
            to_ingest = [f for f in matched_filings if f.effective_at > cursor_dt]
        else:
            to_ingest = matched_filings

        inserted = 0
        updated = 0
        skipped_duplicate = 0
        now_utc = datetime.now(UTC)
        latest_effective_at: datetime | None = cursor_dt

        for filing in to_ingest:
            if latest_effective_at is None or filing.effective_at > latest_effective_at:
                latest_effective_at = filing.effective_at

            existing_item = session.scalar(
                select(RawItem).where(
                    RawItem.source_id == resolved_source.id,
                    RawItem.external_id == filing.accession_number,
                )
            )

            ticker_label = f" ({','.join(filing.tickers)})" if filing.tickers else ""
            title = (
                f"{filing.company_name}{ticker_label} {filing.form} - "
                f"{filing.filing_date or filing.accession_number}"
            )[:512]

            if existing_item is None:
                session.add(
                    RawItem(
                        source_id=resolved_source.id,
                        external_id=filing.accession_number,
                        url=filing.url,
                        title=title,
                        content_type="application/json",
                        content_hash=filing.content_hash,
                        raw_text=filing.raw_text,
                        raw_payload=filing.raw_payload,
                        fetch_status="fetched",
                        published_at=filing.acceptance_datetime or filing.effective_at,
                        effective_at=filing.effective_at,
                        observed_at=now_utc,
                    )
                )
                inserted += 1
            elif existing_item.content_hash != filing.content_hash:
                existing_item.url = filing.url
                existing_item.title = title
                existing_item.content_type = "application/json"
                existing_item.content_hash = filing.content_hash
                existing_item.raw_text = filing.raw_text
                existing_item.raw_payload = filing.raw_payload
                existing_item.fetch_status = "fetched"
                existing_item.published_at = filing.acceptance_datetime or filing.effective_at
                existing_item.effective_at = filing.effective_at
                existing_item.observed_at = now_utc
                updated += 1
            else:
                skipped_duplicate += 1

        new_cursor_value: str | None = (
            latest_effective_at.astimezone(UTC).isoformat()
            if latest_effective_at is not None
            else None
        )
        if new_cursor_value is not None:
            if cursor is None:
                session.add(
                    SourceCursor(
                        source_id=resolved_source.id,
                        cursor_key=cursor_key,
                        cursor_value=new_cursor_value,
                        last_synced_at=now_utc,
                    )
                )
            else:
                cursor.cursor_value = new_cursor_value
                cursor.last_synced_at = now_utc

        session.flush()
        return EdgarSyncResult(
            cik=cik10,
            source_id=resolved_source.id,
            fetched_total=fetched_total,
            matched_forms=len(matched_filings),
            after_cursor=len(to_ingest),
            inserted=inserted,
            updated=updated,
            skipped_duplicate=skipped_duplicate,
            cursor_value=new_cursor_value,
        )
