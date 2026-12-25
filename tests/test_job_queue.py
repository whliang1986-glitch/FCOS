"""Phase B-04 测试：美东交易日历、幂等入队、租约领取与超时回收、指数退避与永久失败流转。"""

from collections.abc import Generator
from datetime import UTC, date, datetime, timedelta

import pytest
from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import Session, sessionmaker

from app.scheduler import (
    US_EASTERN,
    enqueue_idempotent_job,
    get_market_window,
    is_afterhours,
    is_market_open,
    is_premarket,
    is_trading_day,
    next_trading_day,
)
from app.worker import (
    acquire_lease,
    complete_job,
    compute_backoff_seconds,
    fail_job,
    reclaim_expired_leases,
)
from domain.models.base import Base
from domain.models.governance import JobRun


@pytest.fixture()
def db_session() -> Generator[Session, None, None]:
    engine = create_engine("sqlite+pysqlite:///:memory:", future=True)
    Base.metadata.create_all(engine)
    session_local = sessionmaker(bind=engine, expire_on_commit=False)
    with session_local() as session:
        yield session


def test_xnys_trading_calendar_days_and_windows() -> None:
    # 2026-11-16 (周一) 为常规交易日
    assert is_trading_day(date(2026, 11, 16)) is True
    # 2026-11-14 (周六) 与 2026-11-26 (感恩节) 非交易日
    assert is_trading_day(date(2026, 11, 14)) is False
    assert is_trading_day(date(2026, 11, 26)) is False
    assert get_market_window(datetime(2026, 11, 26, 11, 0, tzinfo=US_EASTERN)) == "closed"

    # 常规交易日各时间窗口（美东时间）
    assert get_market_window(datetime(2026, 11, 16, 3, 59, tzinfo=US_EASTERN)) == "closed"
    premarket_dt = datetime(2026, 11, 16, 8, 30, tzinfo=US_EASTERN)
    assert get_market_window(premarket_dt) == "premarket"
    assert is_premarket(premarket_dt) is True
    assert is_market_open(premarket_dt) is False

    # UTC 14:30 == 美东 09:30（冬令时），刚开盘
    open_utc = datetime(2026, 11, 16, 14, 30, tzinfo=UTC)
    assert get_market_window(open_utc) == "regular"
    assert is_market_open(open_utc) is True

    afterhours_dt = datetime(2026, 11, 16, 16, 0, tzinfo=US_EASTERN)
    assert get_market_window(afterhours_dt) == "afterhours"
    assert is_afterhours(afterhours_dt) is True
    assert get_market_window(datetime(2026, 11, 16, 20, 0, tzinfo=US_EASTERN)) == "closed"

    # 感恩节次日 2026-11-27（半日市，13:00 ET 收盘）
    assert get_market_window(datetime(2026, 11, 27, 12, 30, tzinfo=US_EASTERN)) == "regular"
    assert get_market_window(datetime(2026, 11, 27, 13, 30, tzinfo=US_EASTERN)) == "afterhours"

    # 跨节假日寻找下一交易日
    assert next_trading_day(date(2026, 11, 25)) == date(2026, 11, 27)


def test_enqueue_idempotent_job_deduplicates(db_session: Session) -> None:
    job1, created1 = enqueue_idempotent_job(
        db_session,
        job_type="ingest_edgar",
        idempotency_key="2026-11-16:AAPL:10-Q",
        payload={"ticker": "AAPL"},
    )
    job2, created2 = enqueue_idempotent_job(
        db_session,
        job_type="ingest_edgar",
        idempotency_key="2026-11-16:AAPL:10-Q",
        payload={"ticker": "AAPL", "extra": 1},
    )
    job3, created3 = enqueue_idempotent_job(
        db_session,
        job_type="ingest_rss",
        idempotency_key="2026-11-16:AAPL:10-Q",
    )

    assert created1 is True
    assert created2 is False
    assert job2.id == job1.id
    assert job2.payload == {"ticker": "AAPL"}
    assert created3 is True
    assert job3.id != job1.id

    total = db_session.scalar(select(func.count()).select_from(JobRun))
    assert total == 2


def test_compute_backoff_seconds() -> None:
    assert compute_backoff_seconds(1, base_seconds=5.0, max_seconds=300.0) == 5.0
    assert compute_backoff_seconds(2, base_seconds=5.0, max_seconds=300.0) == 10.0
    assert compute_backoff_seconds(3, base_seconds=5.0, max_seconds=300.0) == 20.0
    assert compute_backoff_seconds(10, base_seconds=5.0, max_seconds=60.0) == 60.0


