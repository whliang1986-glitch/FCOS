"""Phase G-03 跨平台（Windows/macOS）备份、恢复校验与故障演练工具。

提供三类核心能力：
1. 逻辑快照导出/恢复：基于 SQLAlchemy Metadata 拓扑顺序生成确定性 JSON 快照（兼容 SQLite 与
   Postgres），以及基于标准库 `sqlite3.Connection.backup()` 的跨平台 SQLite 在线快照。
2. Postgres `pg_dump` 跨平台命令封装：统一 DSN 规范化、可执行文件定位与非 shell 安全调用。
3. 恢复完整性校验 `verify_restore_integrity(session)`：校验全部核心表存在性与行数、外键完整性
   （含 SQLite `PRAGMA foreign_key_check` 与全方言通用 `LEFT JOIN` 孤儿外键检查）及历史
   `Prediction` 只读可读性。
"""

from __future__ import annotations

import hashlib
import json
import platform
import shutil
import sqlite3
import subprocess
from collections.abc import Callable, Sequence
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel, Field
from sqlalchemy import Date, DateTime, Engine, Table, func, inspect, select, text
from sqlalchemy.orm import Session

# 确保全部 33 张领域 ORM 表均注册到 Base.metadata
import domain.models.governance  # noqa: F401
import domain.models.ingestion  # noqa: F401
import domain.models.intelligence  # noqa: F401
import domain.models.market_forecast  # noqa: F401
import domain.models.universe  # noqa: F401
from domain.models.base import Base
from domain.models.market_forecast import Evaluation, Outcome, Prediction, PredictionRevision

_PG_FORMAT_FLAGS: dict[str, str] = {
    "custom": "-Fc",
    "plain": "-Fp",
    "directory": "-Fd",
    "tar": "-Ft",
}


class BackupSnapshotManifest(BaseModel):
    """逻辑备份快照清单。"""

    format_version: str = "1.0"
    created_at: str
    platform: str
    dialect: str
    snapshot_path: str
    sha256: str
    total_rows: int
    table_counts: dict[str, int]
    tables_exported: list[str]
    metadata_extra: dict[str, Any] = Field(default_factory=dict)


class RestoreResult(BaseModel):
    """逻辑快照恢复结果。"""

    snapshot_path: str
    sha256: str
    restored_tables: list[str]
    table_counts: dict[str, int]
    total_rows: int


class PgDumpConfig(BaseModel):
    """Postgres `pg_dump` 跨平台执行配置。"""

    database_url: str
    output_path: Path
    format: Literal["custom", "plain", "directory", "tar"] = "custom"
    pg_dump_bin: str | None = None
    no_owner: bool = True
    no_privileges: bool = True
    compress: int | None = Field(default=None, ge=0, le=9)
    timeout_seconds: float = Field(default=300.0, gt=0)


class PgDumpResult(BaseModel):
    """`pg_dump` 执行结果。"""

    command: list[str]
    output_path: str
    returncode: int
    stdout: str
    stderr: str
    succeeded: bool


class IntegrityReport(BaseModel):
    """恢复后数据库完整性校验报告。"""

    passed: bool
    dialect: str
    checked_tables: int
    table_counts: dict[str, int]
    missing_tables: list[str]
    count_mismatches: dict[str, tuple[int, int]]
    fk_violations: list[str]
    prediction_count: int
    predictions_readable: bool
    sample_prediction_keys: list[str]
    errors: list[str]


def _serialize_value(value: Any) -> Any:
    """将数据库字段值序列化为 JSON 兼容类型。"""
    if isinstance(value, datetime):
        if value.tzinfo is None:
            return value.replace(tzinfo=UTC).isoformat()
        return value.isoformat()
    if isinstance(value, date):
        return value.isoformat()
    return value


def _deserialize_value(value: Any, col_type: Any) -> Any:
    """将 JSON 中的字段值还原为对应 SQLAlchemy 列所需的 Python 类型。"""
    if value is None:
        return None
    if isinstance(col_type, DateTime) and isinstance(value, str):
        parsed_dt = datetime.fromisoformat(value)
        if parsed_dt.tzinfo is None:
            parsed_dt = parsed_dt.replace(tzinfo=UTC)
        return parsed_dt
    if isinstance(col_type, Date) and not isinstance(col_type, DateTime) and isinstance(value, str):
        return date.fromisoformat(value)
    return value


