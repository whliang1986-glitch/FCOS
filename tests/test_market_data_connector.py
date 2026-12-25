"""Phase C-04 离线测试：多供应商行情路由、美股盘前成交额、KRX+汇率、SPCX IPO 边界与幂等落库。"""

from __future__ import annotations

from collections.abc import Iterator
from datetime import UTC, date, datetime
from typing import Any

import httpx
import pytest
from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import Session, sessionmaker

import domain.models.governance  # noqa: F401
import domain.models.ingestion  # noqa: F401
import domain.models.intelligence  # noqa: F401
from connectors.market_data import (
    CompositeMarketDataProvider,
    FallbackMarketDataAdapter,
    MarketIngestionService,
    PolygonMarketDataAdapter,
    PreIpoWindowError,
)
from domain.models.base import Base
from domain.models.market_forecast import MarketObservation
from domain.models.universe import Entity, Security


@pytest.fixture()
def db_session() -> Iterator[Session]:
    """创建隔离的 SQLite 内存数据库会话。"""
    engine = create_engine("sqlite:///:memory:", future=True)
    Base.metadata.create_all(engine)
    session_factory = sessionmaker(bind=engine, expire_on_commit=False)
    with session_factory() as session:
        yield session
    engine.dispose()


def _create_security(
    session: Session,
    *,
    ticker: str,
    exchange: str,
    currency: str = "USD",
    ipo_date: date | None = None,
) -> Security:
    entity = Entity(canonical_name=f"{ticker} Corp", entity_type="COMPANY", is_public=True)
    session.add(entity)
    session.flush()
    sec = Security(
        entity_id=entity.id,
        ticker=ticker,
        exchange=exchange,
        asset_type="EQUITY",
        currency=currency,
        ipo_date=ipo_date,
    )
    session.add(sec)
    session.flush()
    return sec


def test_polygon_premarket_dollar_volume_and_session() -> None:
    """验证 Polygon 美股盘前/盘中/盘后时段识别、dollar_volume 计算与扩展时段过滤。"""
    # 2026-06-15 EDT (UTC-4):
    # 08:00 ET = 12:00 UTC (premarket)
    # 10:00 ET = 14:00 UTC (regular)
    # 17:00 ET = 21:00 UTC (afterhours)
    pre_ts_ms = int(datetime(2026, 6, 15, 12, 0, tzinfo=UTC).timestamp() * 1000)
    reg_ts_ms = int(datetime(2026, 6, 15, 14, 0, tzinfo=UTC).timestamp() * 1000)
    aft_ts_ms = int(datetime(2026, 6, 15, 21, 0, tzinfo=UTC).timestamp() * 1000)

    captured_urls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured_urls.append(str(request.url))
        return httpx.Response(
            200,
            json={
                "status": "OK",
                "results": [
                    {
                        "t": pre_ts_ms,
                        "o": 140.0,
                        "h": 142.0,
                        "l": 139.5,
                        "c": 141.0,
                        "v": 10000,
                        "vw": 140.5,
                    },
                    {
                        "t": reg_ts_ms,
                        "o": 141.5,
                        "h": 145.0,
                        "l": 141.0,
                        "c": 144.0,
                        "v": 50000,
                        # 无 vw 字段时回退为 close * volume
                    },
                    {
                        "t": aft_ts_ms,
                        "o": 144.0,
                        "h": 144.5,
                        "l": 143.0,
                        "c": 143.5,
                        "v": 2000,
                        "vw": 143.75,
                    },
                ],
            },
        )

    adapter = PolygonMarketDataAdapter(
        api_key="test-key",
        transport=httpx.MockTransport(handler),
    )
    start = datetime(2026, 6, 15, 8, 0, tzinfo=UTC)
    end = datetime(2026, 6, 15, 23, 59, tzinfo=UTC)

    all_bars = adapter.fetch_bars(
        "NVDA", "NASDAQ", start, end, interval="5m", include_extended_hours=True
    )
    assert len(all_bars) == 3
    assert [b.session for b in all_bars] == ["premarket", "regular", "afterhours"]
    assert all_bars[0].dollar_volume == pytest.approx(10000 * 140.5)
    assert all_bars[1].dollar_volume == pytest.approx(50000 * 144.0)
    assert all_bars[2].dollar_volume == pytest.approx(2000 * 143.75)
    assert all(b.source_provider == "polygon" for b in all_bars)
    assert "apiKey=test-key" in captured_urls[0]

    regular_only = adapter.fetch_bars(
        "NVDA", "NASDAQ", start, end, interval="5m", include_extended_hours=False
    )
    assert len(regular_only) == 1
    assert regular_only[0].session == "regular"
    adapter.close()


