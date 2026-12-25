"""Phase G-03 跨平台备份、恢复校验与故障演练测试。"""

from __future__ import annotations

import json
import subprocess
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from sqlalchemy import create_engine, event, select, text
from sqlalchemy.engine import Engine
from sqlalchemy.orm import Session

from domain.models.base import Base
from domain.models.governance import AuditLog, ConfigVersion
from domain.models.ingestion import RawItem, Source
from domain.models.intelligence import Event, NormalizedItem
from domain.models.market_forecast import (
    Briefing,
    Evaluation,
    Outcome,
    Prediction,
    PredictionRevision,
)
from domain.models.universe import Entity, ResearchUniverse, Security, UniverseMembership
from infra.backup import (
    PgDumpConfig,
    build_pg_dump_command,
    export_logical_snapshot,
    export_sqlite_snapshot,
    normalize_pg_dsn,
    resolve_pg_dump_binary,
    restore_logical_snapshot,
    run_pg_dump,
    verify_restore_integrity,
)


def _create_sqlite_memory_engine(*, foreign_keys: bool = True) -> Engine:
    engine = create_engine("sqlite:///:memory:")
    if foreign_keys:

        @event.listens_for(engine, "connect")
        def _set_sqlite_pragma(dbapi_connection: Any, _connection_record: Any) -> None:
            cursor = dbapi_connection.cursor()
            cursor.execute("PRAGMA foreign_keys=ON")
            cursor.close()

    Base.metadata.create_all(engine)
    return engine


def _seed_sample_database(session: Session) -> dict[str, Any]:
    now = datetime(2026, 11, 16, 12, 0, 0, tzinfo=UTC)

    cfg = ConfigVersion(
        config_key="model_routing",
        version=1,
        status="active",
        payload={"default_model": "claude-sonnet"},
        activated_at=now,
        created_by="test",
    )
    audit = AuditLog(
        category="governance",
        action="config_activated",
        actor="system",
        target_ref="model_routing:v1",
        details={"reason": "g03 drill"},
        created_at=now,
    )
    session.add_all([cfg, audit])

    parent_entity = Entity(
        canonical_name="Parent Semiconductor Corp",
        entity_type="COMPANY",
        is_public=True,
        sector_group="Semiconductors",
        aliases_json=["PSC"],
    )
    session.add(parent_entity)
    session.flush()

    child_entity = Entity(
        canonical_name="NVDA Corp",
        entity_type="COMPANY",
        is_public=True,
        predecessor_entity_id=parent_entity.id,
        sector_group="Semiconductors",
        cik="0001045810",
        aliases_json=["NVIDIA"],
    )
    session.add(child_entity)
    session.flush()

    security = Security(
        entity_id=child_entity.id,
        ticker="NVDA",
        exchange="NASDAQ",
        asset_type="EQUITY",
        currency="USD",
        ipo_date=date(1999, 1, 22),
    )
    universe = ResearchUniverse(
        id="core_us_equity",
        name="Core US Equity",
        description="Primary universe",
        is_active=True,
    )
    session.add_all([security, universe])
    session.flush()

    membership = UniverseMembership(
        universe_id=universe.id,
        security_id=security.id,
        tier="T1",
        status="active",
        priority=10,
        added_at=now,
    )
    session.add(membership)

    source = Source(
        source_key="sec_edgar",
        name="SEC EDGAR",
        source_type="filing",
        base_url="https://www.sec.gov",
        is_enabled=True,
    )
    session.add(source)
    session.flush()

    raw_item = RawItem(
        source_id=source.id,
        external_id="edgar-0001",
        title="NVDA 8-K Filing",
        content_hash="abc123",
        raw_text="Sample filing body.",
        published_at=now,
        effective_at=now,
        observed_at=now,
    )
    session.add(raw_item)
    session.flush()

    norm_item = NormalizedItem(
        raw_item_id=raw_item.id,
        entity_id=child_entity.id,
        canonical_hash="canon-0001",
        title="NVDA 8-K Filing",
        language="en",
        markdown_snapshot="[P001] Sample filing body.",
        published_at=now,
        effective_at=now,
        observed_at=now,
    )
    session.add(norm_item)
    session.flush()

    evt = Event(
        event_key="evt-nvda-q3-beat",
        event_type="EARNINGS_SURPRISE",
        headline="NVDA Q3 Beat",
        summary="Strong datacenter demand",
        primary_entity_id=child_entity.id,
        published_at=now,
        effective_at=now,
        observed_at=now,
    )
    session.add(evt)
    session.flush()

    pred = Prediction(
        prediction_key="pred-nvda-20261116-5d",
        event_id=evt.id,
        security_id=security.id,
        horizon_days=5,
        direction="UP",
        probability=0.72,
        expected_return=0.045,
        thesis="Datacenter backlog supports near-term upside.",
        model_id="fcos-ensemble-v1",
        status="resolved",
        target_at=now + timedelta(days=5),
        published_at=now,
        effective_at=now,
        observed_at=now,
    )
    session.add(pred)
    session.flush()

    rev = PredictionRevision(
        prediction_id=pred.id,
        revision_no=1,
        direction="UP",
        probability=0.75,
        expected_return=0.05,
        reason="Updated channel check",
        trigger_event_id=evt.id,
        published_at=now,
        effective_at=now,
        observed_at=now,
    )
    outcome = Outcome(
        prediction_id=pred.id,
        realized_direction="UP",
        realized_return=0.061,
        benchmark_return=0.012,
        excess_return=0.049,
        resolved_at=now + timedelta(days=5),
        published_at=now + timedelta(days=5),
        effective_at=now + timedelta(days=5),
        observed_at=now + timedelta(days=5),
    )
    session.add_all([rev, outcome])
    session.flush()

    evaluation = Evaluation(
        prediction_id=pred.id,
        outcome_id=outcome.id,
        metric_version="v1",
        is_hit=True,
        brier_score=0.0784,
        log_loss=0.3285,
        postmortem_note="Thesis validated.",
    )
    briefing = Briefing(
        briefing_type="daily",
        briefing_key="2026-11-16",
        title="Daily Market Briefing",
        content_markdown="# Briefing\nNVDA beat expectations.",
        summary_json={"top_ticker": "NVDA"},
        status="published",
        published_at=now,
        effective_at=now,
        observed_at=now,
    )
    session.add_all([evaluation, briefing])
    session.commit()

    return {
        "prediction_key": pred.prediction_key,
        "prediction_thesis": pred.thesis,
        "prediction_probability": pred.probability,
    }