def _compute_tables_sha256(tables_payload: dict[str, list[dict[str, Any]]]) -> str:
    """对导出表数据计算确定性 SHA-256 摘要。"""
    canonical = json.dumps(
        tables_payload,
        sort_keys=True,
        ensure_ascii=False,
        separators=(",", ":"),
    ).encode("utf-8")
    return hashlib.sha256(canonical).hexdigest()


def _order_rows_for_self_fk(
    table: Table,
    rows: list[dict[str, Any]],
) -> list[list[dict[str, Any]]]:
    """针对存在自引用外键的表按层级分批，确保父行先于子行插入。"""
    self_fks = [
        (fk.parent.name, fk.column.name)
        for fk in table.foreign_keys
        if fk.column.table.name == table.name
    ]
    if not self_fks or not rows:
        return [rows] if rows else []

    pk_cols = [col.name for col in table.primary_key.columns]
    if len(pk_cols) != 1:
        return [rows]

    pk_col = pk_cols[0]
    pending = list(rows)
    all_pks = {row[pk_col] for row in pending}
    inserted_pks: set[Any] = set()
    batches: list[list[dict[str, Any]]] = []

    while pending:
        ready: list[dict[str, Any]] = []
        deferred: list[dict[str, Any]] = []
        for row in pending:
            deps_satisfied = True
            for fk_col, _target_col in self_fks:
                parent_val = row.get(fk_col)
                if (
                    parent_val is not None
                    and parent_val in all_pks
                    and parent_val not in inserted_pks
                ):
                    deps_satisfied = False
                    break
            if deps_satisfied:
                ready.append(row)
            else:
                deferred.append(row)

        if not ready:
            # 存在环或孤立引用时退化为一次性插入，交由数据库约束校验
            batches.append(deferred)
            break

        batches.append(ready)
        for row in ready:
            inserted_pks.add(row[pk_col])
        pending = deferred

    return batches


def normalize_pg_dsn(database_url: str) -> str:
    """将 SQLAlchemy Postgres URL 规范化为 libpq / `pg_dump` 可识别的连接串。"""
    for prefix in (
        "postgresql+psycopg://",
        "postgresql+psycopg2://",
        "postgresql+asyncpg://",
        "postgres+psycopg://",
    ):
        if database_url.startswith(prefix):
            return "postgresql://" + database_url[len(prefix) :]
    if database_url.startswith("postgres://"):
        return "postgresql://" + database_url[len("postgres://") :]
    return database_url


def resolve_pg_dump_binary(pg_dump_bin: str | None = None) -> str:
    """跨平台定位 `pg_dump` 可执行文件路径（Windows / macOS）。"""
    if pg_dump_bin is not None:
        candidate = Path(pg_dump_bin)
        if candidate.is_file():
            return str(candidate)
        resolved_custom = shutil.which(pg_dump_bin)
        if resolved_custom is not None:
            return resolved_custom
        raise FileNotFoundError(
            f"Specified pg_dump binary not found: {pg_dump_bin}"
        )

    resolved = shutil.which("pg_dump")
    if resolved is None:
        raise FileNotFoundError(
            "pg_dump executable not found on PATH. "
            "Install PostgreSQL client tools (macOS: `brew install libpq`, "
            "Windows: PostgreSQL bin directory in PATH) or pass `pg_dump_bin`."
        )
    return resolved


def build_pg_dump_command(
    config: PgDumpConfig,
    *,
    binary_path: str | None = None,
) -> list[str]:
    """构建跨平台 `pg_dump` 参数列表（禁止 shell=True，安全处理含空格路径）。"""
    exe = binary_path if binary_path is not None else resolve_pg_dump_binary(config.pg_dump_bin)
    dsn = normalize_pg_dsn(config.database_url)
    cmd: list[str] = [
        exe,
        _PG_FORMAT_FLAGS[config.format],
        f"--dbname={dsn}",
        "-f",
        str(config.output_path),
    ]
    if config.no_owner:
        cmd.append("--no-owner")
    if config.no_privileges:
        cmd.append("--no-privileges")
    if config.compress is not None:
        cmd.extend(["-Z", str(config.compress)])
    return cmd


