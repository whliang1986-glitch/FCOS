"""L4 多供应商行情与外盘汇率组合连接器及落库服务。

实现 `app.providers.base.MarketDataProvider` 协议：
- `PolygonMarketDataAdapter`: 美股日内/盘前/盘后量价拉取与 `dollar_volume` 计算
- `FallbackMarketDataAdapter`: KRX（如 `000660.KS`）外盘与 `KRW/USD` 汇率拉取，及美股降级备用
- `CompositeMarketDataProvider`: 按交易所自动路由与异常降级
- `MarketIngestionService`: 行情校验（含 `Security.ipo_date` 边界拦截）与幂等落库
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, date, datetime, time
from typing import Any, Literal, cast
from zoneinfo import ZoneInfo

import httpx
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.providers.base import MarketDataProvider, MarketQuoteBar
from app.settings import settings
from domain.models.market_forecast import MarketObservation
from domain.models.universe import Security

NY_TZ = ZoneInfo("America/New_York")
KR_TZ = ZoneInfo("Asia/Seoul")

US_EXCHANGES: frozenset[str] = frozenset(
    {"NASDAQ", "NYSE", "ARCA", "AMEX", "BATS", "US", "XNAS", "XNYS"}
)
FOREIGN_EXCHANGES: frozenset[str] = frozenset(
    {"KRX", "XKRX", "KOSDAQ", "TSE", "XTKS", "HKEX", "LSE", "TWSE", "EURONEXT", "XETR"}
)

_POLYGON_INTERVAL_MAP: dict[str, tuple[int, str]] = {
    "1m": (1, "minute"),
    "5m": (5, "minute"),
    "15m": (15, "minute"),
    "30m": (30, "minute"),
    "1h": (1, "hour"),
    "1d": (1, "day"),
}

_FALLBACK_INTERVAL_MAP: dict[str, str] = {
    "1m": "1m",
    "5m": "5m",
    "15m": "15m",
    "30m": "30m",
    "1h": "60m",
    "1d": "1d",
}

SessionType = Literal["premarket", "regular", "afterhours", "daily"]


class MarketDataError(RuntimeError):
    """L4 行情连接器与落库服务基础异常。"""


class MarketDataProviderError(MarketDataError):
    """上游行情或汇率供应商请求失败或响应无效。"""


class PreIpoWindowError(MarketDataError):
    """请求窗口完全早于标的上市日期（ipo_date）时在严格模式下抛出。"""


def _ensure_utc(dt: datetime) -> datetime:
    """将 datetime 规范化为 UTC aware datetime。"""
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


def _classify_us_session(ts_utc: datetime, interval: str) -> SessionType:
    """按美东时间划分盘前/盘中/盘后/日线时段。"""
    if interval == "1d":
        return "daily"
    local_time = ts_utc.astimezone(NY_TZ).timetz().replace(tzinfo=None)
    if local_time < time(9, 30):
        return "premarket"
    if local_time < time(16, 0):
        return "regular"
    return "afterhours"


def _compute_dollar_volume(
    close: float,
    volume: float,
    vwap: float | None = None,
    explicit_dollar_volume: float | None = None,
) -> float:
    """计算成交额：优先使用显式值，其次 VWAP * volume，否则 close * volume。"""
    if explicit_dollar_volume is not None and explicit_dollar_volume >= 0.0:
        return float(explicit_dollar_volume)
    if vwap is not None and vwap > 0.0:
        return float(vwap) * float(volume)
    return float(close) * float(volume)


def _normalize_krx_symbol(ticker: str, exchange: str) -> str:
    """将 KRX 标的代码规范化为带交易所后缀的格式（如 000660 -> 000660.KS）。"""
    upper_ex = exchange.upper()
    if upper_ex in {"KRX", "XKRX"} and "." not in ticker:
        return f"{ticker}.KS"
    if upper_ex == "KOSDAQ" and "." not in ticker:
        return f"{ticker}.KQ"
    return ticker


class PolygonMarketDataAdapter:
    """Polygon.io L4 行情适配器（美股日内/盘前/盘后量价与美元成交额计算）。"""

    provider_name: str = "polygon"

    def __init__(
        self,
        *,
        api_key: str | None = None,
        base_url: str = "https://api.polygon.io",
        transport: httpx.BaseTransport | None = None,
        client: httpx.Client | None = None,
        timeout_seconds: float = 15.0,
    ) -> None:
        self.api_key = settings.polygon_api_key if api_key is None else api_key
        self.base_url = base_url.rstrip("/")
        self._owns_client = client is None
        self._client = (
            client
            if client is not None
            else httpx.Client(
                base_url=self.base_url,
                transport=transport,
                timeout=timeout_seconds,
            )
        )

    def close(self) -> None:
        """关闭内部持有的 HTTP 客户端。"""
        if self._owns_client:
            self._client.close()

    def fetch_bars(
        self,
        ticker: str,
        exchange: str,
        start: datetime,
        end: datetime,
        *,
        interval: str = "1d",
        include_extended_hours: bool = True,
    ) -> list[MarketQuoteBar]:
        """从 Polygon v2 Aggregates 接口拉取行情 K 线并计算 dollar_volume。"""
        if interval not in _POLYGON_INTERVAL_MAP:
            raise MarketDataProviderError(f"Unsupported interval for Polygon: {interval}")
        if exchange.upper() in FOREIGN_EXCHANGES or "." in ticker:
            raise MarketDataProviderError(
                f"Polygon adapter does not support foreign ticker {ticker} ({exchange})"
            )

        multiplier, timespan = _POLYGON_INTERVAL_MAP[interval]
        start_utc = _ensure_utc(start)
        end_utc = _ensure_utc(end)
        if end_utc < start_utc:
            return []

        from_param = (
            start_utc.date().isoformat()
            if timespan == "day"
            else str(int(start_utc.timestamp() * 1000))
        )
        to_param = (
            end_utc.date().isoformat()
            if timespan == "day"
            else str(int(end_utc.timestamp() * 1000))
        )

        params: dict[str, str | int] = {
            "adjusted": "true",
            "sort": "asc",
            "limit": 50000,
        }
        if self.api_key:
            params["apiKey"] = self.api_key

        url = (
            f"/v2/aggs/ticker/{ticker.upper()}/range/"
            f"{multiplier}/{timespan}/{from_param}/{to_param}"
        )
        try:
            response = self._client.get(url, params=params)
            response.raise_for_status()
            payload = response.json()
        except (httpx.HTTPError, ValueError) as exc:
            raise MarketDataProviderError(f"Polygon fetch_bars failed for {ticker}: {exc}") from exc

        if not isinstance(payload, dict):
            raise MarketDataProviderError("Polygon response payload must be a JSON object")

        status = str(payload.get("status", "OK"))
        if status == "ERROR":
            raise MarketDataProviderError(
                f"Polygon API error for {ticker}: {payload.get('error', 'unknown')}"
            )

        raw_results = payload.get("results") or []
        if not isinstance(raw_results, list):
            raise MarketDataProviderError("Polygon 'results' field must be a list")

        bars: list[MarketQuoteBar] = []
        for item in raw_results:
            if not isinstance(item, dict) or "t" not in item or "c" not in item:
                continue
            ts_utc = datetime.fromtimestamp(float(item["t"]) / 1000.0, tz=UTC)
            if ts_utc < start_utc or ts_utc > end_utc:
                continue

            session = _classify_us_session(ts_utc, interval)
            if not include_extended_hours and session in ("premarket", "afterhours"):
                continue

            close_val = float(item["c"])
            volume_val = float(item.get("v") or 0.0)
            vwap_raw = item.get("vw")
            vwap_val = float(vwap_raw) if vwap_raw is not None else None
            dollar_vol = _compute_dollar_volume(close_val, volume_val, vwap=vwap_val)

            bars.append(
                MarketQuoteBar(
                    ticker=ticker.upper(),
                    exchange=exchange.upper(),
                    timestamp=ts_utc,
                    open=float(item["o"]) if item.get("o") is not None else None,
                    high=float(item["h"]) if item.get("h") is not None else None,
                    low=float(item["l"]) if item.get("l") is not None else None,
                    close=close_val,
                    volume=volume_val,
                    dollar_volume=dollar_vol,
                    currency="USD",
                    session=session,
                    data_quality="official",
                    source_provider=self.provider_name,
                )
            )
        return bars

    def fetch_fx_rate(self, base_currency: str, quote_currency: str, as_of: datetime) -> float:
        """从 Polygon 拉取外汇汇率（如不支持则抛出 MarketDataProviderError）。"""
        base = base_currency.upper()
        quote = quote_currency.upper()
        if base == quote:
            return 1.0

        as_of_date = _ensure_utc(as_of).date().isoformat()
        params: dict[str, str] = {"adjusted": "true"}
        if self.api_key:
            params["apiKey"] = self.api_key

        url = f"/v2/aggs/ticker/C:{base}{quote}/range/1/day/{as_of_date}/{as_of_date}"
        try:
            response = self._client.get(url, params=params)
            response.raise_for_status()
            payload = response.json()
        except (httpx.HTTPError, ValueError) as exc:
            raise MarketDataProviderError(
                f"Polygon fetch_fx_rate failed for {base}/{quote}: {exc}"
            ) from exc

        if not isinstance(payload, dict):
            raise MarketDataProviderError("Polygon FX response must be a JSON object")

        results = payload.get("results") or []
        if not isinstance(results, list) or not results or not isinstance(results[0], dict):
            raise MarketDataProviderError(f"Polygon returned no FX rate for {base}/{quote}")
        close_val = results[0].get("c")
        if close_val is None or float(close_val) <= 0.0:
            raise MarketDataProviderError(
                f"Invalid Polygon FX rate for {base}/{quote}: {close_val}"
            )
        return float(close_val)


class FallbackMarketDataAdapter:
    """备用行情与外盘/汇率适配器（支持 KRX `000660.KS`、美股降级与 `KRW/USD` 汇率）。"""

    provider_name: str = "fallback"

    def __init__(
        self,
        *,
        base_url: str = "https://query1.finance.yahoo.com",
        transport: httpx.BaseTransport | None = None,
        client: httpx.Client | None = None,
        timeout_seconds: float = 15.0,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self._owns_client = client is None
        self._client = (
            client
            if client is not None
            else httpx.Client(
                base_url=self.base_url,
                transport=transport,
                timeout=timeout_seconds,
            )
        )

    def close(self) -> None:
        """关闭内部持有的 HTTP 客户端。"""
        if self._owns_client:
            self._client.close()

    def fetch_bars(
        self,
        ticker: str,
        exchange: str,
        start: datetime,
        end: datetime,
        *,
        interval: str = "1d",
        include_extended_hours: bool = True,
    ) -> list[MarketQuoteBar]:
        """从备用源拉取 KRX 等外盘或美股行情 K 线。"""
        if interval not in _FALLBACK_INTERVAL_MAP:
            raise MarketDataProviderError(f"Unsupported interval for fallback: {interval}")

        start_utc = _ensure_utc(start)
        end_utc = _ensure_utc(end)
        if end_utc < start_utc:
            return []

        symbol = _normalize_krx_symbol(ticker, exchange)
        params: dict[str, str | int] = {
            "period1": int(start_utc.timestamp()),
            "period2": int(end_utc.timestamp()),
            "interval": _FALLBACK_INTERVAL_MAP[interval],
            "includePrePost": "true" if include_extended_hours else "false",
        }

        try:
            response = self._client.get(f"/v8/finance/chart/{symbol}", params=params)
            response.raise_for_status()
            payload = response.json()
        except (httpx.HTTPError, ValueError) as exc:
            raise MarketDataProviderError(
                f"Fallback fetch_bars failed for {symbol}: {exc}"
            ) from exc

        if not isinstance(payload, dict):
            raise MarketDataProviderError("Fallback bars response must be a JSON object")

        default_currency = "KRW" if exchange.upper() in {"KRX", "XKRX", "KOSDAQ"} else "USD"
        return self._parse_chart_or_bars(
            payload=payload,
            ticker=ticker,
            exchange=exchange.upper(),
            start_utc=start_utc,
            end_utc=end_utc,
            interval=interval,
            include_extended_hours=include_extended_hours,
            default_currency=default_currency,
        )

    def _parse_chart_or_bars(
        self,
        *,
        payload: dict[str, Any],
        ticker: str,
        exchange: str,
        start_utc: datetime,
        end_utc: datetime,
        interval: str,
        include_extended_hours: bool,
        default_currency: str,
    ) -> list[MarketQuoteBar]:
        if "chart" in payload:
            return self._parse_yahoo_chart(
                payload=payload,
                ticker=ticker,
                exchange=exchange,
                start_utc=start_utc,
                end_utc=end_utc,
                interval=interval,
                include_extended_hours=include_extended_hours,
                default_currency=default_currency,
            )

        raw_bars = payload.get("bars") or payload.get("results") or []
        if not isinstance(raw_bars, list):
            raise MarketDataProviderError("Fallback 'bars' field must be a list")

        bars: list[MarketQuoteBar] = []
        for item in raw_bars:
            if not isinstance(item, dict) or "close" not in item:
                continue
            ts_raw = item.get("timestamp") or item.get("t")
            if ts_raw is None:
                continue
            ts_utc = (
                datetime.fromtimestamp(float(ts_raw), tz=UTC)
                if isinstance(ts_raw, int | float)
                else _ensure_utc(datetime.fromisoformat(str(ts_raw)))
            )
            if ts_utc < start_utc or ts_utc > end_utc:
                continue
            session = self._resolve_session(exchange, ts_utc, interval)
            if not include_extended_hours and session in ("premarket", "afterhours"):
                continue

            close_val = float(item["close"])
            volume_val = float(item.get("volume") or 0.0)
            explicit_dv = (
                float(item["dollar_volume"]) if item.get("dollar_volume") is not None else None
            )
            bars.append(
                MarketQuoteBar(
                    ticker=ticker,
                    exchange=exchange,
                    timestamp=ts_utc,
                    open=float(item["open"]) if item.get("open") is not None else None,
                    high=float(item["high"]) if item.get("high") is not None else None,
                    low=float(item["low"]) if item.get("low") is not None else None,
                    close=close_val,
                    volume=volume_val,
                    dollar_volume=_compute_dollar_volume(
                        close_val, volume_val, explicit_dollar_volume=explicit_dv
                    ),
                    currency=str(item.get("currency") or default_currency),
                    session=session,
                    data_quality="delayed",
                    source_provider=self.provider_name,
                )
            )
        return bars

    def _parse_yahoo_chart(
        self,
        *,
        payload: dict[str, Any],
        ticker: str,
        exchange: str,
        start_utc: datetime,
        end_utc: datetime,
        interval: str,
        include_extended_hours: bool,
        default_currency: str,
    ) -> list[MarketQuoteBar]:
        chart = payload.get("chart")
        if not isinstance(chart, dict):
            raise MarketDataProviderError("Invalid chart object in fallback response")
        if chart.get("error"):
            raise MarketDataProviderError(f"Fallback chart error: {chart['error']}")

        results = chart.get("result") or []
        if not isinstance(results, list) or not results:
            return []

        first = results[0]
        if not isinstance(first, dict):
            raise MarketDataProviderError("Invalid chart result entry")

        raw_meta = first.get("meta")
        meta: dict[str, Any] = raw_meta if isinstance(raw_meta, dict) else {}
        currency = str(meta.get("currency") or default_currency)
        timestamps = first.get("timestamp") or []
        raw_indicators = first.get("indicators")
        indicators: dict[str, Any] = raw_indicators if isinstance(raw_indicators, dict) else {}
        quote_list = indicators.get("quote") or []
        quote: dict[str, Any] = (
            quote_list[0] if isinstance(quote_list, list) and quote_list else {}
        )

        opens = quote.get("open") or []
        highs = quote.get("high") or []
        lows = quote.get("low") or []
        closes = quote.get("close") or []
        volumes = quote.get("volume") or []

        bars: list[MarketQuoteBar] = []
        for idx, ts_val in enumerate(timestamps):
            if idx >= len(closes) or closes[idx] is None:
                continue
            ts_utc = datetime.fromtimestamp(float(ts_val), tz=UTC)
            if ts_utc < start_utc or ts_utc > end_utc:
                continue
            session = self._resolve_session(exchange, ts_utc, interval)
            if not include_extended_hours and session in ("premarket", "afterhours"):
                continue

            close_val = float(closes[idx])
            has_vol = idx < len(volumes) and volumes[idx] is not None
            volume_val = float(volumes[idx]) if has_vol else 0.0
            open_val = float(opens[idx]) if idx < len(opens) and opens[idx] is not None else None
            high_val = float(highs[idx]) if idx < len(highs) and highs[idx] is not None else None
            low_val = float(lows[idx]) if idx < len(lows) and lows[idx] is not None else None

            bars.append(
                MarketQuoteBar(
                    ticker=ticker,
                    exchange=exchange,
                    timestamp=ts_utc,
                    open=open_val,
                    high=high_val,
                    low=low_val,
                    close=close_val,
                    volume=volume_val,
                    dollar_volume=_compute_dollar_volume(close_val, volume_val),
                    currency=currency,
                    session=session,
                    data_quality="delayed",
                    source_provider=self.provider_name,
                )
            )
        return bars

    @staticmethod
    def _resolve_session(exchange: str, ts_utc: datetime, interval: str) -> SessionType:
        if interval == "1d":
            return "daily"
        if exchange in US_EXCHANGES:
            return _classify_us_session(ts_utc, interval)
        return "regular"

    def fetch_fx_rate(self, base_currency: str, quote_currency: str, as_of: datetime) -> float:
        """拉取外盘汇率（如 KRW/USD -> 1 KRW 兑换多少 USD）。"""
        base = base_currency.upper()
        quote = quote_currency.upper()
        if base == quote:
            return 1.0

        pair_symbol = f"{base}{quote}=X"
        as_of_utc = _ensure_utc(as_of)
        params: dict[str, str | int] = {
            "period1": int(as_of_utc.timestamp()) - 86400,
            "period2": int(as_of_utc.timestamp()) + 86400,
            "interval": "1d",
        }
        try:
            response = self._client.get(f"/v8/finance/chart/{pair_symbol}", params=params)
            response.raise_for_status()
            payload = response.json()
        except (httpx.HTTPError, ValueError) as exc:
            raise MarketDataProviderError(
                f"Fallback fetch_fx_rate failed for {base}/{quote}: {exc}"
            ) from exc

        if not isinstance(payload, dict):
            raise MarketDataProviderError("Fallback FX response must be a JSON object")

        if "rate" in payload:
            rate_val = float(payload["rate"])
            if rate_val <= 0.0:
                raise MarketDataProviderError(f"Invalid FX rate for {base}/{quote}: {rate_val}")
            return rate_val

        chart = payload.get("chart")
        if isinstance(chart, dict):
            results = chart.get("result") or []
            if isinstance(results, list) and results and isinstance(results[0], dict):
                first = results[0]
                raw_meta = first.get("meta")
                meta: dict[str, Any] = raw_meta if isinstance(raw_meta, dict) else {}
                if meta.get("regularMarketPrice") is not None:
                    rate_val = float(meta["regularMarketPrice"])
                    if rate_val > 0.0:
                        return rate_val
                raw_indicators = first.get("indicators")
                indicators: dict[str, Any] = (
                    raw_indicators if isinstance(raw_indicators, dict) else {}
                )
                quote_list = indicators.get("quote") or []
                if isinstance(quote_list, list) and quote_list and isinstance(quote_list[0], dict):
                    closes = [c for c in (quote_list[0].get("close") or []) if c is not None]
                    if closes:
                        rate_val = float(closes[-1])
                        if rate_val > 0.0:
                            return rate_val

        raise MarketDataProviderError(f"Fallback returned no valid FX rate for {base}/{quote}")


class CompositeMarketDataProvider:
    """组合行情路由连接器：按交易所自动选择主源/备用源，并在异常时自动降级。"""

    provider_name: str = "composite"

    def __init__(
        self,
        *,
        primary: MarketDataProvider,
        fallback: MarketDataProvider,
        us_exchanges: frozenset[str] = US_EXCHANGES,
        foreign_exchanges: frozenset[str] = FOREIGN_EXCHANGES,
    ) -> None:
        self.primary = primary
        self.fallback = fallback
        self.us_exchanges = us_exchanges
        self.foreign_exchanges = foreign_exchanges
        self.last_used_provider: str | None = None

    def _route_for_bars(self, ticker: str, exchange: str) -> list[MarketDataProvider]:
        upper_ex = exchange.upper()
        upper_ticker = ticker.upper()
        is_foreign_suffix = upper_ticker.endswith((".KS", ".KQ", ".T", ".HK", ".TW", ".L"))
        if upper_ex in self.foreign_exchanges or is_foreign_suffix:
            return [self.fallback, self.primary]
        if upper_ex in self.us_exchanges:
            return [self.primary, self.fallback]
        return [self.primary, self.fallback]

    def fetch_bars(
        self,
        ticker: str,
        exchange: str,
        start: datetime,
        end: datetime,
        *,
        interval: str = "1d",
        include_extended_hours: bool = True,
    ) -> list[MarketQuoteBar]:
        """按交易所路由至主源或备用源拉取行情，主源异常时自动降级。"""
        errors: list[str] = []
        for provider in self._route_for_bars(ticker, exchange):
            try:
                bars = provider.fetch_bars(
                    ticker,
                    exchange,
                    start,
                    end,
                    interval=interval,
                    include_extended_hours=include_extended_hours,
                )
                self.last_used_provider = provider.provider_name
                return bars
            except Exception as exc:  # noqa: BLE001
                errors.append(f"{provider.provider_name}: {exc}")

        raise MarketDataProviderError(
            f"All providers failed for {ticker} ({exchange}): {'; '.join(errors)}"
        )

    def fetch_fx_rate(self, base_currency: str, quote_currency: str, as_of: datetime) -> float:
        """路由外汇汇率请求（非美货币优先走备用源，异常时降级）。"""
        if base_currency.upper() == quote_currency.upper():
            return 1.0

        route = [self.fallback, self.primary]
        errors: list[str] = []
        for provider in route:
            try:
                rate = provider.fetch_fx_rate(base_currency, quote_currency, as_of)
                self.last_used_provider = provider.provider_name
                return rate
            except Exception as exc:  # noqa: BLE001
                errors.append(f"{provider.provider_name}: {exc}")

        raise MarketDataProviderError(
            f"All providers failed for FX {base_currency}/{quote_currency}: {'; '.join(errors)}"
        )


@dataclass(frozen=True, slots=True)
class MarketIngestionResult:
    """单次行情拉取与落库摘要。"""

    security_id: int
    ticker: str
    exchange: str
    effective_start: datetime
    end: datetime
    truncated_to_ipo: bool
    rejected_pre_ipo_window: bool
    rejected_pre_ipo_bars: int
    bars_fetched: int
    inserted: int
    updated: int
    skipped: int
    fx_rate_applied: float | None = None


class MarketIngestionService:
    """L4 行情落库服务：强制校验 Security.ipo_date 边界并幂等写入 MarketObservation。"""

    def __init__(
        self,
        *,
        provider: MarketDataProvider,
        session: Session,
        convert_to_usd: bool = True,
        strict_ipo: bool = False,
    ) -> None:
        self.provider = provider
        self.session = session
        self.convert_to_usd = convert_to_usd
        self.strict_ipo = strict_ipo

    def ingest_security_bars(
        self,
        security: Security,
        start: datetime,
        end: datetime,
        *,
        interval: str = "1d",
        include_extended_hours: bool = True,
        observed_at: datetime | None = None,
    ) -> MarketIngestionResult:
        """拉取指定证券行情、校验 ipo_date 边界并幂等写入 MarketObservation。"""
        start_utc = _ensure_utc(start)
        end_utc = _ensure_utc(end)
        obs_utc = _ensure_utc(observed_at) if observed_at is not None else datetime.now(UTC)

        effective_start, truncated_to_ipo, fully_pre_ipo = self._enforce_ipo_window(
            security=security,
            start_utc=start_utc,
            end_utc=end_utc,
        )

        if fully_pre_ipo or end_utc < effective_start:
            if self.strict_ipo and fully_pre_ipo:
                raise PreIpoWindowError(
                    f"Requested window [{start_utc.isoformat()}, {end_utc.isoformat()}] "
                    f"for {security.ticker} is entirely before ipo_date {security.ipo_date}"
                )
            return MarketIngestionResult(
                security_id=security.id,
                ticker=security.ticker,
                exchange=security.exchange,
                effective_start=effective_start,
                end=end_utc,
                truncated_to_ipo=truncated_to_ipo,
                rejected_pre_ipo_window=fully_pre_ipo,
                rejected_pre_ipo_bars=0,
                bars_fetched=0,
                inserted=0,
                updated=0,
                skipped=0,
            )

        raw_bars = self.provider.fetch_bars(
            security.ticker,
            security.exchange,
            effective_start,
            end_utc,
            interval=interval,
            include_extended_hours=include_extended_hours,
        )

        valid_bars, rejected_pre_ipo_bars = self._filter_pre_ipo_bars(
            bars=raw_bars,
            ipo_date=security.ipo_date,
        )

        deduped_bars: dict[datetime, MarketQuoteBar] = {}
        for bar in valid_bars:
            deduped_bars[_ensure_utc(bar.timestamp)] = bar

        fx_cache: dict[tuple[str, date], float] = {}
        last_fx_rate: float | None = None

        existing_rows = self._load_existing_observations(
            security_id=security.id,
            timeframe=interval,
            start_utc=effective_start,
            end_utc=end_utc,
        )

        inserted = 0
        updated = 0
        skipped = 0

        for eff_utc in sorted(deduped_bars):
            bar = deduped_bars[eff_utc]
            dollar_vol_usd = bar.dollar_volume
            currency_upper = bar.currency.upper()
            if self.convert_to_usd and currency_upper != "USD":
                cache_key = (currency_upper, eff_utc.date())
                if cache_key not in fx_cache:
                    fx_cache[cache_key] = self.provider.fetch_fx_rate(
                        currency_upper, "USD", eff_utc
                    )
                fx_rate = fx_cache[cache_key]
                last_fx_rate = fx_rate
                dollar_vol_usd = float(bar.dollar_volume) * fx_rate

            existing = existing_rows.get(eff_utc)
            if existing is None:
                obs = MarketObservation(
                    security_id=security.id,
                    timeframe=interval,
                    open_price=bar.open,
                    high_price=bar.high,
                    low_price=bar.low,
                    close_price=bar.close,
                    volume=bar.volume,
                    dollar_volume=dollar_vol_usd,
                    source_name=bar.source_provider,
                    published_at=eff_utc,
                    effective_at=eff_utc,
                    observed_at=obs_utc,
                )
                self.session.add(obs)
                existing_rows[eff_utc] = obs
                inserted += 1
            else:
                changed = self._update_observation_if_changed(
                    existing=existing,
                    bar=bar,
                    dollar_vol_usd=dollar_vol_usd,
                    eff_utc=eff_utc,
                    obs_utc=obs_utc,
                )
                if changed:
                    updated += 1
                else:
                    skipped += 1

        self.session.flush()
        return MarketIngestionResult(
            security_id=security.id,
            ticker=security.ticker,
            exchange=security.exchange,
            effective_start=effective_start,
            end=end_utc,
            truncated_to_ipo=truncated_to_ipo,
            rejected_pre_ipo_window=False,
            rejected_pre_ipo_bars=rejected_pre_ipo_bars,
            bars_fetched=len(deduped_bars),
            inserted=inserted,
            updated=updated,
            skipped=skipped,
            fx_rate_applied=last_fx_rate,
        )

    @staticmethod
    def _enforce_ipo_window(
        *,
        security: Security,
        start_utc: datetime,
        end_utc: datetime,
    ) -> tuple[datetime, bool, bool]:
        if security.ipo_date is None:
            return start_utc, False, False

        ipo_start_utc = datetime.combine(security.ipo_date, time.min, tzinfo=UTC)
        if end_utc < ipo_start_utc:
            return ipo_start_utc, True, True
        if start_utc < ipo_start_utc:
            return ipo_start_utc, True, False
        return start_utc, False, False

    @staticmethod
    def _filter_pre_ipo_bars(
        *,
        bars: list[MarketQuoteBar],
        ipo_date: date | None,
    ) -> tuple[list[MarketQuoteBar], int]:
        if ipo_date is None:
            return bars, 0
        ipo_start_utc = datetime.combine(ipo_date, time.min, tzinfo=UTC)
        valid: list[MarketQuoteBar] = []
        rejected = 0
        for bar in bars:
            if _ensure_utc(bar.timestamp) < ipo_start_utc:
                rejected += 1
            else:
                valid.append(bar)
        return valid, rejected

    def _load_existing_observations(
        self,
        *,
        security_id: int,
        timeframe: str,
        start_utc: datetime,
        end_utc: datetime,
    ) -> dict[datetime, MarketObservation]:
        stmt = select(MarketObservation).where(
            MarketObservation.security_id == security_id,
            MarketObservation.timeframe == timeframe,
            MarketObservation.effective_at >= start_utc,
            MarketObservation.effective_at <= end_utc,
        )
        rows = self.session.scalars(stmt).all()
        return {_ensure_utc(row.effective_at): row for row in rows}

    @staticmethod
    def _update_observation_if_changed(
        *,
        existing: MarketObservation,
        bar: MarketQuoteBar,
        dollar_vol_usd: float,
        eff_utc: datetime,
        obs_utc: datetime,
    ) -> bool:
        changed = (
            existing.open_price != bar.open
            or existing.high_price != bar.high
            or existing.low_price != bar.low
            or existing.close_price != bar.close
            or existing.volume != bar.volume
            or existing.dollar_volume != dollar_vol_usd
            or existing.source_name != bar.source_provider
        )
        if not changed:
            return False

        existing.open_price = bar.open
        existing.high_price = bar.high
        existing.low_price = bar.low
        existing.close_price = bar.close
        existing.volume = bar.volume
        existing.dollar_volume = dollar_vol_usd
        existing.source_name = bar.source_provider
        existing.published_at = eff_utc
        existing.observed_at = obs_utc
        return True


def verify_protocol_compliance() -> None:
    """静态类型检查辅助：确保三个适配器均满足 MarketDataProvider 协议。"""
    _: type[MarketDataProvider] = cast(type[MarketDataProvider], PolygonMarketDataAdapter)
    _ = cast(type[MarketDataProvider], FallbackMarketDataAdapter)
    _ = cast(type[MarketDataProvider], CompositeMarketDataProvider)
