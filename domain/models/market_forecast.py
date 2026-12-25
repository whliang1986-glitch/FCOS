"""市场、宏观、预测与简报层模型：行情观测、经济发布、预测、修订、结果、评估与简报。"""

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


class MarketObservation(Base, TimestampMixin, BiTemporalMixin):
    """市场行情与超额收益观测（双时间防前视）。"""

    __tablename__ = "market_observations"
    __table_args__ = (
        UniqueConstraint(
            "security_id", "timeframe", "effective_at", name="uq_market_obs_sec_tf_eff"
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    security_id: Mapped[int] = mapped_column(
        ForeignKey("securities.id"), nullable=False, index=True
    )
    timeframe: Mapped[str] = mapped_column(String(16), nullable=False, default="1d")
    open_price: Mapped[float | None] = mapped_column(Float, nullable=True)
    high_price: Mapped[float | None] = mapped_column(Float, nullable=True)
    low_price: Mapped[float | None] = mapped_column(Float, nullable=True)
    close_price: Mapped[float] = mapped_column(Float, nullable=False)
    volume: Mapped[float | None] = mapped_column(Float, nullable=True)
    dollar_volume: Mapped[float | None] = mapped_column(Float, nullable=True)
    excess_return: Mapped[float | None] = mapped_column(Float, nullable=True)
    beta_adjusted_return: Mapped[float | None] = mapped_column(Float, nullable=True)
    source_name: Mapped[str] = mapped_column(String(64), nullable=False, default="polygon")


class EconomicRelease(Base, TimestampMixin, BiTemporalMixin):
    """宏观经济指标发布与修正记录（支持 ALFRED/FRED 历史修正）。"""

    __tablename__ = "economic_releases"
    __table_args__ = (
        UniqueConstraint(
            "series_id", "period_label", "observed_at", name="uq_econ_release_series_period_obs"
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    series_id: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    indicator_name: Mapped[str] = mapped_column(String(128), nullable=False)
    country: Mapped[str] = mapped_column(String(16), nullable=False, default="US")
    period_label: Mapped[str] = mapped_column(String(32), nullable=False)
    actual_value: Mapped[float | None] = mapped_column(Float, nullable=True)
    consensus_value: Mapped[float | None] = mapped_column(Float, nullable=True)
    previous_value: Mapped[float | None] = mapped_column(Float, nullable=True)
    unit: Mapped[str | None] = mapped_column(String(32), nullable=True)
    source_name: Mapped[str] = mapped_column(String(64), nullable=False, default="fred")


class Prediction(Base, TimestampMixin, BiTemporalMixin):
    """append-only 市场预测主表。"""

    __tablename__ = "predictions"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    prediction_key: Mapped[str] = mapped_column(
        String(128), nullable=False, unique=True, index=True
    )
    event_id: Mapped[int | None] = mapped_column(
        ForeignKey("events.id"), nullable=True, index=True
    )
    security_id: Mapped[int] = mapped_column(
        ForeignKey("securities.id"), nullable=False, index=True
    )
    horizon_days: Mapped[int] = mapped_column(Integer, nullable=False, default=5)
    direction: Mapped[str] = mapped_column(String(16), nullable=False)
    probability: Mapped[float] = mapped_column(Float, nullable=False)
    expected_return: Mapped[float | None] = mapped_column(Float, nullable=True)
    thesis: Mapped[str] = mapped_column(Text, nullable=False)
    model_id: Mapped[str] = mapped_column(String(64), nullable=False)
    status: Mapped[str] = mapped_column(String(24), nullable=False, default="active", index=True)
    target_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, index=True)
    feature_snapshot_json: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)
    shadow_outputs_json: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)


class PredictionRevision(Base, TimestampMixin, BiTemporalMixin):
    """预测修订版本表（保留历史预测演变轨迹）。"""

    __tablename__ = "prediction_revisions"
    __table_args__ = (
        UniqueConstraint("prediction_id", "revision_no", name="uq_prediction_revision_no"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    prediction_id: Mapped[int] = mapped_column(
        ForeignKey("predictions.id"), nullable=False, index=True
    )
    revision_no: Mapped[int] = mapped_column(Integer, nullable=False)
    direction: Mapped[str] = mapped_column(String(16), nullable=False)
    probability: Mapped[float] = mapped_column(Float, nullable=False)
    expected_return: Mapped[float | None] = mapped_column(Float, nullable=True)
    reason: Mapped[str] = mapped_column(Text, nullable=False)
    trigger_event_id: Mapped[int | None] = mapped_column(
        ForeignKey("events.id"), nullable=True, index=True
    )


class Outcome(Base, TimestampMixin, BiTemporalMixin):
    """预测到期后的真实市场结果记录。"""

    __tablename__ = "outcomes"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    prediction_id: Mapped[int] = mapped_column(
        ForeignKey("predictions.id"), nullable=False, unique=True, index=True
    )
    realized_direction: Mapped[str] = mapped_column(String(16), nullable=False)
    realized_return: Mapped[float] = mapped_column(Float, nullable=False)
    benchmark_return: Mapped[float | None] = mapped_column(Float, nullable=True)
    excess_return: Mapped[float | None] = mapped_column(Float, nullable=True)
    resolved_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, index=True
    )


class Evaluation(Base, TimestampMixin):
    """预测校准与命中率评估记录（Brier Score / Log Loss）。"""

    __tablename__ = "evaluations"
    __table_args__ = (
        UniqueConstraint(
            "prediction_id", "outcome_id", "metric_version", name="uq_eval_pred_outcome_ver"
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    prediction_id: Mapped[int] = mapped_column(
        ForeignKey("predictions.id"), nullable=False, index=True
    )
    outcome_id: Mapped[int] = mapped_column(ForeignKey("outcomes.id"), nullable=False, index=True)
    metric_version: Mapped[str] = mapped_column(String(16), nullable=False, default="v1")
    is_hit: Mapped[bool] = mapped_column(Boolean, nullable=False)
    brier_score: Mapped[float] = mapped_column(Float, nullable=False)
    log_loss: Mapped[float | None] = mapped_column(Float, nullable=True)
    postmortem_note: Mapped[str | None] = mapped_column(Text, nullable=True)


class Briefing(Base, TimestampMixin, BiTemporalMixin):
    """每日/事件/周度研究简报归档。"""

    __tablename__ = "briefings"
    __table_args__ = (
        UniqueConstraint("briefing_type", "briefing_key", name="uq_briefing_type_key"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    briefing_type: Mapped[str] = mapped_column(String(32), nullable=False, index=True)
    briefing_key: Mapped[str] = mapped_column(String(128), nullable=False)
    title: Mapped[str] = mapped_column(String(255), nullable=False)
    content_markdown: Mapped[str] = mapped_column(Text, nullable=False)
    summary_json: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False, default=dict)
    status: Mapped[str] = mapped_column(String(24), nullable=False, default="published")