def run_pg_dump(
    config: PgDumpConfig,
    *,
    runner: Callable[..., subprocess.CompletedProcess[str]] | None = None,
) -> PgDumpResult:
    """执行 Postgres `pg_dump` 备份并返回结构化执行结果。"""
    config.output_path.parent.mkdir(parents=True, exist_ok=True)
    if runner is None:
        binary = resolve_pg_dump_binary(config.pg_dump_bin)
        exec_fn: Callable[..., subprocess.CompletedProcess[str]] = subprocess.run
    else:
        binary = config.pg_dump_bin or shutil.which("pg_dump") or "pg_dump"
        exec_fn = runner

    cmd = build_pg_dump_command(config, binary_path=binary)
    run_cmd = list(cmd)
    extra_env: dict[str, str] | None = None
    if runner is None:
        # 真实调用 pg_dump 时通过 PGPASSWORD 传递密码并剥离命令行明文密码，防进程列表泄露
        import os
        from urllib.parse import urlsplit, urlunsplit

        parsed = urlsplit(normalize_pg_dsn(config.database_url))
        if parsed.password:
            extra_env = dict(os.environ)
            extra_env["PGPASSWORD"] = parsed.password
            host_port = parsed.hostname or ""
            if parsed.port:
                host_port = f"{host_port}:{parsed.port}"
            netloc = f"{parsed.username}@{host_port}" if parsed.username else host_port
            clean_dsn = urlunsplit(
                (parsed.scheme, netloc, parsed.path, parsed.query, parsed.fragment)
            )
            run_cmd = [
                f"--dbname={clean_dsn}" if part.startswith("--dbname=") else part
                for part in cmd
            ]

    run_kwargs: dict[str, Any] = {
        "capture_output": True,
        "text": True,
        "check": False,
        "timeout": config.timeout_seconds,
    }
    if extra_env is not None:
        run_kwargs["env"] = extra_env
    proc = exec_fn(run_cmd, **run_kwargs)
    redacted_cmd = [
        "--dbname=[REDACTED]" if part.startswith("--dbname=") else part for part in run_cmd
    ]
    return PgDumpResult(
        command=redacted_cmd,
        output_path=str(config.output_path),
        returncode=proc.returncode,
        stdout=proc.stdout or "",
        stderr=proc.stderr or "",
        succeeded=proc.returncode == 0,
    )


