"""Phase D-01 测试：HTML/iXBRL 表格清洗、段落锚点快照、URL/UTC 标准化与阶段一粗去重。"""

from __future__ import annotations

from collections.abc import Iterator
from datetime import UTC, datetime, timedelta, timezone

import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session, sessionmaker

import domain.models.governance  # noqa: F401
import domain.models.ingestion  # noqa: F401
import domain.models.intelligence  # noqa: F401
import domain.models.market_forecast  # noqa: F401
import domain.models.universe  # noqa: F401
from domain.models.base import Base
from domain.models.ingestion import ItemSource, RawItem, Source
from domain.models.intelligence import NormalizedItem
from pipeline.dedup_stage1 import dedup_stage1_item, detect_wire_reprint
from pipeline.normalize import (
    build_anchored_snapshot,
    clean_html_to_paragraphs,
    normalize_raw_item,
    normalize_url,
    normalize_utc,
)


@pytest.fixture()
def db_session() -> Iterator[Session]:
    engine = create_engine("sqlite:///:memory:", future=True)
    Base.metadata.create_all(engine)
    session_factory = sessionmaker(bind=engine, autoflush=False, autocommit=False)
    with session_factory() as session:
        yield session
    engine.dispose()


def _create_source(session: Session, source_key: str) -> Source:
    source = Source(
        source_key=source_key,
        name=source_key,
        layer="L2",
        source_type="rss",
        is_enabled=True,
    )
    session.add(source)
    session.flush()
    return source


def _create_raw_item(
    session: Session,
    *,
    source_id: int,
    external_id: str,
    url: str | None,
    title: str,
    raw_text: str,
    content_type: str = "text/html",
    published_at: datetime | None = None,
) -> RawItem:
    now = datetime(2026, 11, 16, 15, 0, tzinfo=UTC)
    item = RawItem(
        source_id=source_id,
        external_id=external_id,
        url=url,
        title=title,
        content_type=content_type,
        content_hash=f"raw-{external_id}",
        raw_text=raw_text,
        raw_payload={},
        published_at=published_at or now,
        effective_at=published_at or now,
        observed_at=now,
    )
    session.add(item)
    session.flush()
    return item


def test_clean_html_and_ixbrl_tables_to_paragraphs() -> None:
    ixbrl_html = """
    <html xmlns:ix="http://www.xbrl.org/2013/inlineXBRL">
      <head><title>10-Q</title><style>.hidden{display:none}</style></head>
      <body>
        <ix:header>
          <ix:hidden>
            <ix:nonNumeric name="dei:EntityCentralIndexKey">0000320193</ix:nonNumeric>
          </ix:hidden>
          <ix:references><link:schemaRef href="aapl-20260930.xsd"/></ix:references>
        </ix:header>
        <div style="display:none">Hidden boilerplate</div>
        <script>console.log("ignore me");</script>
        <h2>Quarterly Financial Summary</h2>
        <p>Revenue reached <ix:nonFraction name="us-gaap:Revenues"
        unitRef="usd">94.9</ix:nonFraction> billion &amp; grew 6% YoY.</p>
        <table>
          <tr><th>Segment</th><th>Q4 FY26 ($B)</th></tr>
          <tr><td>iPhone</td><td>46.2</td></tr>
          <tr><td>Services</td><td>25.0</td></tr>
        </table>
        <ul>
          <li>Gross margin expanded to 46.2%.</li>
        </ul>
      </body>
    </html>
    """
    paragraphs = clean_html_to_paragraphs(ixbrl_html, content_type="application/xhtml+xml")

    assert len(paragraphs) == 4
    assert paragraphs[0] == "## Quarterly Financial Summary"
    assert paragraphs[1] == "Revenue reached 94.9 billion & grew 6% YoY."
    assert "| Segment | Q4 FY26 ($B) |" in paragraphs[2]
    assert "| --- | --- |" in paragraphs[2]
    assert "| iPhone | 46.2 |" in paragraphs[2]
    assert "| Services | 25.0 |" in paragraphs[2]
    assert paragraphs[3] == "- Gross margin expanded to 46.2%."
    joined = "\n".join(paragraphs)
    assert "0000320193" not in joined
    assert "Hidden boilerplate" not in joined
    assert "ignore me" not in joined


