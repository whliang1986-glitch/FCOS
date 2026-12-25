"""FCOS 西蒙斯量化融合实施方案（v2.1 终稿）全阶段单元测试。

覆盖：
- Stage 0: ConfigService shadow 状态机、predictions 快照持久化、五维可信度向量
- Stage 1: 动态 Beta 四组估计器（未来数据 1e-12 不变性、先验创新防泄露、IPO 短历史降级）、
           市场体制基准与纯因果前向 HMM（未来数据 1e-12 不变性、短历史降级）
- Stage 2: 低频流动性代理（Amihud 自身分位与零成交降级）、经平稳性检验的 OU 价差动力学
- Stage 3: ESS 多维准入门槛、Purged Walk-Forward 零重叠验证、Platt/Isotonic/Ridge 防泄露校准
"""

from __future__ import annotations

import math
from collections.abc import Iterator
from copy import deepcopy
from datetime import UTC, date, datetime, timedelta
from pathlib import Path

import numpy as np
import pytest
import yaml
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.pool import StaticPool
from typer.testing import CliRunner

import domain.models.governance  # noqa: F401
import domain.models.ingestion  # noqa: F401
import domain.models.intelligence  # noqa: F401
import domain.models.market_forecast  # noqa: F401
import domain.models.universe  # noqa: F401
from app.api.main import create_app, get_db
from app.briefing.generator import (
    BriefingEventInput,
    PremarketBriefingGenerator,
    ShadowBriefingObservation,
)
from app.cli import app as cli_app
from app.config_service import ConfigService, ConfigStateError
from domain.models.base import Base
from domain.models.market_forecast import MarketObservation, Prediction
from domain.models.universe import Entity, Security
from forecast.calibration import RidgeSignalCombiner, run_purged_calibration_experiment
from forecast.engine import ForecastEngine, MarketObservationInput
from forecast.evaluation_protocol import (
    LabeledForecastSample,
    build_purged_walk_forward_splits,
    check_calibration_readiness,
    compute_effective_sample_size,
)
from forecast.regime import DailyBarPoint, infer_market_regime
from forecast.reliability import build_reliability_profile
from pipeline.beta_estimators import ReturnPoint, estimate_beta_suite
from pipeline.event_intensity import DeduplicatedEventPoint, evaluate_event_intensity
from pipeline.liquidity_metrics import (
    DailyLiquidityPoint,
    IntradayBarPoint,
    evaluate_liquidity_metrics,
)
from pipeline.pricing_state import PricingWindowInput, evaluate_pricing_state
from pipeline.spread_dynamics import PricePoint, estimate_spread_dynamics

DEFAULT_YAML_PATH = (
    Path(__file__).resolve().parent.parent / "configs" / "default" / "fcos_default.yaml"
)


# ---------------------------------------------------------------------------
# Stage 0: Shadow 状态机、特征快照持久化、五维可信度向量
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("mode", ["memory", "sqlite"])
def test_stage0_config_shadow_lifecycle(mode: str) -> None:
    if mode == "memory":
        svc = ConfigService(session=None)
        engine = None
    else:
        engine = create_engine("sqlite:///:memory:", future=True)
        Base.metadata.create_all(engine)
        session_factory = sessionmaker(bind=engine, expire_on_commit=False)
        session = session_factory()
        svc = ConfigService(session=session)

    try:
        cfg = ConfigService.load_yaml(DEFAULT_YAML_PATH)
        assert cfg.quant_experiments.shadow_mode_enabled is True
        assert cfg.quant_experiments.beta_estimator == "static"

        raw = yaml.safe_load(DEFAULT_YAML_PATH.read_text(encoding="utf-8"))
        v1 = svc.create_draft("fcos_quant", raw, created_by="ada", comment="v1 baseline")
        svc.activate("fcos_quant", v1.version, actor="ada")

        v2_raw = deepcopy(raw)
        v2_raw["quant_experiments"]["beta_estimator"] = "vasicek_shrunk"
        v2 = svc.create_draft("fcos_quant", v2_raw, created_by="ada", comment="v2 shadow")

        v2_shadow = svc.promote_to_shadow("fcos_quant", v2.version, actor="ada")
        assert v2_shadow.status == "shadow"
        shadow_now = svc.get_shadow("fcos_quant")
        assert shadow_now is not None
        assert shadow_now.version == 2
        assert shadow_now.config.quant_experiments.beta_estimator == "vasicek_shrunk"

        # active 仍为 v1，不受 shadow 干扰
        active_now = svc.get_active("fcos_quant")
        assert active_now is not None
        assert active_now.version == 1

        # 不可把 active 直接 promote_to_shadow
        with pytest.raises(ConfigStateError):
            svc.promote_to_shadow("fcos_quant", 1, actor="ada")

        # 从 shadow 晋升至 active，并支持回滚
        v2_active = svc.activate("fcos_quant", 2, actor="ada", comment="passed OOS")
        assert v2_active.status == "active"
        assert svc.get_shadow("fcos_quant") is None

        v3_rb = svc.rollback("fcos_quant", actor="ada", comment="revert to static")
        assert v3_rb.version == 3
        assert v3_rb.rollback_of == 1
        assert v3_rb.config.quant_experiments.beta_estimator == "static"
    finally:
        if engine is not None:
            engine.dispose()


