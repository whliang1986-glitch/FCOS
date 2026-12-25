"""Phase F2-01 测试：SCIIE 接入 T1 个股盘前预测、防前视关系拦截、SPCX 上市前边界与低流动性降级。"""

from __future__ import annotations

from collections.abc import Iterator
from datetime import UTC, date, datetime, timedelta

import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session, sessionmaker

import domain.models.governance  # noqa: F401
import domain.models.ingestion  # noqa: F401
import domain.models.intelligence  # noqa: F401
import domain.models.market_forecast  # noqa: F401
import domain.models.universe  # noqa: F401
from domain.models.base import Base
from domain.models.intelligence import Relation, RelationVersion
from domain.models.market_forecast import Prediction
from domain.models.universe import Security
from forecast.engine import (
    EventSnapshotItem,
    LookaheadViolationError,
    MarketObservationInput,
    RelationInput,
)
from forecast.equity_forecaster import EquityEventContext, EquityEventForecaster
from importers.graph_seed import DEFAULT_GRAPH_SEED_PATH, import_seed_graph
from importers.universe_importer import (
    DEFAULT_SEED_PATH,
    DEFAULT_TAXONOMY_PATH,
    commit_universe_import,
)
from pipeline.pricing_state import PricingWindowInput


@pytest.fixture()
def seeded_session() -> Iterator[Session]:
    """创建已导入 109 研究宇宙与 T1 种子图谱的 SQLite 内存库会话。"""
    engine = create_engine("sqlite:///:memory:", future=True)
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, expire_on_commit=False)
    with factory() as session:
        commit_universe_import(session, DEFAULT_SEED_PATH, DEFAULT_TAXONOMY_PATH)
        import_seed_graph(session, DEFAULT_GRAPH_SEED_PATH)
        yield session
    engine.dispose()


def _security_id_by_ticker(session: Session, ticker: str) -> int:
    sec_id = session.scalar(select(Security.id).where(Security.ticker == ticker))
    assert sec_id is not None, f"Security for ticker {ticker} not found"
    return int(sec_id)


def _build_obs(
    session: Session,
    ticker: str,
    as_of: datetime,
    returns: list[float] | None = None,
) -> list[MarketObservationInput]:
    sec_id = _security_id_by_ticker(session, ticker)
    rets = returns or [0.004, -0.003, 0.006, 0.002]
    price = 120.0
    items: list[MarketObservationInput] = []
    for idx, r in enumerate(rets, start=1):
        t_obs = as_of - timedelta(days=len(rets) + 1 - idx)
        price *= 1.0 + r
        items.append(
            MarketObservationInput(
                ticker=ticker,
                security_id=sec_id,
                close_price=round(price, 4),
                daily_return=r,
                observed_at=t_obs,
                effective_at=t_obs,
                published_at=t_obs,
            )
        )
    return items


def test_tsm_to_nvda_supply_chain_triggers_t1_premarket_forecast(
    seeded_session: Session,
) -> None:
    """验证 TSM -> NVDA 供应链传导触发 T1 个股盘前预测，含 Beta 剥离与持久化。"""
    as_of = datetime(2026, 11, 16, 13, 30, tzinfo=UTC)  # 08:30 ET 盘前
    forecaster = EquityEventForecaster(seeded_session)

    event = EquityEventContext(
        source_ticker="TSM",
        event_type="supply_constraint",
        shock_direction="negative",
        shock_severity=0.90,
        event_evidence_tier="A",
        event_summary="TSM CoWoS 封装产能受限，影响下游 AI GPU 交付",
        observed_at=as_of - timedelta(hours=2),
        max_hops=2,
    )

    obs = _build_obs(seeded_session, "NVDA", as_of)
    # 盘前流动性达标（adv20_ratio = 0.02 >= 0.005），但超额收益尚未充分定价（unpriced）
    nvda_window = PricingWindowInput(
        ticker="NVDA",
        benchmark_ticker="QQQ",
        session="premarket",
        window_dollar_volume=2_000_000.0,
        adv20_dollar_volume=100_000_000.0,
        target_return=-0.006,
        benchmark_return=-0.002,
        beta=1.5,
        historical_volatility=0.02,
        expected_direction="unknown",
        has_sufficient_expectation_context=True,
    )

    result = forecaster.generate_t1_forecasts(
        as_of,
        event=event,
        target_tickers=["NVDA"],
        market_observations=obs,
        pricing_windows={"NVDA": nvda_window},
        persist=True,
    )

    assert result.source_ticker == "TSM"
    assert len(result.forecasts) == 1

    nvda_fc = result.forecasts[0]
    assert nvda_fc.ticker == "NVDA"
    assert nvda_fc.context.min_hop_count == 1
    assert nvda_fc.context.path_evidence_tier in ("A", "B")
    assert nvda_fc.context.is_liquid is True
    assert nvda_fc.context.low_liquidity_restricted is False
    assert nvda_fc.context.pricing_state == "unpriced"
    # Beta 剥离: alpha = -0.006 - 1.5 * (-0.002) = -0.003
    assert nvda_fc.pricing_assessment.alpha == pytest.approx(-0.003)
    assert nvda_fc.prediction.direction == "down"
    assert nvda_fc.prediction.probability > 0.51
    assert nvda_fc.prediction.expected_return < 0.0

    # 验证 append-only 写入 predictions 表
    persisted = seeded_session.scalar(
        select(Prediction).where(
            Prediction.prediction_key == nvda_fc.prediction.prediction_key
        )
    )
    assert persisted is not None
    assert persisted.direction == "down"