def test_build_anchored_snapshot_and_map() -> None:
    paragraphs = ["  First paragraph. ", "", "Second paragraph with $100M capex."]
    snapshot, anchor_map = build_anchored_snapshot(paragraphs)

    assert anchor_map == {
        "P001": "First paragraph.",
        "P002": "Second paragraph with $100M capex.",
    }
    assert snapshot == "[P001] First paragraph.\n\n[P002] Second paragraph with $100M capex."
    assert build_anchored_snapshot([]) == ("", {})


def test_normalize_url_and_utc() -> None:
    raw_url = (
        "HTTPS://News.Example.COM:443/markets/ai-capex/?utm_source=twitter"
        "&b=2&fbclid=xyz123&a=1&utm_medium=social#section-2"
    )
    assert normalize_url(raw_url) == "https://news.example.com/markets/ai-capex?a=1&b=2"
    assert normalize_url("http://example.com:80/") == "http://example.com/"
    assert normalize_url("  ") is None
    assert normalize_url(None) is None

    tz_plus8 = timezone(timedelta(hours=8))
    dt_local = datetime(2026, 11, 16, 20, 30, tzinfo=tz_plus8)
    assert normalize_utc(dt_local) == datetime(2026, 11, 16, 12, 30, tzinfo=UTC)
    assert normalize_utc(datetime(2026, 11, 16, 12, 30)) == datetime(
        2026, 11, 16, 12, 30, tzinfo=UTC
    )
    assert normalize_utc("2026-11-16T12:30:00Z") == datetime(2026, 11, 16, 12, 30, tzinfo=UTC)
    assert normalize_utc("Mon, 16 Nov 2026 12:30:00 GMT") == datetime(
        2026, 11, 16, 12, 30, tzinfo=UTC
    )


def test_normalize_raw_item_persists_normalized_item(db_session: Session) -> None:
    source = _create_source(db_session, "rss_zh")
    raw_item = _create_raw_item(
        db_session,
        source_id=source.id,
        external_id="zh-001",
        url="https://example.com/zh/1?utm_campaign=daily",
        title="台积电扩大 CoWoS 产能",
        raw_text="<p>台积电宣布明年继续扩大 CoWoS 先进封装产能。</p><p>预计资本开支维持高位。</p>",
    )

    norm1 = normalize_raw_item(db_session, raw_item)
    norm2 = normalize_raw_item(db_session, raw_item)

    assert norm1.id == norm2.id
    assert norm1.language == "zh"
    assert norm1.markdown_snapshot == (
        "[P001] 台积电宣布明年继续扩大 CoWoS 先进封装产能。\n\n"
        "[P002] 预计资本开支维持高位。"
    )
    assert norm1.anchor_offsets == {
        "P001": "台积电宣布明年继续扩大 CoWoS 先进封装产能。",
        "P002": "预计资本开支维持高位。",
    }
    assert len(norm1.canonical_hash) == 64