def test_backup_restore_and_integrity_drill(tmp_path: Path) -> None:
    """全流程演练：源内存库备份 -> 临时目录快照 -> 干净目标内存库恢复 -> 完整性校验。"""
    src_engine = _create_sqlite_memory_engine(foreign_keys=True)
    snapshot_file = tmp_path / "backups" / "fcos_logical_snapshot.json"
    sqlite_backup_file = tmp_path / "backups" / "fcos_online_backup.sqlite3"

    try:
        with Session(src_engine) as src_session:
            seeded = _seed_sample_database(src_session)
            manifest = export_logical_snapshot(
                src_session,
                snapshot_file,
                metadata_extra={"drill": "phase_g03"},
            )

        assert snapshot_file.is_file()
        assert len(manifest.tables_exported) == 33
        assert manifest.total_rows == 16
        assert manifest.table_counts["predictions"] == 1
        assert manifest.table_counts["entities"] == 2

        # 验证 SQLite 在线备份同样可用且可通过校验
        exported_sqlite = export_sqlite_snapshot(src_engine, sqlite_backup_file)
        assert exported_sqlite.is_file()
        sqlite_backup_engine = create_engine(f"sqlite:///{exported_sqlite}")
        try:
            with Session(sqlite_backup_engine) as backup_session:
                sqlite_report = verify_restore_integrity(backup_session)
                assert sqlite_report.passed is True
                assert sqlite_report.prediction_count == 1
        finally:
            sqlite_backup_engine.dispose()
    finally:
        src_engine.dispose()

    # 在干净目标内存库中执行恢复与完整性校验
    dst_engine = _create_sqlite_memory_engine(foreign_keys=True)
    try:
        with Session(dst_engine) as dst_session:
            restore_res = restore_logical_snapshot(dst_session, snapshot_file)
            assert restore_res.sha256 == manifest.sha256
            assert restore_res.total_rows == manifest.total_rows

            # 单参数调用 verify_restore_integrity(session)
            report_basic = verify_restore_integrity(dst_session)
            assert report_basic.passed is True
            assert report_basic.checked_tables == 33
            assert report_basic.missing_tables == []
            assert report_basic.fk_violations == []
            assert report_basic.predictions_readable is True
            assert report_basic.prediction_count == 1
            assert report_basic.sample_prediction_keys == [seeded["prediction_key"]]

            # 带预期行数基线校验
            report_with_counts = verify_restore_integrity(
                dst_session,
                expected_counts=manifest.table_counts,
            )
            assert report_with_counts.passed is True
            assert report_with_counts.count_mismatches == {}

            # 确认历史 Prediction 只读可读且内容完全一致
            restored_pred = dst_session.scalar(
                select(Prediction).where(Prediction.prediction_key == seeded["prediction_key"])
            )
            assert restored_pred is not None
            assert restored_pred.thesis == seeded["prediction_thesis"]
            assert restored_pred.probability == pytest.approx(seeded["prediction_probability"])
    finally:
        dst_engine.dispose()