def test_stage0_prediction_snapshot_and_reliability_persisted() -> None:
    engine = create_engine("sqlite:///:memory:", future=True)
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, future=True)

    with factory() as session:
        sec_ids: dict[str, int] = {}
        for ticker in ("SPY", "QQQ"):
            ent = Entity(canonical_name=f"{ticker} ETF", entity_type="ETF", is_public=True)
            session.add(ent)
            session.flush()
            sec = Security(
                entity_id=ent.id,
                ticker=ticker,
                exchange="ARCX",
                asset_type="ETF",
                currency="USD",
            )
            session.add(sec)
            session.flush()
            sec_ids[ticker] = sec.id

        as_of = datetime(2026, 9, 1, 12, 30, tzinfo=UTC)
        obs: list[MarketObservationInput] = []
        rng = np.random.default_rng(7)
        for day_i in range(30):
            ts = as_of - timedelta(days=30 - day_i)
            r_spy = float(rng.normal(0.0005, 0.01))
            r_qqq = 1.25 * r_spy + float(rng.normal(0.0, 0.004))
            obs.append(
                MarketObservationInput(
                    ticker="SPY",
                    security_id=sec_ids["SPY"],
                    close_price=500.0 * (1.0 + 0.001 * day_i),
                    daily_return=r_spy,
                    observed_at=ts,
                    effective_at=ts,
                    published_at=ts,
                )
            )
            obs.append(
                MarketObservationInput(
                    ticker="QQQ",
                    security_id=sec_ids["QQQ"],
                    close_price=430.0 * (1.0 + 0.0012 * day_i),
                    daily_return=r_qqq,
                    observed_at=ts,
                    effective_at=ts,
                    published_at=ts,
                )
            )

        fe = ForecastEngine()
        preds = fe.generate_t3_forecasts(
            as_of,
            tickers=("SPY", "QQQ"),
            market_observations=obs,
            session=session,
        )
        session.commit()

        assert len(preds) == 2
        qqq_pred = next(p for p in preds if p.ticker == "QQQ")
        assert qqq_pred.reliability is not None
        assert qqq_pred.reliability.forecast_reliability == "low_sample"
        assert "regime" in qqq_pred.shadow_outputs
        assert "beta_comparison" in qqq_pred.shadow_outputs
        assert qqq_pred.feature_snapshot["schema_version"] == "fcos-feature-snapshot-v1"

        stored = session.scalar(
            select(Prediction).where(Prediction.prediction_key == qqq_pred.prediction_key)
        )
        assert stored is not None
        assert stored.feature_snapshot_json is not None
        assert stored.shadow_outputs_json is not None
        assert "beta_comparison" in stored.shadow_outputs_json

    engine.dispose()


def test_stage0_reliability_profile_flags_all_risks() -> None:
    prof = build_reliability_profile(
        is_calibrated=False,
        effective_sample_size=12.0,
        pricing_state="indeterminate_low_liquidity",
        is_liquid=False,
        microstructure_warning=True,
        evidence_tier="C",
        regime_uncertainty=0.85,
        beta_quality_status="insufficient_history",
    )
    assert prof.forecast_reliability == "low_sample"
    assert prof.liquidity_risk == "high_low_liquidity"
    assert prof.evidence_quality == "C"
    assert len(prof.caveats) >= 4


# ---------------------------------------------------------------------------
# Stage 1: 动态 Beta 基准组与纯因果前向 HMM（未来数据篡改 1e-12 不变性测试）
# ---------------------------------------------------------------------------


def _make_beta_series(
    n_days: int = 90,
    *,
    true_beta: float = 1.6,
    seed: int = 123,
) -> tuple[list[ReturnPoint], list[ReturnPoint], list[datetime]]:
    rng = np.random.default_rng(seed)
    start_day = date(2026, 1, 2)
    target_pts: list[ReturnPoint] = []
    bench_pts: list[ReturnPoint] = []
    timestamps: list[datetime] = []

    for i in range(n_days):
        d = start_day + timedelta(days=i)
        ts = datetime(d.year, d.month, d.day, 21, 0, tzinfo=UTC)
        r_m = float(rng.normal(0.0004, 0.012))
        r_i = 0.0002 + true_beta * r_m + float(rng.normal(0.0, 0.006))
        bench_pts.append(ReturnPoint(effective_date=d, daily_return=r_m, observed_at=ts))
        target_pts.append(ReturnPoint(effective_date=d, daily_return=r_i, observed_at=ts))
        timestamps.append(ts)
    return target_pts, bench_pts, timestamps


