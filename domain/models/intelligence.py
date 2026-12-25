"""认知与推演层模型：规范化锚点快照、事件、主张、证据、冲突、SCIIE 关系与传导影响。"""

from typing import Any

from sqlalchemy import (
    JSON,
    Boolean,
    Float,
    ForeignKey,
    Integer,
    String,
    Text,
    UniqueConstraint,
)
from sqlalchemy.orm import Mapped, mapped_column

from domain.models.base import Base, BiTemporalMixin, TimestampMixin


class NormalizedItem(Base, TimestampMixin, BiTemporalMixin):
    """规范化条目：带固定段落锚点 [P001] 的 Markdown 快照与两阶段去重标记。"""

    __tablename__ = "normalized_items"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    raw_item_id: Mapped[int] = mapped_column(
        ForeignKey("raw_items.id"), nullable=False, unique=True, index=True
    )
    entity_id: Mapped[int | None] = mapped_column(
        ForeignKey("entities.id"), nullable=True, index=True
    )
    canonical_hash: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    simhash: Mapped[str | None] = mapped_column(String(64), nullable=True, index=True)
    title: Mapped[str] = mapped_column(String(512), nullable=False)
    language: Mapped[str] = mapped_column(String(16), nullable=False, default="en")
    markdown_snapshot: Mapped[str] = mapped_column(Text, nullable=False)
    anchor_offsets: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False, default=dict)
    novelty_status: Mapped[str] = mapped_column(
        String(32), nullable=False, default="novel", index=True
    )
    dedup_cluster_id: Mapped[str | None] = mapped_column(String(64), nullable=True, index=True)


class Event(Base, TimestampMixin, BiTemporalMixin):
    """结构化金融事件（由规范化条目聚类与抽取产生）。"""

    __tablename__ = "events"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    event_key: Mapped[str] = mapped_column(String(128), nullable=False, unique=True, index=True)
    event_type: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    headline: Mapped[str] = mapped_column(String(512), nullable=False)
    summary: Mapped[str | None] = mapped_column(Text, nullable=True)
    primary_entity_id: Mapped[int | None] = mapped_column(
        ForeignKey("entities.id"), nullable=True, index=True
    )
    severity: Mapped[str] = mapped_column(String(24), nullable=False, default="medium")
    status: Mapped[str] = mapped_column(String(24), nullable=False, default="active", index=True)
    metadata_json: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False, default=dict)


class EventClaim(Base, TimestampMixin, BiTemporalMixin):
    """事件原子主张（主谓宾三元组与置信度/证据等级）。"""

    __tablename__ = "event_claims"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    event_id: Mapped[int] = mapped_column(ForeignKey("events.id"), nullable=False, index=True)
    claim_type: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    subject_entity_id: Mapped[int | None] = mapped_column(
        ForeignKey("entities.id"), nullable=True, index=True
    )
    predicate: Mapped[str] = mapped_column(String(128), nullable=False)
    object_text: Mapped[str] = mapped_column(Text, nullable=False)
    polarity: Mapped[str] = mapped_column(String(16), nullable=False, default="neutral")
    confidence: Mapped[float] = mapped_column(Float, nullable=False, default=0.5)
    evidence_tier: Mapped[str] = mapped_column(String(4), nullable=False, default="B")


