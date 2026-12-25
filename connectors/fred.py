"""L1 FRED 宏观经济数据连接器（支持 ALFRED 双时间防前视，无 LLM 调用）。

职责：
1. 实现 `app.providers.base.EconomicDataProvider` 协议。
2. 拉取 FRED `/fred/series/observations` 序列，保留 `observation_date` 与 `realtime_start`。
3. 支持将 `EconomicDataPoint` 幂等持久化至 `EconomicRelease`（支持历史修正版本）。
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, date, datetime
from typing import Any

import httpx
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.providers.base import EconomicDataPoint
from app.settings import settings
from domain.models.market_forecast import EconomicRelease

_FRED_OBSERVATIONS_URL = "https://api.stlouisfed.org/fred/series/observations"


@dataclass(frozen=True, slots=True)
class FREDIngestResult:
    """FRED 单序列拉取与落库摘要。"""

    series_id: str
    fetched_count: int
    inserted_count: int
    skipped_count: int


def _parse_fred_date(raw_value: str) -> datetime:
    parsed = date.fromisoformat(raw_value.strip())
    return datetime(parsed.year, parsed.month, parsed.day, tzinfo=UTC)


def _ensure_utc(dt: datetime | None) -> datetime:
    if dt is None:
        return datetime.now(UTC)
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


class FREDConnector:
    """L1 FRED 宏观数据连接器，实现 `EconomicDataProvider` 协议。"""

    provider_name: str = "fred"

    def __init__(
        self,
        *,
        api_key: str | None = None,
        base_url: str = _FRED_OBSERVATIONS_URL,
        transport: httpx.BaseTransport | None = None,
        timeout_seconds: float = 15.0,
    ) -> None:
        self._api_key = settings.fred_api_key if api_key is None else api_key
        self._base_url = base_url
        self._transport = transport
        self._timeout_seconds = timeout_seconds

    def fetch_series(
        self,
        series_id: str,
        start: datetime,
        end: datetime,
        *,
        as_of: datetime | None = None,
    ) -> list[EconomicDataPoint]:
        """拉取 FRED 序列观测值并保留 `observation_date` 与 `realtime_start`。"""
        clean_series_id = series_id.strip().upper()
        if not clean_series_id:
            raise ValueError("series_id must not be empty")

        params: dict[str, str] = {
            "series_id": clean_series_id,
            "file_type": "json",
            "observation_start": start.date().isoformat(),
            "observation_end": end.date().isoformat(),
        }
        if self._api_key:
            params["api_key"] = self._api_key
        if as_of is not None:
            as_of_iso = as_of.date().isoformat()
            params["realtime_start"] = as_of_iso
            params["realtime_end"] = as_of_iso

        with httpx.Client(transport=self._transport, timeout=self._timeout_seconds) as client:
            response = client.get(self._base_url, params=params)
            response.raise_for_status()
            payload: dict[str, Any] = response.json()

        default_realtime_raw = str(payload.get("realtime_start") or "").strip()
        unit = str(payload.get("units") or "").strip()
        raw_observations = payload.get("observations") or []

        points: list[EconomicDataPoint] = []
        for obs in raw_observations:
            if not isinstance(obs, dict):
                continue
            raw_val = str(obs.get("value") or "").strip()
            if not raw_val or raw_val == ".":
                continue
            try:
                numeric_value = float(raw_val)
            except ValueError:
                continue

            obs_date_raw = str(obs.get("date") or "").strip()
            if not obs_date_raw:
                continue
            realtime_raw = str(obs.get("realtime_start") or default_realtime_raw).strip()
            if not realtime_raw:
                realtime_raw = obs_date_raw

            points.append(
                EconomicDataPoint(
                    series_id=clean_series_id,
                    observation_date=_parse_fred_date(obs_date_raw),
                    realtime_start=_parse_fred_date(realtime_raw),
                    value=numeric_value,
                    unit=unit,
                    source_provider=self.provider_name,
                )
            )

        return points

    def ingest_series(
        self,
        session: Session,
        *,
        series_id: str,
        start: datetime,
        end: datetime,
        indicator_name: str | None = None,
        country: str = "US",
        as_of: datetime | None = None,
        now: datetime | None = None,
    ) -> FREDIngestResult:
        """拉取 FRED 序列并幂等写入 `EconomicRelease`（支持修正值追加）。"""
        observed_at = _ensure_utc(now)
        points = self.fetch_series(series_id, start, end, as_of=as_of)
        if not points:
            return FREDIngestResult(
                series_id=series_id.strip().upper(),
                fetched_count=0,
                inserted_count=0,
                skipped_count=0,
            )

        clean_series_id = points[0].series_id
        resolved_name = (indicator_name or clean_series_id).strip()[:128]
        period_labels = [p.observation_date.date().isoformat() for p in points]

        existing_rows = session.scalars(
            select(EconomicRelease).where(
                EconomicRelease.series_id == clean_series_id,
                EconomicRelease.period_label.in_(period_labels),
            )
        ).all()

        existing_signatures: set[tuple[str, datetime | None, float | None]] = {
            (
                row.period_label,
                _ensure_utc(row.published_at) if row.published_at is not None else None,
                row.actual_value,
            )
            for row in existing_rows
        }
        existing_obs_keys: set[tuple[str, datetime]] = {
            (row.period_label, _ensure_utc(row.observed_at)) for row in existing_rows
        }

        inserted_count = 0
        skipped_count = 0
        seen_in_batch: set[tuple[str, datetime, float]] = set()

        for point in points:
            period_label = point.observation_date.date().isoformat()
            sig = (period_label, point.realtime_start, point.value)
            if sig in existing_signatures or sig in seen_in_batch:
                skipped_count += 1
                continue
            if (period_label, observed_at) in existing_obs_keys:
                skipped_count += 1
                continue

            seen_in_batch.add(sig)
            release = EconomicRelease(
                series_id=clean_series_id,
                indicator_name=resolved_name,
                country=country[:16],
                period_label=period_label,
                actual_value=point.value,
                unit=point.unit[:32] if point.unit else None,
                source_name=self.provider_name,
                published_at=point.realtime_start,
                effective_at=point.observation_date,
                observed_at=observed_at,
            )
            session.add(release)
            existing_obs_keys.add((period_label, observed_at))
            inserted_count += 1

        session.flush()
        return FREDIngestResult(
            series_id=clean_series_id,
            fetched_count=len(points),
            inserted_count=inserted_count,
            skipped_count=skipped_count,
        )