def test_dedup_stage1_url_hash_and_wire_reprint(db_session: Session) -> None:
    src_reuters = _create_source(db_session, "reuters_feed")
    src_yahoo = _create_source(db_session, "yahoo_finance")
    src_msn = _create_source(db_session, "msn_money")
    src_sa = _create_source(db_session, "seeking_alpha")

    # 主条目（原始入库）
    raw_primary = _create_raw_item(
        db_session,
        source_id=src_reuters.id,
        external_id="r-1",
        url="https://Example.COM/markets/nvda-blackwell/?utm_source=rss",
        title="Nvidia ramps Blackwell shipments in Q4",
        raw_text=(
            "<p>Nvidia said Blackwell GPU shipments are accelerating across cloud providers.</p>"
        ),
    )
    res_primary = dedup_stage1_item(db_session, raw_primary)
    assert res_primary.is_duplicate is False
    assert res_primary.match_type is None
    assert res_primary.item_source.is_primary is True
    assert res_primary.item_source.external_url == raw_primary.url

    # 1. 规范 URL 精确匹配（不同追踪参数与大小写，保留原始 external_url）
    raw_url_dup = _create_raw_item(
        db_session,
        source_id=src_yahoo.id,
        external_id="y-1",
        url="https://example.com/markets/nvda-blackwell?fbclid=abc&utm_medium=social",
        title="Nvidia ramps Blackwell shipments",
        raw_text="<p>Different wrapper summary.</p>",
    )
    res_url_dup = dedup_stage1_item(db_session, raw_url_dup)
    assert res_url_dup.is_duplicate is True
    assert res_url_dup.match_type == "canonical_url"
    assert res_url_dup.canonical_normalized_item_id == res_primary.canonical_normalized_item_id
    assert res_url_dup.item_source.is_primary is False
    assert res_url_dup.item_source.external_url == raw_url_dup.url

    # 2. 规范正文 Hash 精确匹配（不同 URL、不同 HTML 标签空白，正文规范后一致）
    raw_hash_dup = _create_raw_item(
        db_session,
        source_id=src_msn.id,
        external_id="m-1",
        url="https://msn.example.com/en-us/money/nvda-blackwell",
        title="Nvidia Blackwell Update",
        raw_text=(
            "<div>  Nvidia said   Blackwell GPU shipments are accelerating "
            "across cloud providers. </div>"
        ),
    )
    res_hash_dup = dedup_stage1_item(db_session, raw_hash_dup)
    assert res_hash_dup.is_duplicate is True
    assert res_hash_dup.match_type == "canonical_hash"
    assert res_hash_dup.canonical_normalized_item_id == res_primary.canonical_normalized_item_id
    assert res_hash_dup.item_source.is_primary is False
    assert res_hash_dup.item_source.external_url == raw_hash_dup.url

    # 3. 常见通讯社转载特征识别（带 Reuters 电头与 Reporting by 尾注）
    raw_wire_dup = _create_raw_item(
        db_session,
        source_id=src_sa.id,
        external_id="sa-1",
        url="https://seekingalpha.example.com/news/nvda-reprint",
        title="Reuters: Nvidia ramps Blackwell shipments in Q4",
        raw_text=(
            "<p>SAN JOSE, Nov 16 (Reuters) - Nvidia said Blackwell GPU shipments are "
            "accelerating across cloud providers. Reporting by Jane Doe; Editing by John Smith.</p>"
        ),
    )
    wire_info = detect_wire_reprint(
        "SAN JOSE, Nov 16 (Reuters) - Nvidia said Blackwell GPU shipments are accelerating "
        "across cloud providers. Reporting by Jane Doe; Editing by John Smith."
    )
    assert wire_info.is_wire_reprint is True
    assert wire_info.wire_source == "reuters"

    res_wire_dup = dedup_stage1_item(db_session, raw_wire_dup)
    assert res_wire_dup.is_duplicate is True
    assert res_wire_dup.match_type == "wire_reprint"
    assert res_wire_dup.wire_source == "reuters"
    assert res_wire_dup.canonical_normalized_item_id == res_primary.canonical_normalized_item_id
    assert res_wire_dup.item_source.is_primary is False
    assert res_wire_dup.item_source.external_url == raw_wire_dup.url

    # 仅存在 1 条规范 NormalizedItem，但保留了全部 4 条 ItemSource 溯源链接
    norm_count = len(db_session.scalars(select(NormalizedItem)).all())
    sources = db_session.scalars(select(ItemSource).order_by(ItemSource.id.asc())).all()
    assert norm_count == 1
    assert len(sources) == 4
    assert {s.external_url for s in sources} == {
        raw_primary.url,
        raw_url_dup.url,
        raw_hash_dup.url,
        raw_wire_dup.url,
    }
