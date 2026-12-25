"""采集层模型：数据源、许可策略、健康状态、原始条目、增量游标与来源归属。"""

from datetime import datetime
from typing import Any

from sqlalchemy import (
    JSON,
    Boolean,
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


class Source(Base, TimestampMixin):
    """数据源注册表（L1-L4 分层连接器元数据）。"""

    __tablename__ = "sources"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    source_key: Mapped[str] = mapped_column(String(64), nullable=False, unique=True, index=True)
    name: Mapped[str] = mapped_column(String(128), nullable=False)
    layer: Mapped[str] = mapped_column(String(8), nullable=False, default="L1", index=True)
    source_type: Mapped[str] = mapped_column(String(32), nullable=False)
    base_url: Mapped[str | None] = mapped_column(String(512), nullable=True)
    is_enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    config_json: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False, default=dict)


class SourcePolicy(Base, TimestampMixin):
    """数据源合规与保留策略（限速、存储许可、保留天数）。"""

    __tablename__ = "source_policies"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    source_id: Mapped[int] = mapped_column(
        ForeignKey("sources.id"), nullable=False, unique=True, index=True
    )
    license_type: Mapped[str] = mapped_column(String(64), nullable=False, default="public")
    rate_limit_rpm: Mapped[int] = mapped_column(Integer, nullable=False, default=60)
    retention_days: Mapped[int] = mapped_column(Integer, nullable=False, default=365)
    allow_fulltext_storage: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    allow_llm_training: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    robots_policy: Mapped[str] = mapped_column(String(32), nullable=False, default="respect")
    notes: Mapped[str | None] = mapped_column(Text, nullable=True)


class SourceHealth(Base, TimestampMixin):
    """数据源运行健康度与连续失败计数。"""

    __tablename__ = "source_health"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    source_id: Mapped[int] = mapped_column(
        ForeignKey("sources.id"), nullable=False, unique=True, index=True
    )
    status: Mapped[str] = mapped_column(String(24), nullable=False, default="healthy", index=True)
    last_success_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    last_failure_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    consecutive_failures: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    avg_latency_ms: Mapped[float | None] = mapped_column(Float, nullable=True)
    last_error: Mapped[str | None] = mapped_column(Text, nullable=True)


class RawItem(Base, TimestampMixin, BiTemporalMixin):
    """原始采集条目（只存原文与双时间，不做推演结论）。"""

    __tablename__ = "raw_items"
    __table_args__ = (
        UniqueConstraint("source_id", "external_id", name="uq_raw_item_source_external_id"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    source_id: Mapped[int] = mapped_column(ForeignKey("sources.id"), nullable=False, index=True)
    external_id: Mapped[str] = mapped_column(String(255), nullable=False, index=True)
    url: Mapped[str | None] = mapped_column(String(1024), nullable=True)
    title: Mapped[str | None] = mapped_column(String(512), nullable=True)
    content_type: Mapped[str] = mapped_column(String(64), nullable=False, default="text/html")
    content_hash: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    raw_text: Mapped[str | None] = mapped_column(Text, nullable=True)
    raw_payload: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False, default=dict)
    fetch_status: Mapped[str] = mapped_column(
        String(32), nullable=False, default="fetched", index=True
    )


class SourceCursor(Base, TimestampMixin):
    """数据源增量拉取游标。"""

    __tablename__ = "source_cursors"
    __table_args__ = (UniqueConstraint("source_id", "cursor_key", name="uq_source_cursor_key"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    source_id: Mapped[int] = mapped_column(ForeignKey("sources.id"), nullable=False, index=True)
    cursor_key: Mapped[str] = mapped_column(String(128), nullable=False)
    cursor_value: Mapped[str] = mapped_column(String(512), nullable=False)
    last_synced_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class ItemSource(Base, TimestampMixin):
    """条目与数据源的多对多溯源关联（支持跨源去重归并）。"""

    __tablename__ = "item_sources"
    __table_args__ = (
        UniqueConstraint("raw_item_id", "source_id", name="uq_item_source_raw_source"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    raw_item_id: Mapped[int] = mapped_column(
        ForeignKey("raw_items.id"), nullable=False, index=True
    )
    source_id: Mapped[int] = mapped_column(ForeignKey("sources.id"), nullable=False, index=True)
    normalized_item_id: Mapped[int | None] = mapped_column(
        ForeignKey("normalized_items.id"), nullable=True, index=True
    )
    external_url: Mapped[str | None] = mapped_column(String(1024), nullable=True)
    is_primary: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
