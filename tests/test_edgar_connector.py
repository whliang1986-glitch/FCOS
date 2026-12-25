"""Phase C-02 测试：L1 SEC EDGAR 连接器（限频、User-Agent、增量游标与幂等入库）。"""

from __future__ import annotations

import json
from collections.abc import Generator
from pathlib import Path
from typing import Any

import httpx
import pytest
from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import Session, sessionmaker

import domain.models.governance  # noqa: F401
import domain.models.ingestion  # noqa: F401
import domain.models.intelligence  # noqa: F401
import domain.models.market_forecast  # noqa: F401
import domain.models.universe  # noqa: F401
from app.settings import settings
from connectors.edgar import (
    MAX_RATE_LIMIT_RPS,
    SUPPORTED_FORMS,
    EdgarConnector,
    TokenBucketRateLimiter,
    normalize_cik,
)
from domain.models.base import Base
from domain.models.ingestion import RawItem, Source, SourceCursor

FIXTURE_PATH = Path(__file__).parent / "fixtures" / "edgar_sample.json"


def _load_sample_payload() -> dict[str, Any]:
    data = json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))
    assert isinstance(data, dict)
    return data


@pytest.fixture()
def db_session() -> Generator[Session, None, None]:
    engine = create_engine("sqlite+pysqlite:///:memory:", future=True)
    Base.metadata.create_all(engine)
    session_local = sessionmaker(bind=engine, expire_on_commit=False)
    with session_local() as session:
        yield session
    engine.dispose()


def test_rate_limit_configuration_and_token_bucket() -> None:
    # 超过 8 req/s 或非正数必须拒绝
    with pytest.raises(ValueError):
        EdgarConnector(rate_limit_rps=8.1)
    with pytest.raises(ValueError):
        EdgarConnector(rate_limit_rps=0.0)
    with pytest.raises(ValueError):
        EdgarConnector(user_agent="   ")

    now = [100.0]
    sleeps: list[float] = []

    def fake_clock() -> float:
        return now[0]

    def fake_sleep(seconds: float) -> None:
        sleeps.append(seconds)
        now[0] += seconds

    limiter = TokenBucketRateLimiter(
        rate=MAX_RATE_LIMIT_RPS,
        capacity=1.0,
        clock=fake_clock,
        sleeper=fake_sleep,
    )
    assert limiter.rate == 8.0
    assert limiter.min_interval_seconds == pytest.approx(0.125)

    # 第 1 次立即放行，第 2、3 次在无时间推进时各等待 0.125s
    assert limiter.acquire() == 0.0
    wait_2 = limiter.acquire()
    wait_3 = limiter.acquire()
    assert wait_2 == pytest.approx(0.125)
    assert wait_3 == pytest.approx(0.125)
    assert sleeps == [pytest.approx(0.125), pytest.approx(0.125)]


def test_user_agent_header_and_submissions_parsing() -> None:
    sample = _load_sample_payload()
    captured_headers: list[dict[str, str]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured_headers.append(dict(request.headers))
        assert request.url.path == "/submissions/CIK0000320193.json"
        return httpx.Response(200, json=sample)

    transport = httpx.MockTransport(handler)
    with EdgarConnector(transport=transport) as connector:
        assert connector.rate_limiter.rate <= 8.0
        payload = connector.fetch_submissions("320193")
        filings = connector.parse_submissions(payload)

    assert len(captured_headers) == 1
    assert captured_headers[0].get("user-agent") == settings.sec_edgar_user_agent

    # 8 条样本中 S-8 被过滤，其余 7 种受支持表单全部保留
    forms = {f.form for f in filings}
    assert forms == set(SUPPORTED_FORMS)
    assert len(filings) == 7

    form_10k = next(f for f in filings if f.form == "10-K")
    assert form_10k.cik == "0000320193"
    assert form_10k.accession_number == "0000320193-26-000106"
    assert form_10k.url == (
        "https://www.sec.gov/Archives/edgar/data/320193/000032019326000106/aapl-20260926.htm"
    )
    assert len(form_10k.content_hash) == 64


def test_incremental_cursor_and_idempotent_raw_item_writes(db_session: Session) -> None:
    sample = _load_sample_payload()

    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=sample)

    transport = httpx.MockTransport(handler)
    with EdgarConnector(transport=transport, sleeper=lambda _s: None) as connector:
        # 1. 首次全量同步：写入 7 条受支持申报记录，建立 SourceCursor
        first = connector.sync_cik(db_session, "0000320193")
        db_session.commit()

        assert first.fetched_total == 8
        assert first.matched_forms == 7
        assert first.after_cursor == 7
        assert first.inserted == 7
        assert first.updated == 0
        assert first.skipped_duplicate == 0
        assert first.cursor_value == "2026-11-12T21:15:00+00:00"

        row_count_after_first = db_session.scalar(select(func.count()).select_from(RawItem))
        assert row_count_after_first == 7

        # 2. 相同数据重跑：游标拦截增量，行数不增加
        second = connector.sync_cik(db_session, 320193)
        db_session.commit()

        assert second.after_cursor == 0
        assert second.inserted == 0
        assert second.updated == 0
        assert second.skipped_duplicate == 0
        assert db_session.scalar(select(func.count()).select_from(RawItem)) == 7

        # 3. 忽略游标重跑：由 (source_id, external_id) + content_hash 幂等去重，行数仍不增加
        replay = connector.sync_cik(db_session, "320193", ignore_cursor=True)
        db_session.commit()

        assert replay.after_cursor == 7
        assert replay.inserted == 0
        assert replay.updated == 0
        assert replay.skipped_duplicate == 7
        assert db_session.scalar(select(func.count()).select_from(RawItem)) == 7


def test_partial_cursor_and_content_hash_update(db_session: Session) -> None:
    sample = _load_sample_payload()
    current_payload = dict(sample)

    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=current_payload)

    transport = httpx.MockTransport(handler)
    with EdgarConnector(transport=transport, sleeper=lambda _s: None) as connector:
        source = connector.ensure_source(db_session)
        cik10 = normalize_cik("320193")
        # 预设历史游标为 2026-10-01，仅应拉取 8-K (10-20)、10-K (11-02)、4 (11-12)
        db_session.add(
            SourceCursor(
                source_id=source.id,
                cursor_key=f"edgar:cik:{cik10}",
                cursor_value="2026-10-01T00:00:00+00:00",
            )
        )
        db_session.commit()

        res = connector.sync_cik(db_session, cik10, source=source)
        db_session.commit()

        assert res.after_cursor == 3
        assert res.inserted == 3
        assert db_session.scalar(select(func.count()).select_from(RawItem)) == 3

        # 模拟同一 accessionNumber 元数据变更（content_hash 变化），ignore_cursor 重跑应触发原地更新
        modified = json.loads(json.dumps(sample))
        modified["filings"]["recent"]["primaryDocDescription"][2] = "10-K AMENDED META"
        current_payload = modified

        updated_res = connector.sync_cik(db_session, cik10, source=source, ignore_cursor=True)
        db_session.commit()

        assert updated_res.inserted == 4  # 其余 4 条早于 2026-10-01 的记录首次入库
        assert updated_res.updated == 1  # 10-K 因 content_hash 变化被更新
        assert updated_res.skipped_duplicate == 2  # 8-K 与 Form 4 哈希未变
        assert db_session.scalar(select(func.count()).select_from(RawItem)) == 7

        stored_source = db_session.scalar(select(Source).where(Source.source_key == "sec_edgar"))
        assert stored_source is not None
        assert stored_source.layer == "L1"