def test_stage1_beta_suite_future_tamper_invariance_1e12() -> None:
    target_pts, bench_pts, timestamps = _make_beta_series(n_days=90, true_beta=1.65)
    as_of_t = timestamps[79]  # 第 80 天

    base_suite = estimate_beta_suite(
        ticker="NVDA",
        benchmark_ticker="SPY",
        target_points=target_pts,
        benchmark_points=bench_pts,
        as_of_time=as_of_t,
    )

    # 篡改第 81~90 天（未来数据）为极端 +50% / -40% 暴涨暴跌
    tampered_target = deepcopy(target_pts)
    tampered_bench = deepcopy(bench_pts)
    for idx in range(80, 90):
        tampered_target[idx] = tampered_target[idx].model_copy(
            update={"daily_return": 0.50 if idx % 2 == 0 else -0.40}
        )
        tampered_bench[idx] = tampered_bench[idx].model_copy(
            update={"daily_return": -0.25 if idx % 2 == 0 else 0.30}
        )

    tampered_suite = estimate_beta_suite(
        ticker="NVDA",
        benchmark_ticker="SPY",
        target_points=tampered_target,
        benchmark_points=tampered_bench,
        as_of_time=as_of_t,
    )

    assert base_suite.aligned_observations == 80
    assert tampered_suite.aligned_observations == 80
    for method in ("static", "rolling_ols", "vasicek_shrunk", "kalman_prior"):
        e1 = base_suite.estimates[method]
        e2 = tampered_suite.estimates[method]
        assert e1.quality_status == "ok"
        assert e2.quality_status == "ok"
        assert e1.prior_beta is not None and e2.prior_beta is not None
        assert e1.posterior_beta is not None and e2.posterior_beta is not None
        assert e1.innovation is not None and e2.innovation is not None
        assert abs(e1.prior_beta - e2.prior_beta) < 1e-12
        assert abs(e1.posterior_beta - e2.posterior_beta) < 1e-12
        assert abs(e1.innovation - e2.innovation) < 1e-12
        if e1.z_score is not None and e2.z_score is not None:
            assert abs(e1.z_score - e2.z_score) < 1e-12

    # 验证动态 Beta 确实向真实值 1.65 收敛（远优于静态 1.0）
    assert abs((base_suite.estimates["rolling_ols"].posterior_beta or 0.0) - 1.65) < 0.25
    assert abs((base_suite.estimates["kalman_prior"].posterior_beta or 0.0) - 1.65) < 0.30


def test_stage1_beta_prior_strictly_independent_of_current_day_return() -> None:
    target_pts, bench_pts, timestamps = _make_beta_series(n_days=65, true_beta=1.4)
    as_of_t = timestamps[64]

    suite_a = estimate_beta_suite(
        ticker="TSM",
        benchmark_ticker="SPY",
        target_points=target_pts,
        benchmark_points=bench_pts,
        as_of_time=as_of_t,
    )

    # 仅修改当期第 65 天的标的收益，先验 Beta/Alpha 不得改变（杜绝用后验回算当期误差）
    mod_target = deepcopy(target_pts)
    mod_target[64] = mod_target[64].model_copy(update={"daily_return": 0.15})
    suite_b = estimate_beta_suite(
        ticker="TSM",
        benchmark_ticker="SPY",
        target_points=mod_target,
        benchmark_points=bench_pts,
        as_of_time=as_of_t,
    )

    for method in ("rolling_ols", "vasicek_shrunk", "kalman_prior"):
        ea = suite_a.estimates[method]
        eb = suite_b.estimates[method]
        assert ea.prior_beta is not None and eb.prior_beta is not None
        assert abs(ea.prior_beta - eb.prior_beta) < 1e-12
        assert ea.prior_alpha is not None and eb.prior_alpha is not None
        assert abs(ea.prior_alpha - eb.prior_alpha) < 1e-12
        assert ea.innovation != eb.innovation


def test_stage1_beta_short_ipo_history_explicit_insufficient() -> None:
    target_pts, bench_pts, timestamps = _make_beta_series(n_days=10, true_beta=1.8)
    suite = estimate_beta_suite(
        ticker="SPCX",
        benchmark_ticker="SPY",
        target_points=target_pts,
        benchmark_points=bench_pts,
        as_of_time=timestamps[-1],
        min_observations=20,
    )
    for method in ("rolling_ols", "vasicek_shrunk", "kalman_prior"):
        est = suite.estimates[method]
        assert est.quality_status == "insufficient_history"
        assert est.prior_beta is None
        assert est.posterior_beta is None
        assert est.missing_reason is not None