def test_lookahead_relation_injection_raises_error(seeded_session: Session) -> None:
    """必败测试：注入 observed_at > as_of_time 的前视关系或事件必须触发 LookaheadViolationError。"""
    as_of = datetime(2026, 11, 16, 13, 30, tzinfo=UTC)
    future_time = as_of + timedelta(minutes=1)
    forecaster = EquityEventForecaster(seeded_session)

    valid_event = EquityEventContext(
        source_ticker="TSM",
        observed_at=as_of - timedelta(hours=1),
    )
    obs = _build_obs(seeded_session, "NVDA", as_of)

    # 1. 前视关系注入拦截
    future_relation = RelationInput(
        relation_id="rel-future-1",
        source_ticker="TSM",
        target_ticker="NVDA",
        relation_type="SUPPLIES_TO",
        strength=0.9,
        observed_at=future_time,
    )
    with pytest.raises(LookaheadViolationError) as exc_info:
        forecaster.generate_t1_forecasts(
            as_of,
            event=valid_event,
            target_tickers=["NVDA"],
            market_observations=obs,
            relations=[future_relation],
        )
    assert exc_info.value.source_type == "relationship"

    # 2. 触发事件本身前视拦截
    future_event = EquityEventContext(
        source_ticker="TSM",
        event_id=888,
        observed_at=future_time,
    )
    with pytest.raises(LookaheadViolationError) as exc_ev:
        forecaster.generate_t1_forecasts(
            as_of,
            event=future_event,
            target_tickers=["NVDA"],
            market_observations=obs,
        )
    assert exc_ev.value.source_type == "event"


def test_future_db_relation_version_is_excluded_from_sciie(seeded_session: Session) -> None:
    """验证数据库中 observed_at > as_of_time 的新增关系边不会泄漏到 SCIIE 传导预测中。"""
    as_of = datetime(2026, 11, 16, 13, 30, tzinfo=UTC)
    # 构造一条仅在未来时间才观测到的关系 TSM -> LMT（种子图中无此边）
    tsm_eid = seeded_session.scalar(select(Security.entity_id).where(Security.ticker == "TSM"))
    lmt_eid = seeded_session.scalar(select(Security.entity_id).where(Security.ticker == "LMT"))
    assert tsm_eid is not None and lmt_eid is not None

    rel = Relation(
        source_entity_id=int(tsm_eid),
        target_entity_id=int(lmt_eid),
        relation_type="FOUNDRY_SUPPLIER",
        current_version=1,
        is_active=True,
    )
    seeded_session.add(rel)
    seeded_session.flush()
    seeded_session.add(
        RelationVersion(
            relation_id=rel.id,
            version=1,
            evidence_tier="A",
            weight=0.95,
            confidence=0.95,
            attributes_json={"bottleneck_factor": 0.9, "lag_days": 5, "mechanism": "future"},
            observed_at=as_of + timedelta(days=1),
            effective_at=as_of + timedelta(days=1),
            published_at=as_of + timedelta(days=1),
        )
    )
    seeded_session.commit()

    forecaster = EquityEventForecaster(seeded_session)
    result = forecaster.generate_t1_forecasts(
        as_of,
        event=EquityEventContext(source_ticker="TSM", observed_at=as_of - timedelta(hours=1)),
        target_tickers=["LMT"],
        market_observations=_build_obs(seeded_session, "LMT", as_of),
    )
    assert result.forecasts == []


