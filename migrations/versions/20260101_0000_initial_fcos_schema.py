"""FCOS 初始 33 表完整基线迁移（支持全新空库一键升级与离线 SQL 生成）。

Revision ID: 20260101_0000
Revises:
Create Date: 2026-01-01
"""

from __future__ import annotations

from alembic import context, op
from sqlalchemy.schema import CreateTable

import domain.models.governance  # noqa: F401
import domain.models.ingestion  # noqa: F401
import domain.models.intelligence  # noqa: F401
import domain.models.market_forecast  # noqa: F401
import domain.models.universe  # noqa: F401
from domain.models.base import Base

revision = "20260101_0000"
down_revision = None
branch_labels = None
depends_on = None


def upgrade() -> None:
    if context.is_offline_mode():
        dialect = context.get_context().dialect
        for table in Base.metadata.sorted_tables:
            ddl = str(CreateTable(table, if_not_exists=True).compile(dialect=dialect)).strip()
            op.execute(ddl)
        return

    bind = op.get_bind()
    Base.metadata.create_all(bind=bind, checkfirst=True)


def downgrade() -> None:
    if context.is_offline_mode():
        for table in reversed(Base.metadata.sorted_tables):
            op.execute(f"DROP TABLE IF EXISTS {table.name}")
        return

    bind = op.get_bind()
    Base.metadata.drop_all(bind=bind, checkfirst=True)
