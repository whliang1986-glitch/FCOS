"""Phase F1-02 & F1-03 测试：朴素基准、防前视注入必败、append-only 与到期验证排名抑制。"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session, sessionmaker

import domain.models.governance  # noqa: F401
import domain.models.ingestion  # noqa: F401
import domain.models.intelligence  # noqa: F401
import domain.models.market_forecast  # noqa: F401
import domain.models.universe  # noqa: F401
from domain.models.base import Base
from domain.models.market_forecast import Evaluation, Outcome, Prediction, PredictionRevision
from domain.models.universe import Entity, Security
from forecast.baselines import (
    compute_all_baselines,
    hist_vol_band,
    hold_benchmark,
    same_as_prev_day,
)
from forecast.engine import (
    T3_TICKERS,
    AppendOnlyViolationError,
    EconomicReleaseInput,
    EventSnapshotItem,
    ForecastEngine,
    LookaheadViolationError,
    MarketObservationInput,
    RelationInput,
)
from forecast.verifier import OutcomeVerifier, SettlementResult


def _make_session() -> Session:
    engine = create_engine("sqlite:///:memory:", future=True)
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, future=True)
    return factory()


def _seed_t3_securities(session: Session) -> dict[str, int]:
    mapping: dict[str, int] = {}
    for idx, ticker in enumerate(T3_TICKERS, start=1):
        entity = Entity(canonical_name=f"{ticker} Trust", entity_type="ETF", is_public=True)
        session.add(entity)
        session.flush()
        sec = Security(
            entity_id=entity.id,
            ticker=ticker,
            exchange="ARCX" if ticker != "QQQ" else "XNAS",
            asset_type="ETF",
            currency="USD",
        )
        session.add(sec)
        session.flush()
        mapping[ticker] = sec.id
        assert sec.id == idx
    session.commit()
    return mapping


def _build_valid_t3_observations(
    as_of: datetime,
    sec_ids: dict[str, int],
) -> list[MarketObservationInput]:
    observations: list[MarketObservationInput] = []
    base_prices = {"SPY": 500.0, "QQQ": 430.0, "IWM": 210.0, "DRAM": 42.0}
    daily_rets = [0.005, -0.002, 0.008, 0.004]
    for ticker, sec_id in sec_ids.items():
        price = base_prices[ticker]
        for day_offset, ret in enumerate(daily_rets, start=1):
            t_obs = as_of - timedelta(days=len(daily_rets) + 1 - day_offset)
            price = price * (1.0 + ret)
            observations.append(
                MarketObservationInput(
                    ticker=ticker,
                    security_id=sec_id,
                    close_price=round(price, 4),
                    daily_return=ret,
                    observed_at=t_obs,
                    effective_at=t_obs,
                    published_at=t_obs,
                )
            )
    return observations


def test_baselines_behavior() -> None:
    hold = hold_benchmark()
    assert hold.name == "hold_benchmark"
    assert hold.direction == "flat"
    assert hold.expected_return == 0.0
    assert hold.probability == 0.5

    prev_up = same_as_prev_day(0.015)
    assert prev_up.direction == "up"
    assert prev_up.expected_return == pytest.approx(0.015)

    prev_down = same_as_prev_day(-0.02)
    assert prev_down.direction == "down"

    prev_flat = same_as_prev_day(0.0002)
    assert prev_flat.direction == "flat"

    vol = hist_vol_band([0.01, 0.02, -0.01, 0.02], band_multiplier=1.5)
    assert vol.name == "hist_vol_band"
    assert vol.lower_bound is not None and vol.upper_bound is not None
    assert vol.lower_bound < vol.expected_return < vol.upper_bound
    assert vol.volatility is not None and vol.volatility > 0.0

    with pytest.raises(ValueError, match="at least one"):
        hist_vol_band([])

    all_b = compute_all_baselines([0.01, 0.02, 0.015])
    assert set(all_b.keys()) == {"hold_benchmark", "same_as_prev_day", "hist_vol_band"}


@pytest.mark.parametrize(
    "bad_source",
    ["event", "market_observation", "economic_revision", "relationship"],
)
def test_lookahead_injection_must_fail(bad_source: str) -> None:
    """必败测试：任何 observed_at > as_of_time 的前视注入必须立即抛出 LookaheadViolationError。"""
    session = _make_session()
    sec_ids = _seed_t3_securities(session)
    as_of = datetime(2026, 11, 16, 13, 30, tzinfo=UTC)  # 08:30 ET
    future_obs_time = as_of + timedelta(minutes=1)

    obs = _build_valid_t3_observations(as_of, sec_ids)
    events = [
        EventSnapshotItem(
            event_id=1,
            ticker="SPY",
            polarity="positive",
            severity="S2",
            confidence=0.8,
            observed_at=as_of - timedelta(hours=1),
        )
    ]
    macro: list[EconomicReleaseInput] = []
    relations: list[RelationInput] = []

    if bad_source == "event":
        events.append(
            EventSnapshotItem(
                event_id=999,
                ticker="QQQ",
                polarity="negative",
                severity="S1",
                confidence=0.9,
                observed_at=future_obs_time,
            )
        )
    elif bad_source == "market_observation":
        obs.append(
            MarketObservationInput(
                ticker="SPY",
                security_id=sec_ids["SPY"],
                close_price=520.0,
                daily_return=0.02,
                observed_at=future_obs_time,
                effective_at=as_of,
            )
        )
    elif bad_source == "economic_revision":
        macro.append(
            EconomicReleaseInput(
                series_id="CPIAUCSL",
                indicator_name="US CPI",
                period_label="2026-10",
                actual_value=3.1,
                consensus_value=2.9,
                is_revision=True,
                observed_at=future_obs_time,
                effective_at=as_of - timedelta(days=5),
            )
        )
    elif bad_source == "relationship":
        relations.append(
            RelationInput(
                relation_id=888,
                source_ticker="MU",
                target_ticker="DRAM",
                relation_type="SUPPLY_CHAIN",
                strength=0.9,
                observed_at=future_obs_time,
            )
        )

    engine = ForecastEngine()
    with pytest.raises(LookaheadViolationError) as exc_info:
        engine.generate_t3_forecasts(
            as_of,
            events=events,
            market_observations=obs,
            economic_releases=macro,
            relations=relations,
            session=session,
        )

    assert exc_info.value.source_type == bad_source
    # 拒绝生成并拒绝落库任何预测
    persisted = session.scalars(select(Prediction)).all()
    assert persisted == []


def test_t3_forecast_generation_and_append_only() -> None:
    session = _make_session()
    sec_ids = _seed_t3_securities(session)
    as_of = datetime(2026, 11, 16, 13, 30, tzinfo=UTC)
    obs = _build_valid_t3_observations(as_of, sec_ids)

    engine = ForecastEngine()
    generated = engine.generate_t3_forecasts(
        as_of,
        horizon_days=1,
        market_observations=obs,
        session=session,
    )
    session.commit()

    assert [g.ticker for g in generated] == ["SPY", "QQQ", "IWM", "DRAM"]
    rows = session.scalars(select(Prediction).order_by(Prediction.id)).all()
    assert len(rows) == 4
    original_direction = rows[0].direction
    original_prob = rows[0].probability

    # 尝试覆盖同一 prediction_key 必须抛出 AppendOnlyViolationError
    with pytest.raises(AppendOnlyViolationError):
        engine.persist_prediction(session, generated[0])

    # 追加修订版本不覆盖原 Prediction，且同样受防前视约束
    rev = engine.append_revision(
        session,
        prediction_id=rows[0].id,
        direction="down",
        probability=0.62,
        expected_return=-0.004,
        reason="Updated macro view",
        observed_at=as_of + timedelta(hours=2),
        as_of_time=as_of + timedelta(hours=2),
    )
    session.commit()
    assert rev.revision_no == 1

    with pytest.raises(LookaheadViolationError):
        engine.append_revision(
            session,
            prediction_id=rows[0].id,
            direction="up",
            probability=0.70,
            expected_return=0.005,
            reason="Future leak revision",
            observed_at=as_of + timedelta(hours=5),
            as_of_time=as_of + timedelta(hours=3),
        )

    reloaded = session.scalar(select(Prediction).where(Prediction.id == rows[0].id))
    assert reloaded is not None
    assert reloaded.direction == original_direction
    assert reloaded.probability == original_prob
    revs = session.scalars(select(PredictionRevision)).all()
    assert len(revs) == 1


def test_outcome_verifier_settlement_and_ranking_suppression() -> None:
    session = _make_session()
    sec_ids = _seed_t3_securities(session)
    as_of = datetime(2026, 11, 16, 13, 30, tzinfo=UTC)
    obs = _build_valid_t3_observations(as_of, sec_ids)

    engine = ForecastEngine()
    generated = engine.generate_t3_forecasts(
        as_of,
        horizon_days=1,
        market_observations=obs,
        session=session,
    )
    session.commit()

    pred_rows = session.scalars(select(Prediction).order_by(Prediction.id)).all()
    verifier = OutcomeVerifier()

    # 未到期提前结算必须报错
    with pytest.raises(ValueError, match="before target_at"):
        verifier.settle_prediction(
            prediction=pred_rows[0],
            resolved_at=as_of + timedelta(hours=12),
            realized_return=0.01,
            baselines=generated[0].baselines,
            session=session,
        )

    settlements: list[SettlementResult] = []
    settle_time = as_of + timedelta(days=1, hours=3)
    for pred_row, gen in zip(pred_rows, generated, strict=True):
        res = verifier.settle_prediction(
            prediction=pred_row,
            resolved_at=settle_time,
            realized_return=0.012,
            baselines=gen.baselines,
            session=session,
        )
        settlements.append(res)
    session.commit()

    assert len(session.scalars(select(Outcome)).all()) == 4
    assert len(session.scalars(select(Evaluation)).all()) == 4

    # 样本 < 100：只输出命中数与误差，强制抑制排名结论
    summary_small = verifier.summarize(settlements)
    assert summary_small.sample_count == 4
    assert summary_small.ranking_suppressed is True
    assert summary_small.model_rank is None
    assert summary_small.ranking_conclusion is None
    assert summary_small.ranked_entries == []
    assert summary_small.hit_count >= 0
    assert summary_small.mean_brier_score >= 0.0

    # 99 条样本依然必须抑制排名
    summary_99 = verifier.summarize([settlements[0]] * 99)
    assert summary_99.sample_count == 99
    assert summary_99.ranking_suppressed is True
    assert summary_99.ranking_conclusion is None

    # >= 100 条样本解除抑制并生成排名结论
    summary_100 = verifier.summarize([settlements[0]] * 100)
    assert summary_100.sample_count == 100
    assert summary_100.ranking_suppressed is False
    assert summary_100.model_rank is not None
    assert summary_100.ranking_conclusion is not None
    assert len(summary_100.ranked_entries) == 4