def test_spcx_pre_ipo_boundary_enforced(seeded_session: Session) -> None:
    """验证 SPCX 在 2026-06-12 上市前的预测请求、行情与关系均触发 LookaheadViolationError。"""
    forecaster = EquityEventForecaster(seeded_session)
    spcx_sec = forecaster.get_t1_security("SPCX")
    assert spcx_sec is not None
    assert spcx_sec.ipo_date == date(2026, 6, 12)

    pre_ipo_as_of = datetime(2026, 6, 11, 13, 30, tzinfo=UTC)
    valid_tsm_event = EquityEventContext(
        source_ticker="TSM",
        observed_at=pre_ipo_as_of - timedelta(hours=1),
    )

    # 1. 上市前针对 SPCX 发起 T1 预测 -> 触发 LookaheadViolationError
    with pytest.raises(LookaheadViolationError) as exc_target:
        forecaster.generate_t1_forecasts(
            pre_ipo_as_of,
            event=valid_tsm_event,
            target_tickers=["SPCX"],
        )
    assert exc_target.value.source_type == "ipo_date"

    # 2. 上市前以 SPCX 作为源事件标的 -> 触发 LookaheadViolationError
    with pytest.raises(LookaheadViolationError) as exc_source:
        forecaster.generate_t1_forecasts(
            pre_ipo_as_of,
            event=EquityEventContext(
                source_ticker="SPCX",
                observed_at=pre_ipo_as_of - timedelta(hours=1),
            ),
        )
    assert exc_source.value.source_type == "event_pre_ipo"

    # 3. 即使 as_of 在上市后，但混入 2026-06-12 前的 SPCX 行情或事件 -> 触发 LookaheadViolationError
    post_ipo_as_of = datetime(2026, 6, 15, 13, 30, tzinfo=UTC)
    pre_ipo_obs = MarketObservationInput(
        ticker="SPCX",
        security_id=int(spcx_sec.id),
        close_price=100.0,
        daily_return=0.01,
        observed_at=datetime(2026, 6, 11, 20, 0, tzinfo=UTC),
        effective_at=datetime(2026, 6, 11, 20, 0, tzinfo=UTC),
    )
    with pytest.raises(LookaheadViolationError) as exc_obs:
        forecaster.generate_t1_forecasts(
            post_ipo_as_of,
            event=EquityEventContext(
                source_ticker="TSM",
                observed_at=post_ipo_as_of - timedelta(hours=1),
            ),
            market_observations=[pre_ipo_obs],
        )
    assert exc_obs.value.source_type == "market_observation_pre_ipo"

    pre_ipo_ev = EventSnapshotItem(
        event_id=777,
        ticker="SPCX",
        polarity="positive",
        observed_at=datetime(2026, 6, 10, 12, 0, tzinfo=UTC),
    )
    with pytest.raises(LookaheadViolationError) as exc_ev_pre:
        forecaster.generate_t1_forecasts(
            post_ipo_as_of,
            event=EquityEventContext(
                source_ticker="TSM",
                observed_at=post_ipo_as_of - timedelta(hours=1),
            ),
            events=[pre_ipo_ev],
        )
    assert exc_ev_pre.value.source_type == "event_pre_ipo"


def test_premarket_low_liquidity_downgrades_forecast(seeded_session: Session) -> None:
    """验证盘前成交额未达流动性门槛时，强制标注流动性不足限制且不输出高置信方向判断。"""
    as_of = datetime(2026, 11, 16, 13, 30, tzinfo=UTC)
    forecaster = EquityEventForecaster(seeded_session)

    event = EquityEventContext(
        source_ticker="TSM",
        event_type="supply_constraint",
        shock_direction="negative",
        shock_severity=0.95,
        event_evidence_tier="A",
        observed_at=as_of - timedelta(hours=1),
    )
    obs = _build_obs(seeded_session, "NVDA", as_of)

    # adv20_ratio = 200_000 / 100_000_000 = 0.002 < 0.005 -> indeterminate_low_liquidity
    low_liq_window = PricingWindowInput(
        ticker="NVDA",
        benchmark_ticker="QQQ",
        session="premarket",
        window_dollar_volume=200_000.0,
        adv20_dollar_volume=100_000_000.0,
        target_return=-0.04,
        benchmark_return=-0.002,
        beta=1.5,
        historical_volatility=0.02,
    )

    result = forecaster.generate_t1_forecasts(
        as_of,
        event=event,
        target_tickers=["NVDA"],
        market_observations=obs,
        pricing_windows={"NVDA": low_liq_window},
    )

    assert len(result.forecasts) == 1
    fc = result.forecasts[0]
    assert fc.pricing_assessment.pricing_state == "indeterminate_low_liquidity"
    assert fc.context.pricing_state == "indeterminate_low_liquidity"
    assert fc.context.is_liquid is False
    assert fc.context.low_liquidity_restricted is True
    assert fc.context.liquidity_restriction_note is not None
    assert "流动性不足" in fc.context.liquidity_restriction_note
    assert "indeterminate_low_liquidity" in fc.context.risk_notes
    assert "流动性不足" in fc.prediction.thesis

    # 不输出高置信方向判断
    assert fc.prediction.direction == "flat"
    assert fc.prediction.probability == 0.5
    assert fc.prediction.expected_return == 0.0