def _make_regime_bars(n_days: int = 160, seed: int = 99) -> list[DailyBarPoint]:
    rng = np.random.default_rng(seed)
    bars: list[DailyBarPoint] = []
    price = 500.0
    start_dt = datetime(2026, 1, 2, 21, 0, tzinfo=UTC)
    for i in range(n_days):
        ts = start_dt + timedelta(days=i)
        # 前 90 天低波牛市，后 70 天高波压力态
        vol = 0.005 if i < 90 else 0.028
        mu = 0.0008 if i < 90 else -0.0015
        ret = float(rng.normal(mu, vol))
        price = max(10.0, price * math.exp(ret))
        spread = abs(ret) + vol * 0.5
        bars.append(
            DailyBarPoint(
                effective_at=ts,
                observed_at=ts,
                close_price=price,
                high_price=price * math.exp(spread * 0.5),
                low_price=price * math.exp(-spread * 0.5),
                daily_return=ret,
            )
        )
    return bars


def test_stage1_regime_future_tamper_invariance_1e12() -> None:
    bars = _make_regime_bars(n_days=160)
    as_of_t = bars[139].observed_at

    snap_base = infer_market_regime(
        ticker="SPY",
        bars=bars,
        as_of_time=as_of_t,
        hmm_enabled=True,
        hmm_n_states=3,
    )

    tampered = deepcopy(bars)
    for idx in range(140, 160):
        tampered[idx] = tampered[idx].model_copy(
            update={"daily_return": 0.50 if idx % 2 == 0 else -0.45}
        )

    snap_tampered = infer_market_regime(
        ticker="SPY",
        bars=tampered,
        as_of_time=as_of_t,
        hmm_enabled=True,
        hmm_n_states=3,
    )

    assert snap_base.quality_status == "ok"
    assert snap_base.vol_quantile_regime == "high_vol_stress"
    assert abs(snap_base.ewma_volatility - snap_tampered.ewma_volatility) < 1e-12
    assert snap_base.vol_quantile_rank == snap_tampered.vol_quantile_rank
    assert snap_base.hmm_dominant_regime == snap_tampered.hmm_dominant_regime
    assert snap_base.hmm_state_probs == snap_tampered.hmm_state_probs
    assert snap_base.regime_uncertainty == snap_tampered.regime_uncertainty
    assert abs(sum(snap_base.hmm_state_probs.values()) - 1.0) < 1e-5


def test_stage1_regime_short_history_degrades_gracefully() -> None:
    bars = _make_regime_bars(n_days=15)
    snap = infer_market_regime(
        ticker="DRAM",
        bars=bars,
        as_of_time=bars[-1].observed_at,
    )
    assert snap.quality_status == "insufficient_history"
    assert snap.hmm_dominant_regime == "not_estimable"
    assert snap.hmm_state_probs == {}


# ---------------------------------------------------------------------------
# Stage 2: 低频流动性代理与经平稳性校验的 OU 价差动力学
# ---------------------------------------------------------------------------


def test_stage2_liquidity_metrics_spike_and_zero_volume_degradation() -> None:
    as_of = datetime(2026, 10, 1, 13, 0, tzinfo=UTC)
    hist = [
        DailyLiquidityPoint(
            effective_at=as_of - timedelta(days=40 - i),
            observed_at=as_of - timedelta(days=40 - i),
            daily_return=0.01,
            dollar_volume=1e8,
        )
        for i in range(40)
    ]
    # 极端价格冲击：同样 5% 涨幅仅靠极薄 5e5 成交额驱动
    bars = [
        IntradayBarPoint(
            effective_at=as_of - timedelta(minutes=25 - i * 5),
            observed_at=as_of - timedelta(minutes=25 - i * 5),
            open_price=100.0,
            high_price=102.0,
            low_price=99.5,
            close_price=101.5,
            volume=0.0 if i < 3 else 1000.0,
        )
        for i in range(5)
    ]
    # 额外注入一条未来 Bar，验证被严格过滤
    bars.append(
        IntradayBarPoint(
            effective_at=as_of + timedelta(minutes=5),
            observed_at=as_of + timedelta(minutes=5),
            open_price=100.0,
            high_price=150.0,
            low_price=100.0,
            close_price=150.0,
            volume=999999.0,
        )
    )

    res = evaluate_liquidity_metrics(
        ticker="MU",
        as_of_time=as_of,
        window_return=0.05,
        window_dollar_volume=5e5,
        daily_history=hist,
        intraday_bars=bars,
    )
    assert res.total_bars == 5  # 未来 Bar 被剔除
    assert res.zero_volume_bar_ratio == pytest.approx(0.6)
    assert res.amihud_self_quantile == pytest.approx(1.0)
    assert res.microstructure_warning is True
    assert res.quality_status == "low_bar_coverage"
    assert "Kyle" in res.metric_disclaimer

    # 对接 PricingWindowInput：无历史波动率时可用 innovation_std 兜底并透传微结构警告
    assessment = evaluate_pricing_state(
        PricingWindowInput(
            ticker="MU",
            benchmark_ticker="SPY",
            session="premarket",
            window_dollar_volume=5e6,
            adv20_dollar_volume=1e8,
            target_return=0.05,
            benchmark_return=0.005,
            beta=1.4,
            historical_volatility=None,
            innovation_std=0.015,
            expected_direction="positive",
            amihud_illiquidity=res.amihud_illiquidity,
            amihud_self_quantile=res.amihud_self_quantile,
            price_impact_proxy=res.price_impact_proxy,
            microstructure_warning=res.microstructure_warning,
            beta_estimate_method="kalman_prior",
        )
    )
    assert assessment.pricing_state == "priced_in"
    assert assessment.microstructure_warning is True
    assert assessment.beta_estimate_method == "kalman_prior"


