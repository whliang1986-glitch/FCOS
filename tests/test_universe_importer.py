"""Phase C-01 109 条研究资产宇宙与多维行业标签导入器测试（SQLite 内存库）。"""

from __future__ import annotations

from collections.abc import Iterator
from datetime import date
from pathlib import Path
from typing import Any

import pytest
import yaml
from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import Session, sessionmaker

import domain.models.governance  # noqa: F401
import domain.models.ingestion  # noqa: F401
import domain.models.intelligence  # noqa: F401
import domain.models.market_forecast  # noqa: F401
import domain.models.universe  # noqa: F401
from domain.models.base import Base
from domain.models.universe import (
    Entity,
    EntityIndustryTag,
    IndustryTag,
    MembershipChangeLog,
    ResearchUniverse,
    Security,
    UniverseMembership,
)
from importers.universe_importer import (
    DEFAULT_SEED_PATH,
    DEFAULT_TAXONOMY_PATH,
    commit_universe_import,
    preview_universe_import,
    query_entities_by_tag,
)


@pytest.fixture()
def db_session() -> Iterator[Session]:
    """创建隔离的 SQLite 内存数据库会话。"""
    engine = create_engine("sqlite:///:memory:", future=True)
    Base.metadata.create_all(engine)
    session_factory = sessionmaker(bind=engine, expire_on_commit=False)
    with session_factory() as session:
        yield session
    engine.dispose()


def test_universe_import_109_and_idempotency(db_session: Session) -> None:
    preview_before = preview_universe_import(
        db_session, DEFAULT_SEED_PATH, DEFAULT_TAXONOMY_PATH
    )
    assert preview_before.added == 109
    assert preview_before.updated == 0
    assert preview_before.unchanged == 0
    assert preview_before.conflicts == 0

    result = commit_universe_import(db_session, DEFAULT_SEED_PATH, DEFAULT_TAXONOMY_PATH)
    assert result.universe_id == "core_us_equity"
    assert result.securities_created == 109
    assert result.entities_created == 108  # GOOGL & GOOG share Alphabet Inc.
    assert result.memberships_created == 109
    assert result.change_logs_created == 109
    assert result.tags_created == 43

    assert db_session.scalar(select(func.count(ResearchUniverse.id))) == 1
    assert db_session.scalar(select(func.count(Entity.id))) == 108
    assert db_session.scalar(select(func.count(Security.id))) == 109
    assert db_session.scalar(select(func.count(UniverseMembership.id))) == 109
    assert db_session.scalar(select(func.count(MembershipChangeLog.id))) == 109
    assert db_session.scalar(select(func.count(IndustryTag.id))) == 43

    # Verify tier counts: T1=24, T2=79, T3=6
    t1_count = db_session.scalar(
        select(func.count(UniverseMembership.id)).where(UniverseMembership.tier == "T1")
    )
    t2_count = db_session.scalar(
        select(func.count(UniverseMembership.id)).where(UniverseMembership.tier == "T2")
    )
    t3_count = db_session.scalar(
        select(func.count(UniverseMembership.id)).where(UniverseMembership.tier == "T3")
    )
    assert t1_count == 24
    assert t2_count == 79
    assert t3_count == 6

    # Every entity must have at least 1 industry tag
    all_entity_ids = set(db_session.scalars(select(Entity.id)).all())
    tagged_entity_ids = set(db_session.scalars(select(EntityIndustryTag.entity_id)).all())
    assert all_entity_ids == tagged_entity_ids

    # Verify special asset metadata
    spcx = db_session.scalar(select(Security).where(Security.ticker == "SPCX"))
    assert spcx is not None
    assert spcx.ipo_date == date(2026, 6, 12)

    wdc = db_session.scalar(select(Security).where(Security.ticker == "WDC"))
    sndk = db_session.scalar(select(Security).where(Security.ticker == "SNDK"))
    assert wdc is not None and sndk is not None
    sndk_entity = db_session.get(Entity, sndk.entity_id)
    assert sndk_entity is not None
    assert sndk_entity.predecessor_entity_id == wdc.entity_id

    oke_sec = db_session.scalar(select(Security).where(Security.ticker == "OKE"))
    assert oke_sec is not None
    oke_entity = db_session.get(Entity, oke_sec.entity_id)
    assert oke_entity is not None
    assert oke_entity.aliases_json == ["欧尼克", "万欧卡"]

    # Idempotent re-import check
    preview_after = preview_universe_import(
        db_session, DEFAULT_SEED_PATH, DEFAULT_TAXONOMY_PATH
    )
    assert preview_after.added == 0
    assert preview_after.updated == 0
    assert preview_after.unchanged == 109
    assert preview_after.conflicts == 0

    tag_count_before = db_session.scalar(select(func.count(EntityIndustryTag.id)))
    reimport_result = commit_universe_import(
        db_session, DEFAULT_SEED_PATH, DEFAULT_TAXONOMY_PATH
    )
    assert reimport_result.entities_created == 0
    assert reimport_result.entities_updated == 0
    assert reimport_result.securities_created == 0
    assert reimport_result.securities_updated == 0
    assert reimport_result.memberships_created == 0
    assert reimport_result.memberships_updated == 0
    assert reimport_result.memberships_unchanged == 109
    assert reimport_result.change_logs_created == 0
    assert reimport_result.tags_created == 0
    assert reimport_result.tags_updated == 0
    assert reimport_result.entity_tags_created == 0
    assert reimport_result.entity_tags_updated == 0

    assert db_session.scalar(select(func.count(Entity.id))) == 108
    assert db_session.scalar(select(func.count(Security.id))) == 109
    assert db_session.scalar(select(func.count(UniverseMembership.id))) == 109
    assert db_session.scalar(select(func.count(MembershipChangeLog.id))) == 109
    assert db_session.scalar(select(func.count(EntityIndustryTag.id))) == tag_count_before


