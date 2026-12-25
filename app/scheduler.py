"""美东交易日历（XNYS）调度判断与幂等任务入队。"""

from datetime import UTC, date, datetime, time, timedelta
from functools import lru_cache
from typing import Any, Literal, Protocol, cast
from zoneinfo import ZoneInfo

import exchange_calendars as xcals  # type: ignore[import-untyped]
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from domain.models.governance import JobRun

US_EASTERN = ZoneInfo("America/New_York")
MarketWindow = Literal["premarket", "regular", "afterhours", "closed"]

_PREMARKET_START = time(4, 0)
_AFTERHOURS_END = time(20, 0)


class _TimestampLike(Protocol):
    def to_pydatetime(self) -> datetime: ...


class _ExchangeCalendar(Protocol):
    def is_session(self, session_label: object) -> bool: ...
    def session_open(self, session_label: object) -> _TimestampLike: ...
    def session_close(self, session_label: object) -> _TimestampLike: ...


@lru_cache(maxsize=1)
def get_xnys_calendar() -> _ExchangeCalendar:
    """获取缓存的纽交所（XNYS）交易日历实例。"""
    return cast(_ExchangeCalendar, xcals.get_calendar("XNYS"))


def to_eastern(dt: datetime) -> datetime:
    """将 datetime 转换为美东时间（America/New_York）；naive datetime 默认按 UTC 处理。"""
    aware = dt.replace(tzinfo=UTC) if dt.tzinfo is None else dt
    return aware.astimezone(US_EASTERN)


def _to_eastern_date(value: date | datetime) -> date:
    if isinstance(value, datetime):
        return to_eastern(value).date()
    return value


def is_trading_day(value: date | datetime) -> bool:
    """判断给定日期或时间在美东时间下是否为 XNYS 交易日。"""
    cal = get_xnys_calendar()
    session_date = _to_eastern_date(value)
    return bool(cal.is_session(session_date))


def get_session_bounds(session_date: date) -> tuple[datetime, datetime] | None:
    """返回指定交易日的美东常规开盘与收盘时间；非交易日返回 None。"""
    cal = get_xnys_calendar()
    if not bool(cal.is_session(session_date)):
        return None
    open_ts = cal.session_open(session_date).to_pydatetime().astimezone(US_EASTERN)
    close_ts = cal.session_close(session_date).to_pydatetime().astimezone(US_EASTERN)
    return open_ts, close_ts


def get_market_window(dt: datetime) -> MarketWindow:
    """判断给定时刻所处的美东市场交易窗口（盘前/常规开盘/盘后/休市）。"""
    dt_et = to_eastern(dt)
    bounds = get_session_bounds(dt_et.date())
    if bounds is None:
        return "closed"

    session_open_et, session_close_et = bounds
    premarket_start_et = datetime.combine(dt_et.date(), _PREMARKET_START, tzinfo=US_EASTERN)
    afterhours_end_et = datetime.combine(dt_et.date(), _AFTERHOURS_END, tzinfo=US_EASTERN)

    if premarket_start_et <= dt_et < session_open_et:
        return "premarket"
    if session_open_et <= dt_et < session_close_et:
        return "regular"
    if session_close_et <= dt_et < afterhours_end_et:
        return "afterhours"
    return "closed"


def is_market_open(dt: datetime) -> bool:
    """判断给定时刻是否处于常规开盘窗口（含半日市提前收盘处理）。"""
    return get_market_window(dt) == "regular"


def is_premarket(dt: datetime) -> bool:
    """判断给定时刻是否处于盘前窗口（04:00 ET 至常规开盘前）。"""
    return get_market_window(dt) == "premarket"


def is_afterhours(dt: datetime) -> bool:
    """判断给定时刻是否处于盘后窗口（常规收盘至 20:00 ET 前）。"""
    return get_market_window(dt) == "afterhours"


def next_trading_day(value: date | datetime) -> date:
    """返回给定日期/时间之后的下一个 XNYS 交易日（美东日期）。"""
    cal = get_xnys_calendar()
    cursor = _to_eastern_date(value) + timedelta(days=1)
    while not bool(cal.is_session(cursor)):
        cursor += timedelta(days=1)
    return cursor


def enqueue_idempotent_job(
    session: Session,
    *,
    job_type: str,
    idempotency_key: str,
    payload: dict[str, Any] | None = None,
    max_attempts: int = 3,
) -> tuple[JobRun, bool]:
    """按 (job_type, idempotency_key) 幂等入队。

    Returns:
        (job_run, created): 若为新入队任务则 created=True；
            若已存在同键任务则返回已有记录且 created=False。
    """
    if not job_type.strip():
        raise ValueError("job_type must not be empty")
    if not idempotency_key.strip():
        raise ValueError("idempotency_key must not be empty")
    if max_attempts < 1:
        raise ValueError("max_attempts must be >= 1")

    stmt = select(JobRun).where(
        JobRun.job_type == job_type,
        JobRun.idempotency_key == idempotency_key,
    )
    existing = session.scalar(stmt)
    if existing is not None:
        return existing, False

    job = JobRun(
        job_type=job_type,
        idempotency_key=idempotency_key,
        status="queued",
        payload=dict(payload) if payload is not None else {},
        attempt_count=0,
        max_attempts=max_attempts,
    )
    try:
        with session.begin_nested():
            session.add(job)
            session.flush()
    except IntegrityError:
        concurrent_existing = session.scalar(stmt)
        if concurrent_existing is None:
            raise
        return concurrent_existing, False

    return job, True