def test_stage2_spread_dynamics_cointegrated_vs_random_walk() -> None:
    rng = np.random.default_rng(2026)
    n = 150
    start_day = date(2026, 1, 2)

    # 1. 构造强均值回归协整对（phi = -0.30, 理论半衰期 ln(2)/(-ln(0.7)) ≈ 1.94 天）
    log_b = np.cumsum(rng.normal(0.0, 0.015, size=n)) + 4.5
    spread = np.zeros(n, dtype=np.float64)
    for t in range(1, n):
        spread[t] = 0.70 * spread[t - 1] + rng.normal(0.0, 0.01)
    log_a = 0.2 + 1.2 * log_b + spread

    pts_a: list[PricePoint] = []
    pts_b: list[PricePoint] = []
    last_ts = datetime(2026, 1, 2, 21, 0, tzinfo=UTC)
    for i in range(n):
        d = start_day + timedelta(days=i)
        ts = datetime(d.year, d.month, d.day, 21, 0, tzinfo=UTC)
        last_ts = ts
        pts_a.append(PricePoint(effective_date=d, close_price=math.exp(log_a[i]), observed_at=ts))
        pts_b.append(PricePoint(effective_date=d, close_price=math.exp(log_b[i]), observed_at=ts))

    est = estimate_spread_dynamics(
        ticker_a="NVDA",
        ticker_b="TSM",
        series_a=pts_a,
        series_b=pts_b,
        as_of_time=last_ts,
    )
    assert est.status == "estimable"
    assert est.is_stationary_5pct is True
    assert est.stability_passed is True
    assert est.half_life_days is not None
    assert 0.8 <= est.half_life_days <= 5.0

    # 2. 构造两条独立随机游走（非协整），必须降级返回 not_estimable
    rw_a = np.cumsum(rng.normal(0.002, 0.02, size=n)) + 4.0
    rw_b = np.cumsum(rng.normal(-0.001, 0.02, size=n)) + 4.0
    rw_pts_a = [
        PricePoint(
            effective_date=start_day + timedelta(days=i),
            close_price=math.exp(rw_a[i]),
            observed_at=datetime(
                (start_day + timedelta(days=i)).year,
                (start_day + timedelta(days=i)).month,
                (start_day + timedelta(days=i)).day,
                21,
                0,
                tzinfo=UTC,
            ),
        )
        for i in range(n)
    ]
    rw_pts_b = [
        PricePoint(
            effective_date=start_day + timedelta(days=i),
            close_price=math.exp(rw_b[i]),
            observed_at=rw_pts_a[i].observed_at,
        )
        for i in range(n)
    ]
    non_est = estimate_spread_dynamics(
        ticker_a="AAA",
        ticker_b="BBB",
        series_a=rw_pts_a,
        series_b=rw_pts_b,
        as_of_time=rw_pts_a[-1].observed_at,
    )
    assert non_est.status == "not_estimable"
    assert non_est.half_life_days is None


# ---------------------------------------------------------------------------
# Stage 3: ESS 门控、Purged Walk-Forward 零重叠与防泄露概率校准
# ---------------------------------------------------------------------------


def _build_synthetic_samples(
    n: int,
    *,
    horizon_days: int = 1,
    step_days: int = 2,
    overconfident: bool = True,
    multi_regime: bool = True,
    seed: int = 2026,
) -> list[LabeledForecastSample]:
    rng = np.random.default_rng(seed)
    base = datetime(2025, 1, 1, 13, 30, tzinfo=UTC)
    samples: list[LabeledForecastSample] = []

    for i in range(n):
        as_of = base + timedelta(days=i * step_days)
        target = as_of + timedelta(days=horizon_days)
        raw_p = float(rng.uniform(0.55, 0.95))
        # 故意构造过度自信模型：报 0.85 时真实命中率约 0.55，便于校准器验证显著增益
        true_p = 0.50 + 0.15 * (raw_p - 0.5) if overconfident else raw_p
        is_hit = bool(rng.random() < true_p)
        regime = ("low_vol" if i % 2 == 0 else "high_vol_stress") if multi_regime else "normal"
        samples.append(
            LabeledForecastSample(
                sample_id=f"s-{i:04d}",
                ticker="SPY",
                as_of_time=as_of,
                target_at=target,
                realized_direction="up" if is_hit else "down",
                is_hit=is_hit,
                raw_probability=raw_p,
                realized_return=0.01 if is_hit else -0.01,
                regime_label=regime,
                features={"signal": raw_p - 0.5, "vol": 0.01 if regime == "low_vol" else 0.03},
            )
        )
    return samples