def test_composite_routes_krx_and_fx_to_fallback() -> None:
    """验证 KRX 000660.KS 与 KRW/USD 汇率自动路由到备用源，不触发 Polygon 请求。"""
    polygon_calls = 0
    fallback_paths: list[str] = []

    def polygon_handler(_request: httpx.Request) -> httpx.Response:
        nonlocal polygon_calls
        polygon_calls += 1
        return httpx.Response(500, json={"status": "ERROR"})

    krx_ts = int(datetime(2026, 6, 15, 6, 0, tzinfo=UTC).timestamp())

    def fallback_handler(request: httpx.Request) -> httpx.Response:
        fallback_paths.append(request.url.path)
        if request.url.path == "/v8/finance/chart/000660.KS":
            return httpx.Response(
                200,
                json={
                    "chart": {
                        "result": [
                            {
                                "meta": {"currency": "KRW"},
                                "timestamp": [krx_ts],
                                "indicators": {
                                    "quote": [
                                        {
                                            "open": [220000.0],
                                            "high": [225000.0],
                                            "low": [219000.0],
                                            "close": [224000.0],
                                            "volume": [1000000],
                                        }
                                    ]
                                },
                            }
                        ]
                    }
                },
            )
        if request.url.path == "/v8/finance/chart/KRWUSD=X":
            return httpx.Response(
                200,
                json={
                    "chart": {
                        "result": [
                            {
                                "meta": {"regularMarketPrice": 0.000725},
                                "timestamp": [krx_ts],
                                "indicators": {"quote": [{"close": [0.000725]}]},
                            }
                        ]
                    }
                },
            )
        return httpx.Response(404)

    primary = PolygonMarketDataAdapter(
        api_key="test-key",
        transport=httpx.MockTransport(polygon_handler),
    )
    fallback = FallbackMarketDataAdapter(transport=httpx.MockTransport(fallback_handler))
    composite = CompositeMarketDataProvider(primary=primary, fallback=fallback)

    bars = composite.fetch_bars(
        "000660.KS",
        "KRX",
        datetime(2026, 6, 15, 0, 0, tzinfo=UTC),
        datetime(2026, 6, 15, 23, 59, tzinfo=UTC),
        interval="1d",
    )
    assert len(bars) == 1
    assert bars[0].currency == "KRW"
    assert bars[0].close == pytest.approx(224000.0)
    assert bars[0].dollar_volume == pytest.approx(224000.0 * 1000000)
    assert bars[0].data_quality == "delayed"
    assert bars[0].source_provider == "fallback"

    fx_rate = composite.fetch_fx_rate("KRW", "USD", datetime(2026, 6, 15, 6, 0, tzinfo=UTC))
    assert fx_rate == pytest.approx(0.000725)
    assert polygon_calls == 0
    assert "/v8/finance/chart/000660.KS" in fallback_paths
    assert "/v8/finance/chart/KRWUSD=X" in fallback_paths
    primary.close()
    fallback.close()


