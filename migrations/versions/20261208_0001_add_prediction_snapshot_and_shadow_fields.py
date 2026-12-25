"""为 predictions 表新增防前视特征快照与 Shadow 候选模型输出字段。

Revision ID: 20261208_0001
Revises: 20260101_0000
Create Date: 2026-12-08
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import context, op

revision = "20261208_0001"
down_revision = "20260101_0000"
branch_labels = None
depends_on = None


def upgrade() -> None:
    if context.is_offline_mode():
        op.add_column("predictions", sa.Column("feature_snapshot_json", sa.JSON(), nullable=True))
        op.add_column("predictions", sa.Column("shadow_outputs_json", sa.JSON(), nullable=True))
        return

    bind = op.get_bind()
    existing_cols = {col["name"] for col in sa.inspect(bind).get_columns("predictions")}
    if "feature_snapshot_json" not in existing_cols:
        op.add_column("predictions", sa.Column("feature_snapshot_json", sa.JSON(), nullable=True))
    if "shadow_outputs_json" not in existing_cols:
        op.add_column("predictions", sa.Column("shadow_outputs_json", sa.JSON(), nullable=True))


def downgrade() -> None:
    if context.is_offline_mode():
        op.drop_column("predictions", "shadow_outputs_json")
        op.drop_column("predictions", "feature_snapshot_json")
        return

    bind = op.get_bind()
    existing_cols = {col["name"] for col in sa.inspect(bind).get_columns("predictions")}
    if "shadow_outputs_json" in existing_cols:
        op.drop_column("predictions", "shadow_outputs_json")
    if "feature_snapshot_json" in existing_cols:
        op.drop_column("predictions", "feature_snapshot_json")