def test_stage3_ess_overlap_and_readiness_gate() -> None:
    # 5 日持有期每日滚动 -> 高度重叠，ESS 显著小于总数
    overlapping = _build_synthetic_samples(160, horizon_days=5, step_days=1)
    ess_overlap = compute_effective_sample_size(overlapping)
    assert ess_overlap < 40.0

    report_blocked = check_calibration_readiness(overlapping, min_ess=60, min_total_samples=150)
    assert report_blocked.is_ready is False
    assert any("ESS" in b for b in report_blocked.blockers)

    # 非重叠样本：ESS == N
    disjoint = _build_synthetic_samples(180, horizon_days=1, step_days=2, multi_regime=False)
    assert compute_effective_sample_size(disjoint) == pytest.approx(180.0)
    # 仅覆盖单一市场体制 -> 仍被门控拦截
    report_single_regime = check_calibration_readiness(disjoint)
    assert report_single_regime.is_ready is False
    assert any("体制" in b for b in report_single_regime.blockers)


def test_stage3_purged_walk_forward_strict_zero_overlap() -> None:
    samples = _build_synthetic_samples(120, horizon_days=5, step_days=1)
    manifest = build_purged_walk_forward_splits(
        samples,
        n_splits=4,
        min_train_size=30,
        embargo_hours=48.0,
    )
    assert manifest.n_splits == 4
    assert len(manifest.manifest_sha256) == 64

    total_purged = 0
    for fold in manifest.folds:
        total_purged += len(fold.purged_indices)
        # 铁律：每一折中所有训练样本必须在验证折开始前已经结算（target_at < val_start）
        for tr_i in fold.train_indices:
            assert samples[tr_i].target_at < fold.val_start
    assert total_purged > 0


def test_stage3_calibration_experiment_improves_overconfident_model() -> None:
    # 1. 小样本自动拒绝
    small = _build_synthetic_samples(40, horizon_days=1, step_days=2)
    rep_small = run_purged_calibration_experiment(small)
    assert rep_small.executed is False
    assert rep_small.recommended_calibrator == "uncalibrated"

    # 2. 充足非重叠多体制样本 -> 校准器显著降低过度自信导致的 Brier / LogLoss
    large = _build_synthetic_samples(240, horizon_days=1, step_days=2, overconfident=True)
    rep_large = run_purged_calibration_experiment(large, n_bootstrap=300, seed=42)
    assert rep_large.executed is True
    assert rep_large.split_manifest is not None
    assert rep_large.recommended_calibrator in ("platt", "isotonic")
    best = rep_large.candidates[rep_large.recommended_calibrator]
    assert best.brier_vs_uncalibrated is not None
    assert best.brier_vs_uncalibrated.significantly_better is True
    assert best.logloss_vs_uncalibrated is not None
    assert best.logloss_vs_uncalibrated.significantly_better is True

    # 3. 验证 RidgeSignalCombiner 正常拟合与预测
    combiner = RidgeSignalCombiner(alpha=5.0).fit(
        [s.features for s in large[:160]],
        [s.realized_return for s in large[:160]],
    )
    preds = combiner.predict([s.features for s in large[160:]])
    assert len(preds) == 80
    assert np.all(np.isfinite(preds))


# ---------------------------------------------------------------------------
# FastAPI v2.1 路由集成测试：shadow 配置、shadow-diagnostics、spread-check
# ---------------------------------------------------------------------------