def test_composite_degrades_to_fallback_on_primary_error() -> None:
    """验证美股主源异常（HTTP 500）时 CompositeMarketDataProvider 自动降级至备用源。"""
    us_ts = int(datetime(2026, 6, 15, 20, 0, tzinfo=UTC).timestamp())

    def failing_polygon(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(500, json={"status": "ERROR", "error": "upstream down"})

    def fallback_us(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/v8/finance/chart/AAPL"
        return httpx.Response(
            200,
            json={
                "bars": [
                    {
                        "timestamp": us_ts,
                        "open": 210.0,
                        "high": 212.0,
                        "low": 209.0,
                        "close": 211.5,
                        "volume": 30000,
                    }
                ]
            },
        )

    primary = PolygonMarketDataAdapter(
        api_key="test-key",
        transport=httpx.MockTransport(failing_polygon),
    )
    fallback = FallbackMarketDataAdapter(transport=httpx.MockTransport(fallback_us))
    composite = CompositeMarketDataProvider(primary=primary, fallback=fallback)

    bars = composite.fetch_bars(
        "AAPL",
        "NASDAQ",
        datetime(2026, 6, 15, 0, 0, tzinfo=UTC),
        datetime(2026, 6, 15, 23, 59, tzinfo=UTC),
        interval="1d",
    )
    assert len(bars) == 1
    assert bars[0].source_provider == "fallback"
    assert composite.last_used_provider == "fallback"
    primary.close()
    fallback.close()


def test_spcx_ipo_date_boundary_full_pre_ipo_rejected(db_session: Session) -> None:
    """验证 SPCX 请求窗口完全早于 ipo_date(2026-06-12) 时拒绝拉取且不落库。"""
    spcx = _create_security(
        db_session,
        ticker="SPCX",
        exchange="NASDAQ",
        ipo_date=date(2026, 6, 12),
    )
    upstream_calls = 0

    def handler(_request: httpx.Request) -> httpx.Response:
        nonlocal upstream_calls
        upstream_calls += 1
        return httpx.Response(200, json={"status": "OK", "results": []})

    primary = PolygonMarketDataAdapter(api_key="k", transport=httpx.MockTransport(handler))
    fallback = FallbackMarketDataAdapter(transport=httpx.MockTransport(handler))
    composite = CompositeMarketDataProvider(primary=primary, fallback=fallback)

    service = MarketIngestionService(provider=composite, session=db_session)
    result = service.ingest_security_bars(
        spcx,
        datetime(2026, 6, 1, 0, 0, tzinfo=UTC),
        datetime(2026, 6, 11, 23, 59, tzinfo=UTC),
    )
    assert result.rejected_pre_ipo_window is True
    assert result.truncated_to_ipo is True
    assert result.bars_fetched == 0
    assert result.inserted == 0
    assert upstream_calls == 0

    count = db_session.scalar(select(func.count()).select_from(MarketObservation))
    assert count == 0

    strict_service = MarketIngestionService(provider=composite, session=db_session, strict_ipo=True)
    with pytest.raises(PreIpoWindowError):
        strict_service.ingest_security_bars(
            spcx,
            datetime(2026, 6, 1, 0, 0, tzinfo=UTC),
            datetime(2026, 6, 11, 23, 59, tzinfo=UTC),
        )
    primary.close()
    fallback.close()


def test_spcx_ipo_date_boundary_truncates_and_filters_rogue_bars(db_session: Session) -> None:
    """验证跨 SPCX ipo_date 窗口自动截断至 2026-06-12，并过滤上游返回的上市前虚假行情。"""
    spcx = _create_security(
        db_session,
        ticker="SPCX",
        exchange="NASDAQ",
        ipo_date=date(2026, 6, 12),
    )
    rogue_pre_ipo_ms = int(datetime(2026, 6, 11, 16, 0, tzinfo=UTC).timestamp() * 1000)
    ipo_day_ms = int(datetime(2026, 6, 12, 16, 0, tzinfo=UTC).timestamp() * 1000)

    requested_paths: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requested_paths.append(request.url.path)
        return httpx.Response(
            200,
            json={
                "status": "OK",
                "results": [
                    {"t": rogue_pre_ipo_ms, "o": 10.0, "c": 10.5, "v": 1000},
                    {"t": ipo_day_ms, "o": 50.0, "c": 62.0, "v": 200000, "vw": 58.0},
                ],
            },
        )

    primary = PolygonMarketDataAdapter(api_key="k", transport=httpx.MockTransport(handler))
    fallback = FallbackMarketDataAdapter(transport=httpx.MockTransport(handler))
    composite = CompositeMarketDataProvider(primary=primary, fallback=fallback)

    service = MarketIngestionService(provider=composite, session=db_session)
    result = service.ingest_security_bars(
        spcx,
        datetime(2026, 6, 10, 0, 0, tzinfo=UTC),
        datetime(2026, 6, 15, 23, 59, tzinfo=UTC),
        interval="1d",
    )

    assert len(requested_paths) == 1
    assert "/range/1/day/2026-06-12/2026-06-15" in requested_paths[0]
    assert result.truncated_to_ipo is True
    assert result.rejected_pre_ipo_window is False
    assert result.bars_fetched == 1
    assert result.inserted == 1

    obs_rows = db_session.scalars(select(MarketObservation)).all()
    assert len(obs_rows) == 1
    assert obs_rows[0].close_price == pytest.approx(62.0)
    assert obs_rows[0].dollar_volume == pytest.approx(200000 * 58.0)

    # 纵深防御：即使上游自定义 Provider 忽略 start 参数强行返回上市前数据，Service 层仍必须拦截
    class _LeakyProvider:
        provider_name = "leaky"

        def fetch_bars(
            self,
            ticker: str,
            exchange: str,
            start: datetime,
            end: datetime,
            *,
            interval: str = "1d",
            include_extended_hours: bool = True,
        ) -> list[Any]:
            from app.providers.base import MarketQuoteBar

            return [
                MarketQuoteBar(
                    ticker=ticker,
                    exchange=exchange,
                    timestamp=datetime(2026, 6, 11, 16, 0, tzinfo=UTC),
                    close=10.5,
                    volume=1000,
                    dollar_volume=10500.0,
                    source_provider="leaky",
                )
            ]

        def fetch_fx_rate(self, base_currency: str, quote_currency: str, as_of: datetime) -> float:
            return 1.0

    leaky_service = MarketIngestionService(provider=_LeakyProvider(), session=db_session)
    leaky_res = leaky_service.ingest_security_bars(
        spcx,
        datetime(2026, 6, 10, 0, 0, tzinfo=UTC),
        datetime(2026, 6, 15, 23, 59, tzinfo=UTC),
    )
    assert leaky_res.rejected_pre_ipo_bars == 1
    assert leaky_res.bars_fetched == 0
    assert leaky_res.inserted == 0
    primary.close()
    fallback.close()


def test_market_observation_idempotent_upsert_and_krx_fx_conversion(db_session: Session) -> None:
    """验证 MarketObservation 幂等落库（重复写入不产生重复行，修正值触发更新）及 KRX 汇率折算。"""
    nvda = _create_security(db_session, ticker="NVDA", exchange="NASDAQ")
    sk_hynix = _create_security(db_session, ticker="000660.KS", exchange="KRX", currency="KRW")

    bar_ts_ms = int(datetime(2026, 6, 15, 20, 0, tzinfo=UTC).timestamp() * 1000)
    krx_ts = int(datetime(2026, 6, 15, 6, 0, tzinfo=UTC).timestamp())
    polygon_state: dict[str, Any] = {"close": 144.0, "volume": 100000, "vw": 143.0}

    def polygon_handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "status": "OK",
                "results": [
                    {
                        "t": bar_ts_ms,
                        "o": 141.0,
                        "h": 145.0,
                        "l": 140.0,
                        "c": polygon_state["close"],
                        "v": polygon_state["volume"],
                        "vw": polygon_state["vw"],
                    }
                ],
            },
        )

    def fallback_handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v8/finance/chart/000660.KS":
            return httpx.Response(
                200,
                json={
                    "bars": [
                        {
                            "timestamp": krx_ts,
                            "open": 220000.0,
                            "high": 225000.0,
                            "low": 219000.0,
                            "close": 224000.0,
                            "volume": 10000,
                            "currency": "KRW",
                        }
                    ]
                },
            )
        if request.url.path == "/v8/finance/chart/KRWUSD=X":
            return httpx.Response(200, json={"rate": 0.00075})
        return httpx.Response(404)

    primary = PolygonMarketDataAdapter(api_key="k", transport=httpx.MockTransport(polygon_handler))
    fallback = FallbackMarketDataAdapter(transport=httpx.MockTransport(fallback_handler))
    composite = CompositeMarketDataProvider(primary=primary, fallback=fallback)
    service = MarketIngestionService(provider=composite, session=db_session)

    start = datetime(2026, 6, 15, 0, 0, tzinfo=UTC)
    end = datetime(2026, 6, 15, 23, 59, tzinfo=UTC)

    # 1. 首次写入 NVDA
    r1 = service.ingest_security_bars(nvda, start, end, interval="1d")
    assert (r1.inserted, r1.updated, r1.skipped) == (1, 0, 0)

    # 2. 相同数据重复写入 -> 幂等跳过
    r2 = service.ingest_security_bars(nvda, start, end, interval="1d")
    assert (r2.inserted, r2.updated, r2.skipped) == (0, 0, 1)

    # 3. 修正数据再次写入 -> 原地更新，不新增行
    polygon_state["close"] = 144.5
    polygon_state["volume"] = 120000
    r3 = service.ingest_security_bars(nvda, start, end, interval="1d")
    assert (r3.inserted, r3.updated, r3.skipped) == (0, 1, 0)

    nvda_rows = db_session.scalars(
        select(MarketObservation).where(MarketObservation.security_id == nvda.id)
    ).all()
    assert len(nvda_rows) == 1
    assert nvda_rows[0].close_price == pytest.approx(144.5)
    assert nvda_rows[0].dollar_volume == pytest.approx(120000 * 143.0)

    # 4. KRX 写入并自动按 KRW/USD 汇率折算 dollar_volume
    r_krx = service.ingest_security_bars(sk_hynix, start, end, interval="1d")
    assert r_krx.inserted == 1
    assert r_krx.fx_rate_applied == pytest.approx(0.00075)
    krx_row = db_session.scalar(
        select(MarketObservation).where(MarketObservation.security_id == sk_hynix.id)
    )
    assert krx_row is not None
    assert krx_row.dollar_volume == pytest.approx(224000.0 * 10000 * 0.00075)
    primary.close()
    fallback.close()