class Evidence(Base, TimestampMixin):
    """主张的段落锚点级证据引用（防幻觉校验）。"""

    __tablename__ = "evidences"
    __table_args__ = (
        UniqueConstraint(
            "claim_id", "normalized_item_id", "anchor_id", name="uq_evidence_claim_item_anchor"
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    claim_id: Mapped[int] = mapped_column(
        ForeignKey("event_claims.id"), nullable=False, index=True
    )
    normalized_item_id: Mapped[int] = mapped_column(
        ForeignKey("normalized_items.id"), nullable=False, index=True
    )
    anchor_id: Mapped[str] = mapped_column(String(32), nullable=False)
    quote_text: Mapped[str] = mapped_column(Text, nullable=False)
    char_start: Mapped[int | None] = mapped_column(Integer, nullable=True)
    char_end: Mapped[int | None] = mapped_column(Integer, nullable=True)
    evidence_tier: Mapped[str] = mapped_column(String(4), nullable=False, default="B")
    verified: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)


class ClaimConflict(Base, TimestampMixin):
    """主张冲突记录与裁决状态。"""

    __tablename__ = "claim_conflicts"
    __table_args__ = (
        UniqueConstraint("claim_a_id", "claim_b_id", name="uq_claim_conflict_pair"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    claim_a_id: Mapped[int] = mapped_column(
        ForeignKey("event_claims.id"), nullable=False, index=True
    )
    claim_b_id: Mapped[int] = mapped_column(
        ForeignKey("event_claims.id"), nullable=False, index=True
    )
    conflict_type: Mapped[str] = mapped_column(String(32), nullable=False, default="contradiction")
    resolution_status: Mapped[str] = mapped_column(
        String(32), nullable=False, default="unresolved", index=True
    )
    winning_claim_id: Mapped[int | None] = mapped_column(
        ForeignKey("event_claims.id"), nullable=True
    )
    resolution_note: Mapped[str | None] = mapped_column(Text, nullable=True)


class Relation(Base, TimestampMixin):
    """SCIIE 产业链/股权/竞争关系主表。"""

    __tablename__ = "relations"
    __table_args__ = (
        UniqueConstraint(
            "source_entity_id",
            "target_entity_id",
            "relation_type",
            name="uq_relation_src_tgt_type",
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    source_entity_id: Mapped[int] = mapped_column(
        ForeignKey("entities.id"), nullable=False, index=True
    )
    target_entity_id: Mapped[int] = mapped_column(
        ForeignKey("entities.id"), nullable=False, index=True
    )
    relation_type: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    current_version: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)


class RelationVersion(Base, TimestampMixin, BiTemporalMixin):
    """SCIIE 关系版本快照（记录权重演化与双时间有效区间）。"""

    __tablename__ = "relation_versions"
    __table_args__ = (UniqueConstraint("relation_id", "version", name="uq_relation_version"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    relation_id: Mapped[int] = mapped_column(
        ForeignKey("relations.id"), nullable=False, index=True
    )
    version: Mapped[int] = mapped_column(Integer, nullable=False)
    weight: Mapped[float] = mapped_column(Float, nullable=False, default=1.0)
    confidence: Mapped[float] = mapped_column(Float, nullable=False, default=0.5)
    evidence_tier: Mapped[str] = mapped_column(String(4), nullable=False, default="B")
    claim_id: Mapped[int | None] = mapped_column(
        ForeignKey("event_claims.id"), nullable=True, index=True
    )
    attributes_json: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False, default=dict)


class ImpactAssessment(Base, TimestampMixin, BiTemporalMixin):
    """事件对实体的传导影响评估。"""

    __tablename__ = "impact_assessments"
    __table_args__ = (
        UniqueConstraint("event_id", "entity_id", name="uq_impact_event_entity"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    event_id: Mapped[int] = mapped_column(ForeignKey("events.id"), nullable=False, index=True)
    entity_id: Mapped[int] = mapped_column(ForeignKey("entities.id"), nullable=False, index=True)
    direction: Mapped[str] = mapped_column(String(16), nullable=False, default="neutral")
    magnitude_score: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    confidence: Mapped[float] = mapped_column(Float, nullable=False, default=0.5)
    horizon: Mapped[str] = mapped_column(String(24), nullable=False, default="short_term")
    rationale: Mapped[str | None] = mapped_column(Text, nullable=True)


class ImpactPath(Base, TimestampMixin):
    """事件传导至目标实体的多跳图谱路径。"""

    __tablename__ = "impact_paths"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    assessment_id: Mapped[int] = mapped_column(
        ForeignKey("impact_assessments.id"), nullable=False, index=True
    )
    hop_count: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    path_entity_ids: Mapped[list[int]] = mapped_column(JSON, nullable=False, default=list)
    path_relation_ids: Mapped[list[int]] = mapped_column(JSON, nullable=False, default=list)
    attenuation_factor: Mapped[float] = mapped_column(Float, nullable=False, default=1.0)
    explanation: Mapped[str | None] = mapped_column(Text, nullable=True)
