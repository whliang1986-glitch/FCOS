"""Phase C-03 离线测试：RSS 解析与健康降级、FRED 双时间字段、多供应商搜索适配器与幂等落库。"""

from __future__ import annotations

import json
from collections.abc import Iterator
from datetime import UTC, datetime

import httpx
import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session, sessionmaker

import domain.models.governance  # noqa: F401
import domain.models.ingestion  # noqa: F401
import domain.models.intelligence  # noqa: F401
import domain.models.market_forecast  # noqa: F401
import domain.models.universe  # noqa: F401
from app.providers.base import EconomicDataProvider, SearchProvider
from connectors.fred import FREDConnector
from connectors.rss import RSSConnector
from connectors.search_adapters import (
    BraveSearchAdapter,
    ExaSearchAdapter,
    SearchIngestionConnector,
    TavilySearchAdapter,
)
from domain.models.base import Base
from domain.models.ingestion import RawItem, Source, SourceHealth
from domain.models.market_forecast import EconomicRelease

_RSS2_XML = """<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
  <channel>
    <title>Semiconductor Wire</title>
    <item>
      <guid>rss-item-001</guid>
      <title>TSMC expands CoWoS capacity</title>
      <link>https://example.com/news/tsmc-cowos</link>
      <description>Short summary</description>
      <content:encoded><![CDATA[<p>Full CoWoS expansion details.</p>]]></content:encoded>
      <pubDate>Mon, 16 Nov 2026 14:30:00 GMT</pubDate>
      <category>semiconductor</category>
    </item>
    <item>
      <guid>rss-item-002</guid>
      <title>Grid transformer lead times lengthen</title>
      <link>https://example.com/news/grid-transformers</link>
      <description>Transformer backlog reaches 36 months.</description>
      <pubDate>Mon, 16 Nov 2026 12:00:00 GMT</pubDate>
    </item>
  </channel>
</rss>
"""

_ATOM_XML = """<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>AI Datacenter Feed</title>
  <entry>
    <id>urn:uuid:atom-001</id>
    <title>Hyperscaler capex guidance raised</title>
    <link rel="alternate" href="https://example.com/atom/capex-raised" />
    <link rel="self" href="https://example.com/atom/self" />
    <summary>Capex forecast up 25% YoY.</summary>
    <published>2026-11-16T10:00:00Z</published>
    <author><name>Analyst Desk</name></author>
  </entry>
</feed>
"""


@pytest.fixture()
def db_session() -> Iterator[Session]:
    engine = create_engine("sqlite:///:memory:", future=True)
    Base.metadata.create_all(engine)
    session_factory = sessionmaker(bind=engine, autoflush=False, autocommit=False)
    with session_factory() as session:
        yield session
    engine.dispose()


def _create_source(session: Session, source_key: str, layer: str, source_type: str) -> Source:
    source = Source(
        source_key=source_key,
        name=source_key,
        layer=layer,
        source_type=source_type,
        is_enabled=True,
    )
    session.add(source)
    session.flush()
    return source


def test_rss_connector_parses_rss2_and_atom_idempotently(db_session: Session) -> None:
    source_rss = _create_source(db_session, "rss_semi", "L2", "rss")
    source_atom = _create_source(db_session, "atom_dc", "L2", "rss")

    def handler(request: httpx.Request) -> httpx.Response:
        if str(request.url) == "https://feeds.example.com/rss2.xml":
            return httpx.Response(200, text=_RSS2_XML)
        if str(request.url) == "https://feeds.example.com/atom.xml":
            return httpx.Response(200, text=_ATOM_XML)
        return httpx.Response(404)

    connector = RSSConnector(transport=httpx.MockTransport(handler))
    now = datetime(2026, 11, 16, 15, 0, tzinfo=UTC)

    res1 = connector.ingest_feed(
        db_session,
        source_id=source_rss.id,
        feed_url="https://feeds.example.com/rss2.xml",
        now=now,
    )
    assert res1.ok is True
    assert res1.health_status == "healthy"
    assert res1.consecutive_failures == 0
    assert res1.fetched_count == 2
    assert res1.inserted_count == 2
    assert res1.skipped_count == 0

    # 重复拉取同一 RSS 源，应幂等跳过
    res1_dup = connector.ingest_feed(
        db_session,
        source_id=source_rss.id,
        feed_url="https://feeds.example.com/rss2.xml",
        now=now,
    )
    assert res1_dup.ok is True
    assert res1_dup.fetched_count == 2
    assert res1_dup.inserted_count == 0
    assert res1_dup.skipped_count == 2

    # 解析 Atom 源
    res_atom = connector.ingest_feed(
        db_session,
        source_id=source_atom.id,
        feed_url="https://feeds.example.com/atom.xml",
        now=now,
    )
    assert res_atom.ok is True
    assert res_atom.inserted_count == 1

    rss_items = db_session.scalars(
        select(RawItem).where(RawItem.source_id == source_rss.id).order_by(RawItem.external_id)
    ).all()
    assert len(rss_items) == 2
    assert rss_items[0].external_id == "rss-item-001"
    assert rss_items[0].raw_text == "<p>Full CoWoS expansion details.</p>"
    assert rss_items[0].published_at is not None

    atom_item = db_session.scalar(select(RawItem).where(RawItem.source_id == source_atom.id))
    assert atom_item is not None
    assert atom_item.url == "https://example.com/atom/capex-raised"
    assert atom_item.raw_text == "Capex forecast up 25% YoY."