def test_api_v21_shadow_config_diagnostics_and_spread_check() -> None:
    engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
        future=True,
    )
    Base.metadata.create_all(engine)
    session_factory = sessionmaker(bind=engine, expire_on_commit=False)

    with session_factory() as db:
        # 1. 种入 SPY / QQQ 实体、证券与 35 天行情观测 + 预测快照
        sec_ids: dict[str, int] = {}
        for ticker in ("SPY", "QQQ"):
            ent = Entity(canonical_name=f"{ticker} ETF", entity_type="ETF", is_public=True)
            db.add(ent)
            db.flush()
            sec = Security(
                entity_id=ent.id,
                ticker=ticker,
                exchange="ARCX",
                asset_type="ETF",
                currency="USD",
            )
            db.add(sec)
            db.flush()
            sec_ids[ticker] = sec.id

        as_of = datetime(2026, 11, 1, 13, 0, tzinfo=UTC)
        obs_inputs: list[MarketObservationInput] = []
        rng = np.random.default_rng(11)
        for day_i in range(35):
            ts = as_of - timedelta(days=35 - day_i)
            r_spy = float(rng.normal(0.0005, 0.01))
            r_qqq = 1.3 * r_spy + float(rng.normal(0.0, 0.004))
            p_spy = 500.0 * (1.0 + 0.001 * day_i)
            p_qqq = 430.0 * (1.0 + 0.0013 * day_i)
            for tkr, price, ret in (("SPY", p_spy, r_spy), ("QQQ", p_qqq, r_qqq)):
                obs_inputs.append(
                    MarketObservationInput(
                        ticker=tkr,
                        security_id=sec_ids[tkr],
                        close_price=price,
                        daily_return=ret,
                        observed_at=ts,
                        effective_at=ts,
                        published_at=ts,
                    )
                )
                db.add(
                    MarketObservation(
                        security_id=sec_ids[tkr],
                        timeframe="1d",
                        close_price=price,
                        observed_at=ts,
                        effective_at=ts,
                        published_at=ts,
                    )
                )

        fe = ForecastEngine()
        fe.generate_t3_forecasts(
            as_of,
            tickers=("SPY", "QQQ"),
            market_observations=obs_inputs,
            session=db,
        )

        # 种入 v1 active 配置与 v2 draft 配置
        cfg_svc = ConfigService(session=db)
        raw = yaml.safe_load(DEFAULT_YAML_PATH.read_text(encoding="utf-8"))
        d1 = cfg_svc.create_draft("fcos_default", raw, created_by="admin")
        cfg_svc.activate("fcos_default", d1.version, actor="admin")
        raw_v2 = deepcopy(raw)
        raw_v2["quant_experiments"]["beta_estimator"] = "vasicek_shrunk"
        cfg_svc.create_draft("fcos_default", raw_v2, created_by="admin")
        db.commit()

        app = create_app(readonly_tokens=["tok-v21"])

        def _override_db() -> Iterator[Session]:
            yield db

        app.dependency_overrides[get_db] = _override_db
        with TestClient(app) as client:
            # 2. 将 v2 晋升为 shadow（不干扰 active v1）
            resp_shadow = client.post(
                "/api/configs/fcos_default/shadow",
                json={"version": 2, "actor": "admin", "comment": "enter shadow"},
            )
            assert resp_shadow.status_code == 200
            assert resp_shadow.json()["status"] == "shadow"

            # 3. /api/predictions 透出 feature_snapshot_json & shadow_outputs_json
            resp_preds = client.get("/api/predictions")
            assert resp_preds.status_code == 200
            pred_items = resp_preds.json()["items"]
            assert len(pred_items) == 2
            qqq_item = next(p for p in pred_items if p["ticker"] == "QQQ")
            assert qqq_item["feature_snapshot_json"] is not None
            assert qqq_item["shadow_outputs_json"] is not None
            assert "beta_comparison" in qqq_item["shadow_outputs_json"]

            # 4. /api/quant/shadow-diagnostics 汇总 shadow 体制、Beta 与校准门槛
            resp_diag = client.get("/api/quant/shadow-diagnostics")
            assert resp_diag.status_code == 200
            diag = resp_diag.json()
            assert diag["shadow_config_version"] == 2
            assert diag["active_quant_config"]["beta_estimator"] == "static"
            assert diag["calibration_readiness"]["is_ready"] is False
            assert len(diag["latest_regimes"]) == 2
            assert len(diag["latest_beta_comparisons"]) == 1
            assert diag["latest_beta_comparisons"][0]["ticker"] == "QQQ"

            # 5. /api/quant/spread-check（35 天 < 60 天门槛 -> 诚实返回 not_estimable）
            resp_spread = client.get(
                "/api/quant/spread-check",
                params={"ticker_a": "QQQ", "ticker_b": "SPY"},
            )
            assert resp_spread.status_code == 200
            spread_body = resp_spread.json()
            assert spread_body["status"] == "not_estimable"
            assert spread_body["half_life_days"] is None

        app.dependency_overrides.clear()

    engine.dispose()


# ---------------------------------------------------------------------------
# Stage 4: 去重后事件到达强度基准、Hawkes 探索、简报 Shadow 摘要与 CLI 集成
# ---------------------------------------------------------------------------