def test_lease_acquire_and_expired_reclaim(db_session: Session) -> None:
    t0 = datetime(2026, 11, 16, 15, 0, tzinfo=UTC)
    enqueue_idempotent_job(
        db_session,
        job_type="fetch_quotes",
        idempotency_key="batch-1",
        max_attempts=2,
    )

    leased = acquire_lease(db_session, worker_id="worker-a", lease_seconds=30, now=t0)
    assert leased is not None
    assert leased.status == "running"
    assert leased.lease_owner == "worker-a"
    assert leased.attempt_count == 1

    # 无其他就绪任务时返回 None
    assert acquire_lease(db_session, worker_id="worker-b", lease_seconds=30, now=t0) is None

    # 租约未过期不回收
    assert reclaim_expired_leases(db_session, now=t0 + timedelta(seconds=29)) == []

    # 租约过期后回收：attempt_count=1 < max_attempts=2 -> 重入队并设置退避时间
    reclaimed = reclaim_expired_leases(
        db_session,
        now=t0 + timedelta(seconds=31),
        base_backoff_seconds=10.0,
    )
    assert len(reclaimed) == 1
    assert reclaimed[0].status == "queued"
    assert reclaimed[0].lease_owner is None
    assert reclaimed[0].lease_until is None

    # 退避窗口内不可领取，到达 next_retry_at 后可被 worker-b 领取
    t_before_retry = t0 + timedelta(seconds=35)
    assert acquire_lease(db_session, worker_id="worker-b", now=t_before_retry) is None

    t_after_retry = t0 + timedelta(seconds=41)
    re_leased = acquire_lease(db_session, worker_id="worker-b", lease_seconds=30, now=t_after_retry)
    assert re_leased is not None
    assert re_leased.attempt_count == 2
    assert re_leased.lease_owner == "worker-b"

    # 第 2 次再次崩溃超时，达到 max_attempts=2 -> permanent_failed
    reclaimed_final = reclaim_expired_leases(
        db_session,
        now=t_after_retry + timedelta(seconds=31),
    )
    assert len(reclaimed_final) == 1
    assert reclaimed_final[0].status == "permanent_failed"
    assert reclaimed_final[0].next_retry_at is None


def test_fail_job_transitions_to_permanent_failed_and_complete_job(db_session: Session) -> None:
    t0 = datetime(2026, 11, 16, 16, 0, tzinfo=UTC)
    enqueue_idempotent_job(
        db_session,
        job_type="run_brief",
        idempotency_key="brief-2026-11-16",
        max_attempts=3,
    )
    enqueue_idempotent_job(
        db_session,
        job_type="run_brief",
        idempotency_key="brief-ok",
        max_attempts=3,
    )

    # 第 1 次领取并失败 -> 退避 5s
    job = acquire_lease(db_session, worker_id="w1", now=t0)
    assert job is not None
    assert job.idempotency_key == "brief-2026-11-16"
    with pytest.raises(ValueError):
        fail_job(db_session, job, error="wrong worker", worker_id="w2", now=t0)

    fail_job(db_session, job, error="timeout-1", worker_id="w1", now=t0, base_backoff_seconds=5.0)
    assert job.status == "queued"

    # 第 2 次领取（在 brief-ok 之前创建，但在 t0+5s 就绪）
    t1 = t0 + timedelta(seconds=5)
    job_ok = acquire_lease(db_session, worker_id="w1", now=t0)
    assert job_ok is not None
    assert job_ok.idempotency_key == "brief-ok"
    complete_job(db_session, job_ok, worker_id="w1")
    assert job_ok.status == "succeeded"
    assert job_ok.lease_owner is None

    # 继续处理 brief-2026-11-16 第 2、3 次失败直至 permanent_failed
    job = acquire_lease(db_session, worker_id="w1", now=t1)
    assert job is not None
    fail_job(db_session, job, error="timeout-2", worker_id="w1", now=t1, base_backoff_seconds=5.0)
    assert job.status == "queued"

    t2 = t1 + timedelta(seconds=10)
    job = acquire_lease(db_session, worker_id="w1", now=t2)
    assert job is not None
    assert job.attempt_count == 3
    fail_job(db_session, job, error="timeout-3", worker_id="w1", now=t2, base_backoff_seconds=5.0)
    assert job.status == "permanent_failed"
    assert job.next_retry_at is None
    assert job.last_error == "timeout-3"
