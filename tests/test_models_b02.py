"""Phase B-02 领域 ORM 模型测试：表名、双时间字段、唯一约束、外键完整性与内存建表。"""

from sqlalchemy import DateTime, UniqueConstraint, create_engine

import domain.models.governance  # noqa: F401
import domain.models.ingestion  # noqa: F401
import domain.models.intelligence  # noqa: F401
import domain.models.market_forecast  # noqa: F401
import domain.models.universe  # noqa: F401
from domain.models.base import Base
from domain.models.ingestion import (
    ItemSource,
    RawItem,
    Source,
    SourceCursor,
    SourceHealth,
    SourcePolicy,
)
from domain.models.intelligence import (
    ClaimConflict,
    Event,
    EventClaim,
    Evidence,
    ImpactAssessment,
    ImpactPath,
    NormalizedItem,
    Relation,
    RelationVersion,
)
from domain.models.market_forecast import (
    Briefing,
    EconomicRelease,
    Evaluation,
    MarketObservation,
    Outcome,
    Prediction,
    PredictionRevision,
)


def test_b02_tables_registered() -> None:
    expected_b02_tables = {
        # ingestion (6)
        "sources": Source.__tablename__,
        "source_policies": SourcePolicy.__tablename__,
        "source_health": SourceHealth.__tablename__,
        "raw_items": RawItem.__tablename__,
        "source_cursors": SourceCursor.__tablename__,
        "item_sources": ItemSource.__tablename__,
        # intelligence (9)
        "normalized_items": NormalizedItem.__tablename__,
        "events": Event.__tablename__,
        "event_claims": EventClaim.__tablename__,
        "evidences": Evidence.__tablename__,
        "claim_conflicts": ClaimConflict.__tablename__,
        "relations": Relation.__tablename__,
        "relation_versions": RelationVersion.__tablename__,
        "impact_assessments": ImpactAssessment.__tablename__,
        "impact_paths": ImpactPath.__tablename__,
        # market_forecast (7)
        "market_observations": MarketObservation.__tablename__,
        "economic_releases": EconomicRelease.__tablename__,
        "predictions": Prediction.__tablename__,
        "prediction_revisions": PredictionRevision.__tablename__,
        "outcomes": Outcome.__tablename__,
        "evaluations": Evaluation.__tablename__,
        "briefings": Briefing.__tablename__,
    }

    for table_name, model_tablename in expected_b02_tables.items():
        assert table_name == model_tablename
        assert table_name in Base.metadata.tables

    # B-01 (4 governance + 7 universe = 11) + B-02 (22) = 33
    assert len(Base.metadata.tables) == 33


def test_bitemporal_columns_present() -> None:
    bitemporal_tables = [
        "raw_items",
        "normalized_items",
        "events",
        "event_claims",
        "relation_versions",
        "impact_assessments",
        "market_observations",
        "economic_releases",
        "predictions",
        "prediction_revisions",
        "outcomes",
        "briefings",
    ]

    for table_name in bitemporal_tables:
        table = Base.metadata.tables[table_name]
        for col_name in ("published_at", "effective_at", "observed_at"):
            assert col_name in table.c, f"{table_name} missing {col_name}"
            col = table.c[col_name]
            assert isinstance(col.type, DateTime)
            assert col.type.timezone is True

        assert table.c["published_at"].nullable is True
        assert table.c["effective_at"].nullable is False
        assert table.c["observed_at"].nullable is False
        assert table.c["observed_at"].index is True


def test_unique_constraints() -> None:
    expected_uniques: dict[str, set[tuple[str, ...]]] = {
        "raw_items": {("source_id", "external_id")},
        "source_cursors": {("source_id", "cursor_key")},
        "item_sources": {("raw_item_id", "source_id")},
        "evidences": {("claim_id", "normalized_item_id", "anchor_id")},
        "claim_conflicts": {("claim_a_id", "claim_b_id")},
        "relations": {("source_entity_id", "target_entity_id", "relation_type")},
        "relation_versions": {("relation_id", "version")},
        "impact_assessments": {("event_id", "entity_id")},
        "market_observations": {("security_id", "timeframe", "effective_at")},
        "economic_releases": {("series_id", "period_label", "observed_at")},
        "prediction_revisions": {("prediction_id", "revision_no")},
        "evaluations": {("prediction_id", "outcome_id", "metric_version")},
        "briefings": {("briefing_type", "briefing_key")},
    }

    for table_name, expected_cols_set in expected_uniques.items():
        table = Base.metadata.tables[table_name]
        actual_uniques = {
            tuple(col.name for col in constraint.columns)
            for constraint in table.constraints
            if isinstance(constraint, UniqueConstraint)
        }
        assert expected_cols_set.issubset(actual_uniques), (
            f"{table_name} missing unique constraint {expected_cols_set}; found {actual_uniques}"
        )


def test_foreign_key_integrity_and_in_memory_ddl() -> None:
    for table in Base.metadata.tables.values():
        for fk in table.foreign_keys:
            target_table_name = fk.column.table.name
            target_col_name = fk.column.name
            assert target_table_name in Base.metadata.tables
            assert target_col_name in Base.metadata.tables[target_table_name].c

    engine = create_engine("sqlite:///:memory:")
    Base.metadata.create_all(engine)
    engine.dispose()