def test_rss_connector_health_degrades_to_unhealthy_and_recovers(db_session: Session) -> None:
    source = _create_source(db_session, "rss_flaky", "L2", "rss")
    mode = {"fail": True}

    def handler(_request: httpx.Request) -> httpx.Response:
        if mode["fail"]:
            return httpx.Response(503, text="Service Unavailable")
        return httpx.Response(200, text=_ATOM_XML)

    connector = RSSConnector(transport=httpx.MockTransport(handler), unhealthy_threshold=3)
    url = "https://feeds.example.com/flaky.xml"

    r1 = connector.ingest_feed(db_session, source_id=source.id, feed_url=url)
    assert r1.ok is False
    assert r1.consecutive_failures == 1
    assert r1.health_status == "degraded"

    r2 = connector.ingest_feed(db_session, source_id=source.id, feed_url=url)
    assert r2.ok is False
    assert r2.consecutive_failures == 2
    assert r2.health_status == "degraded"

    r3 = connector.ingest_feed(db_session, source_id=source.id, feed_url=url)
    assert r3.ok is False
    assert r3.consecutive_failures == 3
    assert r3.health_status == "unhealthy"

    health = db_session.scalar(select(SourceHealth).where(SourceHealth.source_id == source.id))
    assert health is not None
    assert health.status == "unhealthy"
    assert health.consecutive_failures == 3
    assert health.last_error is not None

    # 恢复成功后重置健康状态
    mode["fail"] = False
    r4 = connector.ingest_feed(db_session, source_id=source.id, feed_url=url)
    assert r4.ok is True
    assert r4.health_status == "healthy"
    assert r4.consecutive_failures == 0
    assert r4.inserted_count == 1


def test_fred_connector_bitemporal_and_persistence(db_session: Session) -> None:
    captured_params: list[dict[str, str]] = []
    revision_mode = {"revised": False}

    def handler(request: httpx.Request) -> httpx.Response:
        captured_params.append(dict(request.url.params))
        val = "315.9" if revision_mode["revised"] else "315.2"
        rt_start = "2026-11-12" if revision_mode["revised"] else "2026-10-15"
        body = {
            "realtime_start": rt_start,
            "realtime_end": "9999-12-31",
            "units": "Index 1982-1984=100",
            "observations": [
                {
                    "realtime_start": rt_start,
                    "realtime_end": "9999-12-31",
                    "date": "2026-09-01",
                    "value": val,
                },
                {
                    "realtime_start": rt_start,
                    "realtime_end": "9999-12-31",
                    "date": "2026-10-01",
                    "value": ".",
                },
            ],
        }
        return httpx.Response(200, json=body)

    connector: EconomicDataProvider = FREDConnector(
        api_key="test-fred-key",
        transport=httpx.MockTransport(handler),
    )
    start = datetime(2026, 9, 1, tzinfo=UTC)
    end = datetime(2026, 10, 31, tzinfo=UTC)
    as_of = datetime(2026, 10, 20, tzinfo=UTC)

    points = connector.fetch_series("cpiaucsl", start, end, as_of=as_of)
    assert len(points) == 1
    assert points[0].series_id == "CPIAUCSL"
    assert points[0].observation_date == datetime(2026, 9, 1, tzinfo=UTC)
    assert points[0].realtime_start == datetime(2026, 10, 15, tzinfo=UTC)
    assert points[0].value == 315.2
    assert points[0].unit == "Index 1982-1984=100"
    assert points[0].source_provider == "fred"
    assert captured_params[0]["realtime_start"] == "2026-10-20"
    assert captured_params[0]["realtime_end"] == "2026-10-20"

    # 持久化至 EconomicRelease 并验证幂等与修正追加
    fred_conn = FREDConnector(api_key="test-fred-key", transport=httpx.MockTransport(handler))
    t1 = datetime(2026, 10, 16, 12, 0, tzinfo=UTC)
    res1 = fred_conn.ingest_series(
        db_session,
        series_id="CPIAUCSL",
        start=start,
        end=end,
        indicator_name="US CPI All Urban",
        now=t1,
    )
    assert res1.fetched_count == 1
    assert res1.inserted_count == 1
    assert res1.skipped_count == 0

    # 同一发布幂等跳过
    res1_dup = fred_conn.ingest_series(
        db_session,
        series_id="CPIAUCSL",
        start=start,
        end=end,
        now=datetime(2026, 10, 17, 12, 0, tzinfo=UTC),
    )
    assert res1_dup.inserted_count == 0
    assert res1_dup.skipped_count == 1

    # 数据修正时允许保留历史版本
    revision_mode["revised"] = True
    t2 = datetime(2026, 11, 13, 12, 0, tzinfo=UTC)
    res2 = fred_conn.ingest_series(
        db_session,
        series_id="CPIAUCSL",
        start=start,
        end=end,
        now=t2,
    )
    assert res2.inserted_count == 1

    releases = db_session.scalars(
        select(EconomicRelease)
        .where(EconomicRelease.series_id == "CPIAUCSL")
        .order_by(EconomicRelease.observed_at.asc())
    ).all()
    assert len(releases) == 2
    assert releases[0].actual_value == 315.2
    assert releases[1].actual_value == 315.9