def test_restore_detects_checksum_tampering(tmp_path: Path) -> None:
    """故障演练：快照被篡改时拒绝恢复并抛出校验异常。"""
    src_engine = _create_sqlite_memory_engine(foreign_keys=True)
    snapshot_file = tmp_path / "tampered_snapshot.json"
    try:
        with Session(src_engine) as src_session:
            _seed_sample_database(src_session)
            export_logical_snapshot(src_session, snapshot_file)
    finally:
        src_engine.dispose()

    doc = json.loads(snapshot_file.read_text(encoding="utf-8"))
    doc["tables"]["predictions"][0]["probability"] = 0.01
    snapshot_file.write_text(json.dumps(doc), encoding="utf-8")

    dst_engine = _create_sqlite_memory_engine(foreign_keys=True)
    try:
        with Session(dst_engine) as dst_session, pytest.raises(ValueError, match="checksum"):
            restore_logical_snapshot(dst_session, snapshot_file, verify_checksum=True)
    finally:
        dst_engine.dispose()


def test_verify_detects_fk_orphan_and_missing_table() -> None:
    """故障演练：检测孤儿外键违规与缺失表/行数不匹配。"""
    engine = _create_sqlite_memory_engine(foreign_keys=False)
    try:
        with Session(engine) as session:
            now = datetime(2026, 11, 16, 12, 0, 0, tzinfo=UTC)
            # 绕过外键约束直接插入指向不存在 security_id=9999 的 Prediction
            session.execute(
                text(
                    "INSERT INTO predictions "
                    "(prediction_key, security_id, horizon_days, direction, probability, "
                    "thesis, model_id, status, target_at, effective_at, observed_at, "
                    "created_at, updated_at) "
                    "VALUES (:k, 9999, 5, 'UP', 0.6, 'orphan', 'm1', 'active', "
                    ":t, :t, :t, :t, :t)"
                ),
                {"k": "orphan-pred-1", "t": now.isoformat()},
            )
            session.commit()

            report = verify_restore_integrity(
                session,
                expected_counts={"predictions": 2},
            )
            assert report.passed is False
            assert report.count_mismatches["predictions"] == (2, 1)
            assert any("predictions" in v for v in report.fk_violations)

            # 模拟缺表故障
            session.execute(text("DROP TABLE briefings"))
            session.commit()
            report_missing = verify_restore_integrity(session)
            assert report_missing.passed is False
            assert "briefings" in report_missing.missing_tables
    finally:
        engine.dispose()


def test_pg_dump_wrapper_cross_platform(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """验证 Postgres pg_dump 跨平台 DSN 规范化、命令构建与执行封装。"""
    assert (
        normalize_pg_dsn("postgresql+psycopg://user:pass@localhost:5432/fcos")
        == "postgresql://user:pass@localhost:5432/fcos"
    )
    assert (
        normalize_pg_dsn("postgres://user:pass@localhost:5432/fcos")
        == "postgresql://user:pass@localhost:5432/fcos"
    )

    out_file = tmp_path / "pg backups" / "fcos snapshot.dump"
    cfg = PgDumpConfig(
        database_url="postgresql+psycopg://postgres:postgres@localhost:5432/fcos",
        output_path=out_file,
        format="custom",
        pg_dump_bin="/usr/local/bin/pg_dump",
        compress=6,
    )
    cmd = build_pg_dump_command(cfg, binary_path="/usr/local/bin/pg_dump")
    assert cmd[0] == "/usr/local/bin/pg_dump"
    assert "-Fc" in cmd
    assert "--dbname=postgresql://postgres:postgres@localhost:5432/fcos" in cmd
    assert "-f" in cmd
    assert str(out_file) in cmd
    assert "--no-owner" in cmd
    assert "--no-privileges" in cmd
    assert "-Z" in cmd
    assert "6" in cmd

    captured: dict[str, Any] = {}

    def fake_runner(
        command: list[str],
        **kwargs: Any,
    ) -> subprocess.CompletedProcess[str]:
        captured["command"] = command
        captured["kwargs"] = kwargs
        return subprocess.CompletedProcess(
            args=command,
            returncode=0,
            stdout="dump ok",
            stderr="",
        )

    result = run_pg_dump(cfg, runner=fake_runner)
    assert result.succeeded is True
    assert result.returncode == 0
    assert result.stdout == "dump ok"
    assert captured["command"] == cmd
    assert out_file.parent.is_dir()

    monkeypatch.setattr("shutil.which", lambda _name: None)
    with pytest.raises(FileNotFoundError, match="pg_dump"):
        resolve_pg_dump_binary()
