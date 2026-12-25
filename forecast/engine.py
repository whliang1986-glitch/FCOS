"""防前视预测引擎（Phase F1-02）：硬性校验 observed_at <= as_of_time，支持 T3 append-only 预测。"""

from __future__ import annotations

from collections.abc import Sequence
from datetime import UTC, datetime, timedelta
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from domain.models.market_forecast import Prediction, PredictionRevision
from forecast.baselines import (
    BaselinePrediction,
    Direction,
    classify_direction,
    compute_all_baselines,
)
from forecast.regime import DailyBarPoint, infer_market_regime
from forecast.reliability import ForecastReliabilityProfile, build_reliability_profile
from pipeline.beta_estimators import ReturnPoint, estimate_beta_suite

T3_TICKERS: tuple[str, ...] = ("SPY", "QQQ", "IWM", "DRAM")


class LookaheadViolationError(RuntimeError):
    """检测到前视偏差（observed_at > as_of_time）时立即抛出的硬性异常。"""

    def __init__(
        self,
        *,
        source_type: str,
        record_id: str,
        observed_at: datetime,
        as_of_time: datetime,
    ) -> None:
        self.source_type = source_type
        self.record_id = record_id
        self.observed_at = observed_at
        self.as_of_time = as_of_time
        super().__init__(
            f"Lookahead violation in {source_type} ({record_id}): "
            f"observed_at={observed_at.isoformat()} > as_of_time={as_of_time.isoformat()}"
        )


class AppendOnlyViolationError(RuntimeError):
    """尝试覆盖或篡改 append-only Prediction 记录时抛出的异常。"""


def ensure_utc(dt: datetime) -> datetime:
    """将 datetime 统一转换为 UTC aware datetime；naive 默认视作 UTC。"""
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


class EventSnapshotItem(BaseModel):
    """用于预测快照的事件输入契约。"""

    model_config = ConfigDict(extra="forbid")

    event_id: str | int
    ticker: str | None = None
    polarity: Literal["positive", "negative", "neutral"] = "neutral"
    severity: Literal["S1", "S2", "S3", "low", "medium", "high"] = "medium"
    confidence: float = Field(default=0.5, ge=0.0, le=1.0)
    headline: str = ""
    observed_at: datetime
    effective_at: datetime | None = None
    published_at: datetime | None = None


class MarketObservationInput(BaseModel):
    """用于预测快照的行情观测输入契约。"""

    model_config = ConfigDict(extra="forbid")

    ticker: str = Field(min_length=1)
    security_id: int = Field(ge=1)
    close_price: float = Field(gt=0.0)
    daily_return: float | None = None
    observed_at: datetime
    effective_at: datetime
    published_at: datetime | None = None


class EconomicReleaseInput(BaseModel):
    """用于预测快照的宏观发布/修订输入契约。"""

    model_config = ConfigDict(extra="forbid")

    series_id: str = Field(min_length=1)
    indicator_name: str = Field(min_length=1)
    period_label: str = Field(min_length=1)
    actual_value: float | None = None
    consensus_value: float | None = None
    previous_value: float | None = None
    is_revision: bool = False
    observed_at: datetime
    effective_at: datetime
    published_at: datetime | None = None


class RelationInput(BaseModel):
    """用于预测快照的图谱关系输入契约。"""

    model_config = ConfigDict(extra="forbid")

    relation_id: str | int
    source_ticker: str = Field(min_length=1)
    target_ticker: str = Field(min_length=1)
    relation_type: str = Field(min_length=1)
    strength: float = Field(default=0.5, ge=0.0, le=1.0)
    observed_at: datetime
    effective_at: datetime | None = None
    published_at: datetime | None = None


class ForecastSnapshot(BaseModel):
    """通过防前视校验后的冻结预测快照。"""

    model_config = ConfigDict(extra="forbid")

    as_of_time: datetime
    events: list[EventSnapshotItem] = Field(default_factory=list)
    market_observations: list[MarketObservationInput] = Field(default_factory=list)
    economic_releases: list[EconomicReleaseInput] = Field(default_factory=list)
    relations: list[RelationInput] = Field(default_factory=list)


class GeneratedPrediction(BaseModel):
    """引擎生成的结构化预测结果。"""

    model_config = ConfigDict(extra="forbid")

    prediction_key: str = Field(min_length=1)
    ticker: str = Field(min_length=1)
    security_id: int = Field(ge=1)
    event_id: int | None = None
    horizon_days: int = Field(ge=1)
    direction: Direction
    probability: float = Field(ge=0.0, le=1.0)
    expected_return: float
    thesis: str = Field(min_length=1)
    model_id: str = Field(min_length=1)
    status: str = "active"
    as_of_time: datetime
    target_at: datetime
    baselines: dict[str, BaselinePrediction]
    reliability: ForecastReliabilityProfile | None = None
    feature_snapshot: dict[str, Any] = Field(default_factory=dict)
    shadow_outputs: dict[str, Any] = Field(default_factory=dict)


