"""三层研究资产宇宙与导入对账模型（Issuer -> Security -> UniverseMembership）。"""

from datetime import date, datetime
from typing import Any

from sqlalchemy import (
    JSON,
    Boolean,
    Date,
    DateTime,
    Float,
    ForeignKey,
    Integer,
    String,
    Text,
    UniqueConstraint,
)
from sqlalchemy.orm import Mapped, mapped_column

from domain.models.base import Base, BiTemporalMixin, TimestampMixin


class Entity(Base, TimestampMixin):
    """发行人/产业链实体（公司、子公司、产品、原材料、行业、ETF 等）。"""

    __tablename__ = "entities"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    canonical_name: Mapped[str] = mapped_column(String(255), nullable=False, index=True)
    entity_type: Mapped[str] = mapped_column(String(50), nullable=False, default="COMPANY")
    is_public: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    predecessor_entity_id: Mapped[int | None] = mapped_column(
        ForeignKey("entities.id"), nullable=True
    )
    sector_group: Mapped[str | None] = mapped_column(String(128), nullable=True)
    cik: Mapped[str | None] = mapped_column(String(20), nullable=True, index=True)
    lei: Mapped[str | None] = mapped_column(String(32), nullable=True, index=True)
    aliases_json: Mapped[list[str]] = mapped_column(JSON, nullable=False, default=list)


class Security(Base, TimestampMixin):
    """证券/交易工具层：ticker 非全局唯一，(exchange, ticker, asset_type) 唯一。"""

    __tablename__ = "securities"
    __table_args__ = (
        UniqueConstraint("exchange", "ticker", "asset_type", name="uq_security_ex_ticker_type"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    entity_id: Mapped[int] = mapped_column(ForeignKey("entities.id"), nullable=False, index=True)
    ticker: Mapped[str] = mapped_column(String(32), nullable=False, index=True)
    exchange: Mapped[str] = mapped_column(String(32), nullable=False)
    asset_type: Mapped[str] = mapped_column(String(32), nullable=False, default="EQUITY")
    currency: Mapped[str] = mapped_column(String(10), nullable=False, default="USD")
    filing_regime: Mapped[str] = mapped_column(String(32), nullable=False, default="10-K/8-K")
    adr_ratio: Mapped[str | None] = mapped_column(String(32), nullable=True)
    local_exchange: Mapped[str | None] = mapped_column(String(32), nullable=True)
    local_ticker: Mapped[str | None] = mapped_column(String(32), nullable=True)
    ipo_date: Mapped[date | None] = mapped_column(Date, nullable=True)
    coverage_note: Mapped[str | None] = mapped_column(Text, nullable=True)


class ResearchUniverse(Base, TimestampMixin):
    """研究集合定义（如 core_us_equity）。"""

    __tablename__ = "research_universes"

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    name: Mapped[str] = mapped_column(String(128), nullable=False)
    description: Mapped[str | None] = mapped_column(Text, nullable=True)
    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)


class UniverseMembership(Base, TimestampMixin):
    """研究集合成员层（支持 T1/T2/T3 分层与逻辑停用，不物理删除）。"""

    __tablename__ = "universe_memberships"
    __table_args__ = (
        UniqueConstraint("universe_id", "security_id", name="uq_universe_security"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    universe_id: Mapped[str] = mapped_column(
        ForeignKey("research_universes.id"), nullable=False, index=True
    )
    security_id: Mapped[int] = mapped_column(
        ForeignKey("securities.id"), nullable=False, index=True
    )
    tier: Mapped[str] = mapped_column(String(8), nullable=False, default="T2")
    status: Mapped[str] = mapped_column(String(32), nullable=False, default="active")
    priority: Mapped[int] = mapped_column(Integer, nullable=False, default=100)
    added_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    ended_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    source_import_id: Mapped[int | None] = mapped_column(Integer, nullable=True)


class MembershipChangeLog(Base):
    """研究集合成员变更审计日志（append-only）。"""

    __tablename__ = "membership_change_log"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    membership_id: Mapped[int] = mapped_column(
        ForeignKey("universe_memberships.id"), nullable=False, index=True
    )
    action: Mapped[str] = mapped_column(String(32), nullable=False)
    old_values: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)
    new_values: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)
    actor: Mapped[str] = mapped_column(String(64), nullable=False, default="system")
    reason: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)


class IndustryTag(Base, TimestampMixin):
    """精细化行业分类与跨行业主题标签（支持树状层级：一级行业 -> 细分赛道 -> 主题标签）。"""

    __tablename__ = "industry_tags"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    slug: Mapped[str] = mapped_column(String(64), nullable=False, unique=True, index=True)
    name: Mapped[str] = mapped_column(String(128), nullable=False, index=True)
    tag_type: Mapped[str] = mapped_column(
        String(32), nullable=False, default="sub_industry"
    )  # sector | sub_industry | theme | value_chain_role
    parent_tag_id: Mapped[int | None] = mapped_column(
        ForeignKey("industry_tags.id"), nullable=True, index=True
    )
    description: Mapped[str | None] = mapped_column(Text, nullable=True)
    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)


class EntityIndustryTag(Base, TimestampMixin, BiTemporalMixin):
    """企业与行业/标签的多对多关联，记录分部说明、暴露程度与证据等级。"""

    __tablename__ = "entity_industry_tags"
    __table_args__ = (
        UniqueConstraint("entity_id", "tag_id", name="uq_entity_industry_tag"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    entity_id: Mapped[int] = mapped_column(ForeignKey("entities.id"), nullable=False, index=True)
    tag_id: Mapped[int] = mapped_column(ForeignKey("industry_tags.id"), nullable=False, index=True)
    is_primary: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    exposure_level: Mapped[str] = mapped_column(
        String(24), nullable=False, default="significant"
    )  # core | significant | emerging
    revenue_share_est: Mapped[float | None] = mapped_column(Float, nullable=True)
    segment_note: Mapped[str | None] = mapped_column(Text, nullable=True)
    evidence_tier: Mapped[str] = mapped_column(String(4), nullable=False, default="A")