def test_stage4_event_intensity_dedup_novelty_and_hawkes() -> None:
    as_of = datetime(2026, 12, 1, 13, 0, tzinfo=UTC)

    # 1. 均匀到达（无自激）+ 重复转载 + 低新颖度回声 + 未来事件注入
    uniform_events: list[DeduplicatedEventPoint] = []
    for i in range(18):
        ts = as_of - timedelta(days=27) + timedelta(hours=i * 36)
        uniform_events.append(
            DeduplicatedEventPoint(
                event_id=f"u-{i}",
                cluster_id=f"cluster-{i}",
                observed_at=ts,
                novelty_score=0.9,
            )
        )
    # 注入同一 cluster 的 5 条机器人转载，不得制造虚假自激
    for r in range(5):
        uniform_events.append(
            DeduplicatedEventPoint(
                event_id=f"reprint-{r}",
                cluster_id="cluster-10",
                observed_at=uniform_events[10].observed_at + timedelta(minutes=10 + r * 5),
                novelty_score=0.8,
            )
        )
    # 注入低新颖度条目与未来条目
    uniform_events.append(
        DeduplicatedEventPoint(
            event_id="low-nov",
            cluster_id="cluster-low-nov",
            observed_at=as_of - timedelta(hours=2),
            novelty_score=0.1,
        )
    )
    uniform_events.append(
        DeduplicatedEventPoint(
            event_id="future-ev",
            cluster_id="cluster-future",
            observed_at=as_of + timedelta(hours=1),
            novelty_score=1.0,
        )
    )

    res_uniform = evaluate_event_intensity(
        scope_key="semiconductor",
        events=uniform_events,
        as_of_time=as_of,
    )
    assert res_uniform.deduplicated_novel_count == 18
    assert res_uniform.duplicates_collapsed == 5
    assert res_uniform.low_novelty_filtered == 1
    assert res_uniform.hawkes_status == "no_self_excitation_over_poisson"

    # 2. 强簇集事件流（3 轮密集事件风暴），Hawkes AIC 应显著优于齐次泊松
    burst_events: list[DeduplicatedEventPoint] = []
    burst_centers = [24, 14, 2]  # 距今 24 天、14 天、2 天前爆发三轮风暴
    idx = 0
    for days_ago in burst_centers:
        center = as_of - timedelta(days=days_ago)
        for k in range(8):
            burst_events.append(
                DeduplicatedEventPoint(
                    event_id=f"b-{idx}",
                    cluster_id=f"b-cluster-{idx}",
                    observed_at=center + timedelta(minutes=k * 20),
                    novelty_score=0.95,
                )
            )
            idx += 1

    res_burst = evaluate_event_intensity(
        scope_key="export_control",
        events=burst_events,
        as_of_time=as_of,
    )
    assert res_burst.hawkes_status == "estimable"
    assert res_burst.hawkes_branching_ratio is not None
    assert 0.0 < res_burst.hawkes_branching_ratio < 1.0
    assert res_burst.hawkes_aic is not None and res_burst.poisson_aic is not None
    assert res_burst.hawkes_aic < res_burst.poisson_aic - 2.0


def test_briefing_generator_renders_shadow_observation_block() -> None:
    gen = PremarketBriefingGenerator()
    ev = BriefingEventInput(
        event_id="ev-shadow-1",
        headline="TSMC CoWoS expansion",
        tier="S1",
        category="产业链",
        tickers=["TSM", "NVDA"],
        impact_score=90.0,
        pricing_state="partially_priced",
    )
    obs = ShadowBriefingObservation(
        beta_estimator_active="static",
        calibration_ready=False,
        effective_sample_size=14.5,
        min_ess=60,
        market_regimes=[
            {
                "ticker": "SPY",
                "vol_quantile_regime": "normal",
                "hmm_dominant_regime": "normal",
                "ewma_volatility": 0.0112,
            }
        ],
        event_intensity_note="semiconductor 24h=3 (surge=1.8x)",
    )
    report = gen.generate(
        [ev],
        trading_date="2026-12-08",
        shadow_observation=obs,
    )
    assert "## 量化 Shadow 观测摘要（仅观测不控权）" in report.markdown
    assert "ESS=14.5/60" in report.markdown
    assert "`SPY` 体制观测" in report.markdown
    assert "semiconductor 24h=3" in report.markdown


def test_cli_v21_config_validate_and_quant_commands(tmp_path: Path) -> None:
    runner = CliRunner()

    res_cfg = runner.invoke(cli_app, ["config", "validate", "--path", str(DEFAULT_YAML_PATH)])
    assert res_cfg.exit_code == 0
    assert "Config OK" in res_cfg.output
    assert "Beta Estimator: static" in res_cfg.output

    # 准备临时 SQLite 数据库测试 quant shadow-status 与 spread-check
    db_file = tmp_path / "fcos_cli_test.db"
    db_url = f"sqlite:///{db_file.as_posix()}"
    engine = create_engine(db_url, future=True)
    Base.metadata.create_all(engine)
    engine.dispose()

    res_status = runner.invoke(cli_app, ["quant", "shadow-status", "--db-url", db_url])
    assert res_status.exit_code == 0
    assert "Calibration Readiness : LOCKED" in res_status.output

    res_spread = runner.invoke(
        cli_app,
        ["quant", "spread-check", "NVDA", "TSM", "--db-url", db_url],
    )
    assert res_spread.exit_code == 0
    assert '"status": "not_estimable"' in res_spread.output
