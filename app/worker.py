"""任务队列 Worker：租约领取、崩溃超时回收、指数退避重试与永久失败流转。"""

from collections.abc import Sequence
from datetime import UTC, datetime, timedelta

from sqlalchemy import or_, select
from sqlalchemy.orm import Session

from domain.models.governance import JobRun


def _ensure_utc(dt: datetime | None) -> datetime:
    if dt is None:
        return datetime.now(UTC)
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


def compute_backoff_seconds(
    attempt: int,
    *,
    base_seconds: float = 5.0,
    max_seconds: float = 300.0,
) -> float:
    """计算第 attempt 次尝试失败后的指数退避等待秒数。"""
    if base_seconds <= 0:
        raise ValueError("base_seconds must be > 0")
    if max_seconds <= 0:
        raise ValueError("max_seconds must be > 0")

    exponent = max(0, attempt - 1)
    delay = base_seconds * float(2**exponent)
    return min(max_seconds, delay)


def acquire_lease(
    session: Session,
    *,
    worker_id: str,
    lease_seconds: int = 60,
    job_types: Sequence[str] | None = None,
    now: datetime | None = None,
) -> JobRun | None:
    """领取一个就绪任务并授予租约。

    仅领取 status='queued' 且 (next_retry_at IS NULL 或 next_retry_at <= now) 的任务；
    在支持行锁的数据库（如 PostgreSQL）上使用 FOR UPDATE SKIP LOCKED 防止并发抢占。
    """
    if not worker_id.strip():
        raise ValueError("worker_id must not be empty")
    if lease_seconds < 1:
        raise ValueError("lease_seconds must be >= 1")
    if job_types is not None and len(job_types) == 0:
        return None

    current_time = _ensure_utc(now)
    stmt = (
        select(JobRun)
        .where(
            JobRun.status == "queued",
            or_(JobRun.next_retry_at.is_(None), JobRun.next_retry_at <= current_time),
        )
        .order_by(JobRun.created_at.asc(), JobRun.id.asc())
        .limit(1)
    )
    if job_types is not None:
        stmt = stmt.where(JobRun.job_type.in_(job_types))

    bind = session.get_bind()
    if bind.dialect.name != "sqlite":
        stmt = stmt.with_for_update(skip_locked=True)
        job = session.scalar(stmt)
        if job is None:
            return None
        job.status = "running"
        job.lease_owner = worker_id
        job.lease_until = current_time + timedelta(seconds=lease_seconds)
        job.attempt_count += 1
        session.flush()
        return job

    # SQLite 无 FOR UPDATE SKIP LOCKED：采用原子乐观 CAS（WHERE status='queued'）防多 worker 双租约
    from sqlalchemy import update

    for _ in range(5):
        cand_stmt = (
            select(JobRun.id)
            .where(
                JobRun.status == "queued",
                or_(JobRun.next_retry_at.is_(None), JobRun.next_retry_at <= current_time),
            )
            .order_by(JobRun.created_at.asc(), JobRun.id.asc())
            .limit(1)
        )
        if job_types is not None:
            cand_stmt = cand_stmt.where(JobRun.job_type.in_(job_types))
        candidate_id = session.scalar(cand_stmt)
        if candidate_id is None:
            return None
        res = session.execute(
            update(JobRun)
            .where(JobRun.id == candidate_id, JobRun.status == "queued")
            .values(
                status="running",
                lease_owner=worker_id,
                lease_until=current_time + timedelta(seconds=lease_seconds),
                attempt_count=JobRun.attempt_count + 1,
            )
        )
        if getattr(res, "rowcount", 0) == 1:
            session.flush()
            return session.get(JobRun, candidate_id)
    return None


def reclaim_expired_leases(
    session: Session,
    *,
    now: datetime | None = None,
    base_backoff_seconds: float = 5.0,
    max_backoff_seconds: float = 300.0,
) -> list[JobRun]:
    """回收租约已过期的 running 任务：未达最大重试次数则退避重入队，否则转 permanent_failed。"""
    current_time = _ensure_utc(now)
    stmt = (
        select(JobRun)
        .where(
            JobRun.status == "running",
            JobRun.lease_until.is_not(None),
            JobRun.lease_until <= current_time,
        )
        .order_by(JobRun.lease_until.asc(), JobRun.id.asc())
    )
    expired_jobs = list(session.scalars(stmt).all())

    for job in expired_jobs:
        previous_owner = job.lease_owner or "unknown"
        job.lease_owner = None
        job.lease_until = None
        if job.attempt_count >= job.max_attempts:
            job.status = "permanent_failed"
            job.next_retry_at = None
            job.last_error = (
                f"lease expired (owner={previous_owner}); "
                f"max attempts ({job.max_attempts}) reached"
            )
        else:
            backoff = compute_backoff_seconds(
                job.attempt_count,
                base_seconds=base_backoff_seconds,
                max_seconds=max_backoff_seconds,
            )
            job.status = "queued"
            job.next_retry_at = current_time + timedelta(seconds=backoff)
            job.last_error = (
                f"lease expired (owner={previous_owner}); scheduled retry in {backoff:.1f}s"
            )

    session.flush()
    return expired_jobs


def complete_job(
    session: Session,
    job: JobRun,
    *,
    worker_id: str | None = None,
) -> JobRun:
    """将运行中的任务标记为 succeeded 并释放租约。"""
    if worker_id is not None and job.lease_owner != worker_id:
        raise ValueError(
            f"worker {worker_id!r} does not own lease for job {job.id} "
            f"(owner={job.lease_owner!r})"
        )

    job.status = "succeeded"
    job.lease_owner = None
    job.lease_until = None
    job.next_retry_at = None
    session.flush()
    return job


def fail_job(
    session: Session,
    job: JobRun,
    *,
    error: str,
    worker_id: str | None = None,
    now: datetime | None = None,
    base_backoff_seconds: float = 5.0,
    max_backoff_seconds: float = 300.0,
) -> JobRun:
    """记录任务失败：未达 max_attempts 则按指数退避重入队，否则转 permanent_failed。"""
    if worker_id is not None and job.lease_owner != worker_id:
        raise ValueError(
            f"worker {worker_id!r} does not own lease for job {job.id} "
            f"(owner={job.lease_owner!r})"
        )

    current_time = _ensure_utc(now)
    job.lease_owner = None
    job.lease_until = None
    job.last_error = error

    if job.attempt_count >= job.max_attempts:
        job.status = "permanent_failed"
        job.next_retry_at = None
    else:
        backoff = compute_backoff_seconds(
            job.attempt_count,
            base_seconds=base_backoff_seconds,
            max_seconds=max_backoff_seconds,
        )
        job.status = "queued"
        job.next_retry_at = current_time + timedelta(seconds=backoff)

    session.flush()
    return job