_SEVERITY_WEIGHT: dict[str, float] = {
    "S1": 0.008,
    "high": 0.006,
    "S2": 0.004,
    "medium": 0.003,
    "S3": 0.0015,
    "low": 0.001,
}


class ForecastEngine:
    """防前视预测引擎：强制校验双时间边界并生成 append-only T3 预测。"""

    def __init__(self, *, flat_threshold: float = 0.001) -> None:
        self._flat_threshold = flat_threshold

    def validate_no_lookahead(
        self,
        as_of_time: datetime,
        *,
        events: Sequence[EventSnapshotItem] = (),
        market_observations: Sequence[MarketObservationInput] = (),
        economic_releases: Sequence[EconomicReleaseInput] = (),
        relations: Sequence[RelationInput] = (),
    ) -> ForecastSnapshot:
        """硬性校验所有输入事件/行情/宏观修订/关系满足 observed_at <= as_of_time。"""
        as_of_utc = ensure_utc(as_of_time)

        for ev in events:
            obs_utc = ensure_utc(ev.observed_at)
            if obs_utc > as_of_utc:
                raise LookaheadViolationError(
                    source_type="event",
                    record_id=str(ev.event_id),
                    observed_at=obs_utc,
                    as_of_time=as_of_utc,
                )

        for obs in market_observations:
            obs_utc = ensure_utc(obs.observed_at)
            if obs_utc > as_of_utc:
                raise LookaheadViolationError(
                    source_type="market_observation",
                    record_id=f"{obs.ticker}@{obs.effective_at.isoformat()}",
                    observed_at=obs_utc,
                    as_of_time=as_of_utc,
                )

        for rel in economic_releases:
            obs_utc = ensure_utc(rel.observed_at)
            if obs_utc > as_of_utc:
                kind = "economic_revision" if rel.is_revision else "economic_release"
                raise LookaheadViolationError(
                    source_type=kind,
                    record_id=f"{rel.series_id}:{rel.period_label}",
                    observed_at=obs_utc,
                    as_of_time=as_of_utc,
                )

        for edge in relations:
            obs_utc = ensure_utc(edge.observed_at)
            if obs_utc > as_of_utc:
                raise LookaheadViolationError(
                    source_type="relationship",
                    record_id=str(edge.relation_id),
                    observed_at=obs_utc,
                    as_of_time=as_of_utc,
                )

        return ForecastSnapshot(
            as_of_time=as_of_utc,
            events=list(events),
            market_observations=list(market_observations),
            economic_releases=list(economic_releases),
            relations=list(relations),
        )

    def _extract_returns(self, obs_list: Sequence[MarketObservationInput]) -> list[float]:
        ordered = sorted(
            obs_list,
            key=lambda o: (ensure_utc(o.effective_at), ensure_utc(o.observed_at)),
        )
        returns: list[float] = []
        prev_close: float | None = None
        for obs in ordered:
            if obs.daily_return is not None:
                returns.append(obs.daily_return)
            elif prev_close is not None and prev_close > 0.0:
                returns.append((obs.close_price - prev_close) / prev_close)
            prev_close = obs.close_price
        return returns if returns else [0.0]

    def _compute_signal(
        self,
        ticker: str,
        snapshot: ForecastSnapshot,
        baselines: dict[str, BaselinePrediction],
    ) -> tuple[Direction, float, float, str, int | None]:
        base_ret = baselines["hist_vol_band"].expected_return

        event_signal = 0.0
        primary_event_id: int | None = None
        relevant_events = [
            ev for ev in snapshot.events if ev.ticker is None or ev.ticker.upper() == ticker
        ]
        for ev in relevant_events:
            sign = (
                1.0
                if ev.polarity == "positive"
                else (-1.0 if ev.polarity == "negative" else 0.0)
            )
            weight = _SEVERITY_WEIGHT.get(ev.severity, 0.002)
            event_signal += sign * weight * ev.confidence
            if primary_event_id is None and isinstance(ev.event_id, int):
                primary_event_id = ev.event_id

        macro_signal = 0.0
        for rel in snapshot.economic_releases:
            if rel.actual_value is not None and rel.consensus_value is not None:
                denom = abs(rel.consensus_value) if abs(rel.consensus_value) > 1e-6 else 1.0
                surprise = (rel.actual_value - rel.consensus_value) / denom
                macro_signal += max(-0.005, min(0.005, surprise * 0.002))

        relation_signal = 0.0
        for edge in snapshot.relations:
            if edge.target_ticker.upper() == ticker:
                relation_signal += 0.001 * edge.strength

        expected_ret = 0.5 * base_ret + event_signal + macro_signal + relation_signal
        direction = classify_direction(expected_ret, flat_threshold=self._flat_threshold)

        vol = baselines["hist_vol_band"].volatility or 0.01
        if direction == "flat":
            probability = 0.5
        else:
            z = min(abs(expected_ret) / max(vol, 1e-4), 3.0) / 3.0
            probability = max(0.51, min(0.92, 0.52 + 0.35 * z))

        thesis = (
            f"T3 {ticker} @ {snapshot.as_of_time.isoformat()}: "
            f"dir={direction}, exp_ret={expected_ret:.4%}, "
            f"events={len(relevant_events)}, macro={len(snapshot.economic_releases)}, "
            f"relations={len(snapshot.relations)}"
        )
        return direction, probability, expected_ret, thesis, primary_event_id

    def generate_t3_forecasts(
        self,
        as_of_time: datetime,
        *,
        tickers: Sequence[str] = T3_TICKERS,
        horizon_days: int = 1,
        model_id: str = "fcos-f1-v1",
        events: Sequence[EventSnapshotItem] = (),
        market_observations: Sequence[MarketObservationInput] = (),
        economic_releases: Sequence[EconomicReleaseInput] = (),
        relations: Sequence[RelationInput] = (),
        session: Session | None = None,
    ) -> list[GeneratedPrediction]:
        """校验防前视后，为 T3 标的生成（并可选持久化）append-only 预测记录。"""
        snapshot = self.validate_no_lookahead(
            as_of_time,
            events=events,
            market_observations=market_observations,
            economic_releases=economic_releases,
            relations=relations,
        )
        as_of_utc = snapshot.as_of_time
        target_at = as_of_utc + timedelta(days=horizon_days)

        obs_by_ticker: dict[str, list[MarketObservationInput]] = {}
        for obs in snapshot.market_observations:
            obs_by_ticker.setdefault(obs.ticker.upper(), []).append(obs)

        results: list[GeneratedPrediction] = []
        for raw_ticker in tickers:
            ticker = raw_ticker.upper()
            ticker_obs = obs_by_ticker.get(ticker, [])
            if not ticker_obs:
                raise ValueError(f"No market observations available for ticker {ticker}")

            ordered_obs = sorted(
                ticker_obs,
                key=lambda o: (ensure_utc(o.effective_at), ensure_utc(o.observed_at)),
            )
            security_id = ordered_obs[-1].security_id
            returns = self._extract_returns(ordered_obs)
            baselines = compute_all_baselines(returns, flat_threshold=self._flat_threshold)

            direction, probability, expected_ret, thesis, primary_event_id = self._compute_signal(
                ticker, snapshot, baselines
            )

            # Shadow 观测层：纯因果体制快照 + 对照 SPY 的四组 Beta 对比（不修改生产预测值）
            daily_bars = [
                DailyBarPoint(
                    effective_at=ensure_utc(o.effective_at),
                    observed_at=ensure_utc(o.observed_at),
                    close_price=o.close_price,
                    daily_return=o.daily_return,
                )
                for o in ordered_obs
            ]
            regime_snap = infer_market_regime(
                ticker=ticker,
                bars=daily_bars,
                as_of_time=as_of_utc,
            )
            shadow_payload: dict[str, Any] = {
                "regime": regime_snap.model_dump(mode="json"),
            }
            if ticker != "SPY" and "SPY" in obs_by_ticker:
                target_ret_pts = self._to_return_points(ordered_obs)
                bench_obs = sorted(
                    obs_by_ticker["SPY"],
                    key=lambda o: (ensure_utc(o.effective_at), ensure_utc(o.observed_at)),
                )
                bench_ret_pts = self._to_return_points(bench_obs)
                beta_suite = estimate_beta_suite(
                    ticker=ticker,
                    benchmark_ticker="SPY",
                    target_points=target_ret_pts,
                    benchmark_points=bench_ret_pts,
                    as_of_time=as_of_utc,
                )
                shadow_payload["beta_comparison"] = beta_suite.model_dump(mode="json")

            feature_snapshot: dict[str, Any] = {
                "schema_version": "fcos-feature-snapshot-v1",
                "as_of_time": as_of_utc.isoformat(),
                "ticker": ticker,
                "horizon_days": horizon_days,
                "model_id": model_id,
                "n_market_observations": len(ordered_obs),
                "n_events": len(snapshot.events),
                "n_economic_releases": len(snapshot.economic_releases),
                "n_relations": len(snapshot.relations),
                "hist_vol_band_expected_return": baselines["hist_vol_band"].expected_return,
                "hist_vol_band_volatility": baselines["hist_vol_band"].volatility,
                "ewma_volatility": regime_snap.ewma_volatility,
                "vol_quantile_regime": regime_snap.vol_quantile_regime,
            }
            reliability = build_reliability_profile(
                is_calibrated=False,
                effective_sample_size=0.0,
                evidence_tier="macro_only",
                regime_uncertainty=regime_snap.regime_uncertainty,
            )

            prediction_key = (
                f"{ticker}:{as_of_utc.strftime('%Y%m%dT%H%M%SZ')}:h{horizon_days}:{model_id}"
            )
            generated = GeneratedPrediction(
                prediction_key=prediction_key,
                ticker=ticker,
                security_id=security_id,
                event_id=primary_event_id,
                horizon_days=horizon_days,
                direction=direction,
                probability=probability,
                expected_return=expected_ret,
                thesis=thesis,
                model_id=model_id,
                status="active",
                as_of_time=as_of_utc,
                target_at=target_at,
                baselines=baselines,
                reliability=reliability,
                feature_snapshot=feature_snapshot,
                shadow_outputs=shadow_payload,
            )
            if session is not None:
                self.persist_prediction(session, generated)
            results.append(generated)

        return results

    @staticmethod
    def _to_return_points(obs_list: Sequence[MarketObservationInput]) -> list[ReturnPoint]:
        ordered = sorted(
            obs_list,
            key=lambda o: (ensure_utc(o.effective_at), ensure_utc(o.observed_at)),
        )
        points: list[ReturnPoint] = []
        prev_close: float | None = None
        for obs in ordered:
            ret: float | None = None
            if obs.daily_return is not None:
                ret = obs.daily_return
            elif prev_close is not None and prev_close > 0.0:
                ret = (obs.close_price - prev_close) / prev_close
            prev_close = obs.close_price
            if ret is not None:
                points.append(
                    ReturnPoint(
                        effective_date=ensure_utc(obs.effective_at).date(),
                        daily_return=ret,
                        observed_at=ensure_utc(obs.observed_at),
                    )
                )
        return points

    def persist_prediction(self, session: Session, pred: GeneratedPrediction) -> Prediction:
        """将预测以 append-only 方式写入 predictions 表；禁止覆盖已有 prediction_key。"""
        existing = session.scalar(
            select(Prediction).where(Prediction.prediction_key == pred.prediction_key)
        )
        if existing is not None:
            raise AppendOnlyViolationError(
                f"Prediction {pred.prediction_key!r} already exists; overwrite is forbidden"
            )

        row = Prediction(
            prediction_key=pred.prediction_key,
            event_id=pred.event_id,
            security_id=pred.security_id,
            horizon_days=pred.horizon_days,
            direction=pred.direction,
            probability=pred.probability,
            expected_return=pred.expected_return,
            thesis=pred.thesis,
            model_id=pred.model_id,
            status=pred.status,
            target_at=pred.target_at,
            feature_snapshot_json=pred.feature_snapshot or None,
            shadow_outputs_json=pred.shadow_outputs or None,
            published_at=pred.as_of_time,
            effective_at=pred.as_of_time,
            observed_at=pred.as_of_time,
        )
        session.add(row)
        session.flush()
        return row

    def append_revision(
        self,
        session: Session,
        *,
        prediction_id: int,
        direction: Direction,
        probability: float,
        expected_return: float | None,
        reason: str,
        observed_at: datetime,
        as_of_time: datetime,
        trigger_event_id: int | None = None,
    ) -> PredictionRevision:
        """追加预测修订版本，保留原始 Prediction 记录不被覆盖。"""
        obs_utc = ensure_utc(observed_at)
        as_of_utc = ensure_utc(as_of_time)
        if obs_utc > as_of_utc:
            raise LookaheadViolationError(
                source_type="prediction_revision",
                record_id=str(prediction_id),
                observed_at=obs_utc,
                as_of_time=as_of_utc,
            )

        max_rev = session.scalar(
            select(func.max(PredictionRevision.revision_no)).where(
                PredictionRevision.prediction_id == prediction_id
            )
        )
        next_rev = (max_rev or 0) + 1
        revision = PredictionRevision(
            prediction_id=prediction_id,
            revision_no=next_rev,
            direction=direction,
            probability=probability,
            expected_return=expected_return,
            reason=reason,
            trigger_event_id=trigger_event_id,
            published_at=as_of_utc,
            effective_at=as_of_utc,
            observed_at=obs_utc,
        )
        session.add(revision)
        session.flush()
        return revision