def test_search_adapters_protocol_and_idempotent_budget_ingest(db_session: Session) -> None:
    def tavily_handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8"))
        assert body["api_key"] == "tv-key"
        return httpx.Response(
            200,
            json={
                "results": [
                    {
                        "url": "https://news.example.com/a1",
                        "title": "HBM4 supply tightens",
                        "content": "Memory makers allocate wafers.",
                        "raw_content": "Full text about HBM4.",
                        "published_date": "2026-11-16T08:00:00Z",
                    },
                    {
                        "url": "https://news.example.com/a2",
                        "title": "Duplicate or second result",
                        "content": "Second item.",
                        "published_date": "2026-11-16T09:00:00Z",
                    },
                ]
            },
        )

    def exa_handler(request: httpx.Request) -> httpx.Response:
        assert request.headers.get("x-api-key") == "exa-key"
        return httpx.Response(
            200,
            json={
                "results": [
                    {
                        "url": "https://research.example.com/e1",
                        "title": "SMR grid interconnection",
                        "text": "Utility signs nuclear PPA.",
                        "highlights": ["Utility signs nuclear PPA."],
                        "publishedDate": "2026-11-15T18:00:00Z",
                    }
                ]
            },
        )

    def brave_handler(request: httpx.Request) -> httpx.Response:
        assert request.headers.get("X-Subscription-Token") == "brave-key"
        assert request.url.params.get("freshness") == "pd"
        return httpx.Response(
            200,
            json={
                "web": {
                    "results": [
                        {
                            "url": "https://wire.example.com/b1",
                            "title": "Substation transformer shortage",
                            "description": "Lead times extend further.",
                            "page_age": "2026-11-16T06:00:00Z",
                        }
                    ]
                }
            },
        )

    tavily: SearchProvider = TavilySearchAdapter(
        api_key="tv-key", transport=httpx.MockTransport(tavily_handler)
    )
    exa: SearchProvider = ExaSearchAdapter(
        api_key="exa-key", transport=httpx.MockTransport(exa_handler)
    )
    brave: SearchProvider = BraveSearchAdapter(
        api_key="brave-key", transport=httpx.MockTransport(brave_handler)
    )

    tv_items = tavily.search("HBM4", recency_hours=24, max_results=5)
    exa_items = exa.search("nuclear SMR", recency_hours=48, max_results=5)
    brave_items = brave.search("transformer", recency_hours=12, max_results=5)

    assert len(tv_items) == 2
    assert tv_items[0].source_domain == "news.example.com"
    assert tv_items[0].raw_content == "Full text about HBM4."

    assert len(exa_items) == 1
    assert exa_items[0].source_domain == "research.example.com"
    assert exa_items[0].snippet == "Utility signs nuclear PPA."

    assert len(brave_items) == 1
    assert brave_items[0].source_domain == "wire.example.com"

    # 测试预算条数上限与幂等落库
    source = _create_source(db_session, "tavily_t1", "L3", "search")
    connector = SearchIngestionConnector(tavily, max_items_per_run=3)
    now = datetime(2026, 11, 16, 16, 0, tzinfo=UTC)

    # 3 个 query 每个返回 2 条，但预算上限为 3，且第 2 次查询会返回相同 URL（被去重）
    ingest_res = connector.ingest_queries(
        db_session,
        source_id=source.id,
        queries=["HBM4", "CoWoS", "EUV"],
        per_query_limit=2,
        now=now,
    )
    assert ingest_res.budget_limit == 3
    assert ingest_res.fetched_count == 3
    assert ingest_res.inserted_count == 2
    assert ingest_res.skipped_count == 1

    # 再次运行相同查询应全部幂等跳过
    ingest_res_2 = connector.ingest_queries(
        db_session,
        source_id=source.id,
        queries=["HBM4"],
        per_query_limit=2,
        now=now,
    )
    assert ingest_res_2.inserted_count == 0
    assert ingest_res_2.skipped_count == 2

    stored = db_session.scalars(select(RawItem).where(RawItem.source_id == source.id)).all()
    assert len(stored) == 2