def export_logical_snapshot(
    session: Session,
    output_path: Path | str,
    *,
    metadata_extra: dict[str, Any] | None = None,
) -> BackupSnapshotManifest:
    """按外键拓扑顺序导出全库逻辑 JSON 快照，并生成 SHA-256 校验清单。"""
    dest = Path(output_path)
    dest.parent.mkdir(parents=True, exist_ok=True)

    bind = session.get_bind()
    dialect_name = bind.dialect.name

    tables_payload: dict[str, list[dict[str, Any]]] = {}
    table_counts: dict[str, int] = {}
    tables_exported: list[str] = []
    total_rows = 0

    for table in Base.metadata.sorted_tables:
        pk_cols = list(table.primary_key.columns)
        stmt = select(table)
        if pk_cols:
            stmt = stmt.order_by(*pk_cols)
        result = session.execute(stmt)
        col_names = [col.name for col in table.columns]
        rows: list[dict[str, Any]] = []
        for mapping in result.mappings():
            row_dict = {col: _serialize_value(mapping[col]) for col in col_names}
            rows.append(row_dict)

        tables_payload[table.name] = rows
        row_count = len(rows)
        table_counts[table.name] = row_count
        tables_exported.append(table.name)
        total_rows += row_count

    sha256 = _compute_tables_sha256(tables_payload)
    manifest = BackupSnapshotManifest(
        created_at=datetime.now(UTC).isoformat(),
        platform=platform.system(),
        dialect=dialect_name,
        snapshot_path=str(dest),
        sha256=sha256,
        total_rows=total_rows,
        table_counts=table_counts,
        tables_exported=tables_exported,
        metadata_extra=metadata_extra or {},
    )

    document = {
        "manifest": manifest.model_dump(),
        "tables": tables_payload,
    }
    dest.write_text(
        json.dumps(document, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    return manifest


def export_sqlite_snapshot(source_engine: Engine, output_path: Path | str) -> Path:
    """使用标准库 `sqlite3.Connection.backup()` 导出跨平台 SQLite 一致性快照。"""
    if source_engine.dialect.name != "sqlite":
        raise ValueError(
            f"export_sqlite_snapshot requires sqlite engine, got {source_engine.dialect.name}"
        )

    dest = Path(output_path)
    dest.parent.mkdir(parents=True, exist_ok=True)

    raw_conn = source_engine.raw_connection()
    try:
        driver_conn = raw_conn.driver_connection
        if not isinstance(driver_conn, sqlite3.Connection):
            raise TypeError(f"Expected sqlite3.Connection, got {type(driver_conn).__name__}")
        dst_conn = sqlite3.connect(str(dest))
        try:
            driver_conn.backup(dst_conn)
        finally:
            dst_conn.close()
    finally:
        raw_conn.close()

    return dest


def restore_logical_snapshot(
    session: Session,
    snapshot_path: Path | str,
    *,
    verify_checksum: bool = True,
) -> RestoreResult:
    """将逻辑 JSON 快照按外键拓扑顺序恢复到干净目标库。"""
    src = Path(snapshot_path)
    payload = json.loads(src.read_text(encoding="utf-8"))
    manifest_data: dict[str, Any] = payload["manifest"]
    tables_data: dict[str, list[dict[str, Any]]] = payload["tables"]

    actual_sha256 = _compute_tables_sha256(tables_data)
    expected_sha256 = str(manifest_data.get("sha256", ""))
    if verify_checksum and actual_sha256 != expected_sha256:
        raise ValueError(
            f"Snapshot checksum mismatch: expected {expected_sha256}, got {actual_sha256}"
        )

    restored_tables: list[str] = []
    table_counts: dict[str, int] = {}
    total_rows = 0

    for table in Base.metadata.sorted_tables:
        raw_rows = tables_data.get(table.name, [])
        deserialized_rows: list[dict[str, Any]] = []
        for raw_row in raw_rows:
            converted = {
                col.name: _deserialize_value(raw_row.get(col.name), col.type)
                for col in table.columns
                if col.name in raw_row
            }
            deserialized_rows.append(converted)

        for batch in _order_rows_for_self_fk(table, deserialized_rows):
            if batch:
                session.execute(table.insert(), batch)

        restored_tables.append(table.name)
        table_counts[table.name] = len(deserialized_rows)
        total_rows += len(deserialized_rows)

    session.commit()

    return RestoreResult(
        snapshot_path=str(src),
        sha256=actual_sha256,
        restored_tables=restored_tables,
        table_counts=table_counts,
        total_rows=total_rows,
    )


def _check_foreign_key_orphans(session: Session, tables: Sequence[Table]) -> list[str]:
    """跨方言（SQLite / Postgres）检查所有外键是否存在孤儿引用。"""
    violations: list[str] = []
    for table in tables:
        for fk in table.foreign_keys:
            child_col = fk.parent
            parent_col = fk.column
            parent_table = parent_col.table

            if parent_table.name == table.name:
                parent_alias = parent_table.alias(f"{parent_table.name}_parent")
                parent_target = parent_alias.c[parent_col.name]
                join_cond = child_col == parent_target
                stmt = (
                    select(func.count())
                    .select_from(table.outerjoin(parent_alias, join_cond))
                    .where(child_col.is_not(None), parent_target.is_(None))
                )
            else:
                stmt = (
                    select(func.count())
                    .select_from(table.outerjoin(parent_table, child_col == parent_col))
                    .where(child_col.is_not(None), parent_col.is_(None))
                )

            orphan_count = int(session.execute(stmt).scalar_one())
            if orphan_count > 0:
                violations.append(
                    f"{table.name}.{child_col.name} -> {parent_table.name}.{parent_col.name}: "
                    f"{orphan_count} orphan row(s)"
                )
    return violations


def _verify_predictions_readonly(session: Session) -> tuple[bool, int, list[str], list[str]]:
    """以只读方式校验历史 Prediction 及其关联修订/结果/评估记录可读性。"""
    errors: list[str] = []
    sample_keys: list[str] = []

    predictions = list(
        session.scalars(select(Prediction).order_by(Prediction.id.asc())).all()
    )
    for pred in predictions:
        # 触发关键字段读取，确保时间、概率、文本等字段无反序列化损坏
        _ = (
            pred.id,
            pred.prediction_key,
            pred.security_id,
            pred.horizon_days,
            pred.direction,
            pred.probability,
            pred.thesis,
            pred.model_id,
            pred.status,
            pred.target_at,
            pred.effective_at,
            pred.observed_at,
        )
        if len(sample_keys) < 10:
            sample_keys.append(pred.prediction_key)

    # 验证关联子表同样只读可读
    _ = list(
        session.scalars(
            select(PredictionRevision).order_by(PredictionRevision.id.asc())
        ).all()
    )
    _ = list(session.scalars(select(Outcome).order_by(Outcome.id.asc())).all())
    _ = list(session.scalars(select(Evaluation).order_by(Evaluation.id.asc())).all())

    if session.new or session.dirty or session.deleted:
        errors.append("Read-only prediction check unexpectedly dirtied session state.")

    return len(errors) == 0, len(predictions), sample_keys, errors


def verify_restore_integrity(
    session: Session,
    expected_counts: dict[str, int] | None = None,
    *,
    check_predictions_readonly: bool = True,
) -> IntegrityReport:
    """在干净目标库中校验核心表行数、外键完整性及历史 Prediction 只读可读性。"""
    bind = session.get_bind()
    dialect_name = bind.dialect.name
    inspector = inspect(bind)
    existing_tables = set(inspector.get_table_names())

    expected_tables = list(Base.metadata.sorted_tables)
    missing_tables: list[str] = []
    table_counts: dict[str, int] = {}
    count_mismatches: dict[str, tuple[int, int]] = {}
    fk_violations: list[str] = []
    errors: list[str] = []

    for table in expected_tables:
        if table.name not in existing_tables:
            missing_tables.append(table.name)
            errors.append(f"Missing table: {table.name}")
            continue

        row_count = int(session.execute(select(func.count()).select_from(table)).scalar_one())
        table_counts[table.name] = row_count
        if expected_counts is not None and table.name in expected_counts:
            exp_val = expected_counts[table.name]
            if row_count != exp_val:
                count_mismatches[table.name] = (exp_val, row_count)
                errors.append(
                    f"Row count mismatch for {table.name}: expected {exp_val}, got {row_count}"
                )

    present_tables = [t for t in expected_tables if t.name in existing_tables]

    if dialect_name == "sqlite":
        pragma_rows = session.execute(text("PRAGMA foreign_key_check")).fetchall()
        for row in pragma_rows:
            fk_violations.append(f"PRAGMA foreign_key_check: {tuple(row)}")

    orphan_violations = _check_foreign_key_orphans(session, present_tables)
    for violation in orphan_violations:
        if violation not in fk_violations:
            fk_violations.append(violation)

    for violation in fk_violations:
        errors.append(f"Foreign key violation: {violation}")

    prediction_count = table_counts.get("predictions", 0)
    predictions_readable = True
    sample_prediction_keys: list[str] = []

    if check_predictions_readonly and "predictions" in existing_tables:
        try:
            (
                predictions_readable,
                prediction_count,
                sample_prediction_keys,
                pred_errors,
            ) = _verify_predictions_readonly(session)
            errors.extend(pred_errors)
        except Exception as exc:  # pragma: no cover - defensive guard
            predictions_readable = False
            errors.append(f"Prediction read-only check failed: {exc}")

    return IntegrityReport(
        passed=len(errors) == 0,
        dialect=dialect_name,
        checked_tables=len(expected_tables),
        table_counts=table_counts,
        missing_tables=missing_tables,
        count_mismatches=count_mismatches,
        fk_violations=fk_violations,
        prediction_count=prediction_count,
        predictions_readable=predictions_readable,
        sample_prediction_keys=sample_prediction_keys,
        errors=errors,
    )