def test_query_entities_by_tag_satcom_and_ai_power(db_session: Session) -> None:
    commit_universe_import(db_session, DEFAULT_SEED_PATH, DEFAULT_TAXONOMY_PATH)

    satcom = query_entities_by_tag(db_session, "satcom-network")
    satcom_by_ticker = {item.tickers[0]: item for item in satcom}
    assert set(satcom_by_ticker.keys()) == {"AMZN", "SPCX"}

    amzn = satcom_by_ticker["AMZN"]
    assert amzn.is_primary is False
    assert amzn.exposure_level == "emerging"
    assert amzn.segment_note is not None
    assert "Project Kuiper" in amzn.segment_note

    spcx = satcom_by_ticker["SPCX"]
    assert spcx.is_primary is True
    assert spcx.exposure_level == "core"
    assert spcx.segment_note is not None
    assert "Starlink" in spcx.segment_note
    assert amzn.segment_note != spcx.segment_note

    ai_power = query_entities_by_tag(db_session, "theme-ai-power")
    ai_power_tickers = {ticker for item in ai_power for ticker in item.tickers}
    assert {"VST", "ETN", "VRT", "MSFT"}.issubset(ai_power_tickers)
    for item in ai_power:
        assert item.segment_note
        assert item.exposure_level in {"core", "significant", "emerging"}

    assert query_entities_by_tag(db_session, "non-existent-tag") == []


def test_preview_and_commit_update_and_conflict(db_session: Session, tmp_path: Path) -> None:
    commit_universe_import(db_session, DEFAULT_SEED_PATH, DEFAULT_TAXONOMY_PATH)

    seed_data: dict[str, Any] = yaml.safe_load(
        DEFAULT_SEED_PATH.read_text(encoding="utf-8")
    )
    # Modify tier of SPY from T3 -> T2
    for asset in seed_data["assets"]:
        if asset["ticker"] == "SPY":
            asset["tier"] = "T2"
            break

    modified_seed = tmp_path / "seed_modified.yaml"
    modified_seed.write_text(yaml.safe_dump(seed_data, allow_unicode=True), encoding="utf-8")

    preview_upd = preview_universe_import(db_session, modified_seed, DEFAULT_TAXONOMY_PATH)
    assert preview_upd.added == 0
    assert preview_upd.updated == 1
    assert preview_upd.unchanged == 108
    assert preview_upd.conflicts == 0

    commit_upd = commit_universe_import(db_session, modified_seed, DEFAULT_TAXONOMY_PATH)
    assert commit_upd.memberships_updated == 1
    assert commit_upd.change_logs_created == 1
    assert db_session.scalar(select(func.count(MembershipChangeLog.id))) == 110

    # Introduce an issuer conflict on existing security SPY
    for asset in seed_data["assets"]:
        if asset["ticker"] == "SPY":
            asset["issuer"] = "Conflicting Issuer Corp."
            break
    conflict_seed = tmp_path / "seed_conflict.yaml"
    conflict_seed.write_text(yaml.safe_dump(seed_data, allow_unicode=True), encoding="utf-8")

    preview_conflict = preview_universe_import(db_session, conflict_seed, DEFAULT_TAXONOMY_PATH)
    assert preview_conflict.conflicts >= 1
    assert preview_conflict.conflict_messages
