"""经统计检验的价差动力学与 OU 均值回归半衰期估计（v2.1 终稿 · Stage 2 模块 C-2）。

核心原则：
1. 产业链业务关系（SCIIE 上下游）不自动等于价格协整；必须先做 Engle-Granger 残差平稳性检验。
2. 只有在满足以下全部条件时才输出半衰期：
   - 共同交易日样本数 >= min_observations（默认 60）；
   - Engle-Granger ADF(1) 检验统计量低于 MacKinnon 5% 临界值；
   - 离散 AR(1) 回归系数 phi 严格位于有效均值回归区间 ``(-1.0, -1e-4)``；
   - 前后半窗滚动稳定性检查均保持负 phi（均值回归方向一致）。
   任一条件不满足时，一律显式返回 ``status="not_estimable"`` 与 ``half_life_days=None``。
3. 严禁将统计半衰期直接解释为供应链事件因果传导时滞（二者在简报和 UI 中独立呈现）。
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from datetime import UTC, date, datetime
from typing import Literal

import numpy as np
from pydantic import BaseModel, ConfigDict, Field

SpreadStatus = Literal["estimable", "not_estimable"]


class PricePoint(BaseModel):
    """带双时间语义的单日复权收盘价观测。"""

    model_config = ConfigDict(extra="forbid")

    effective_date: date
    close_price: float = Field(gt=0.0)
    observed_at: datetime


class SpreadDynamicsResult(BaseModel):
    """经平稳性与稳定性校验的价差动力学估计结果。"""

    model_config = ConfigDict(extra="forbid")

    ticker_a: str = Field(min_length=1)
    ticker_b: str = Field(min_length=1)
    as_of_time: datetime
    n_observations: int = Field(ge=0)
    status: SpreadStatus
    not_estimable_reason: str | None = None
    hedge_ratio: float | None = None
    adf_t_stat: float | None = None
    adf_critical_5pct: float | None = None
    is_stationary_5pct: bool = False
    ar1_phi: float | None = None
    half_life_days: float | None = Field(default=None, gt=0.0)
    current_spread_zscore: float | None = None
    stability_passed: bool = False
    interpretation_note: str = (
        "历史价差统计均值回归速度估计，与 SCIIE 供应链业务传导时滞分列展示，不作因果等同。"
    )


def _ensure_utc(dt: datetime) -> datetime:
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


def _mackinnon_eg_5pct_critical(n_obs: int) -> float:
    """MacKinnon (1991/2010) 两变量带截距 Engle-Granger 协整检验 5% 有限样本临界值。"""
    t = max(float(n_obs), 10.0)
    return -3.3377 - 5.967 / t - 8.98 / (t * t)


def _align_log_prices(
    series_a: Sequence[PricePoint],
    series_b: Sequence[PricePoint],
    *,
    as_of_time: datetime,
) -> tuple[np.ndarray, np.ndarray]:
    as_of_utc = _ensure_utc(as_of_time)

    map_a: dict[date, tuple[datetime, float]] = {}
    for pt in series_a:
        obs_utc = _ensure_utc(pt.observed_at)
        if obs_utc > as_of_utc or not math.isfinite(pt.close_price) or pt.close_price <= 0.0:
            continue
        prev = map_a.get(pt.effective_date)
        if prev is None or obs_utc >= prev[0]:
            map_a[pt.effective_date] = (obs_utc, math.log(pt.close_price))

    map_b: dict[date, tuple[datetime, float]] = {}
    for pt in series_b:
        obs_utc = _ensure_utc(pt.observed_at)
        if obs_utc > as_of_utc or not math.isfinite(pt.close_price) or pt.close_price <= 0.0:
            continue
        prev = map_b.get(pt.effective_date)
        if prev is None or obs_utc >= prev[0]:
            map_b[pt.effective_date] = (obs_utc, math.log(pt.close_price))

    common_dates = sorted(set(map_a.keys()) & set(map_b.keys()))
    if not common_dates:
        return np.array([], dtype=np.float64), np.array([], dtype=np.float64)

    log_a = np.array([map_a[d][1] for d in common_dates], dtype=np.float64)
    log_b = np.array([map_b[d][1] for d in common_dates], dtype=np.float64)
    return log_a, log_b


def _fit_ar1_delta(spread: np.ndarray) -> tuple[float, float] | None:
    """对价差拟合 Δu_t = mu + phi * u_{t-1} + eps_t，返回 (phi, t_stat_phi)。"""
    if len(spread) < 12:
        return None
    u_lag = spread[:-1]
    du = np.diff(spread)
    x_mat = np.column_stack([np.ones(len(u_lag), dtype=np.float64), u_lag])
    xtx = x_mat.T @ x_mat
    if abs(float(np.linalg.det(xtx))) <= 1e-14:
        return None
    coef = np.linalg.solve(xtx, x_mat.T @ du)
    resid = du - x_mat @ coef
    dof = max(len(du) - 2, 1)
    s2 = float(np.dot(resid, resid) / dof)
    cov = s2 * np.linalg.inv(xtx)
    se_phi = math.sqrt(max(float(cov[1, 1]), 1e-16))
    phi = float(coef[1])
    t_stat = phi / se_phi
    return phi, t_stat


def _fit_adf_lag1(spread: np.ndarray) -> float | None:
    """Engle-Granger 残差 ADF(1) 检验：Δu_t = phi * u_{t-1} + delta * Δu_{t-1} + eps_t。"""
    if len(spread) < 15:
        return None
    du = np.diff(spread)
    y = du[1:]
    u_lag = spread[1:-1]
    du_lag = du[:-1]
    x_mat = np.column_stack([u_lag, du_lag])
    xtx = x_mat.T @ x_mat
    if abs(float(np.linalg.det(xtx))) <= 1e-14:
        return None
    coef = np.linalg.solve(xtx, x_mat.T @ y)
    resid = y - x_mat @ coef
    dof = max(len(y) - 2, 1)
    s2 = float(np.dot(resid, resid) / dof)
    cov = s2 * np.linalg.inv(xtx)
    se_phi = math.sqrt(max(float(cov[0, 0]), 1e-16))
    return float(coef[0]) / se_phi


def estimate_spread_dynamics(
    *,
    ticker_a: str,
    ticker_b: str,
    series_a: Sequence[PricePoint],
    series_b: Sequence[PricePoint],
    as_of_time: datetime,
    lookback_window: int = 120,
    min_observations: int = 60,
    max_reasonable_half_life: float = 120.0,
) -> SpreadDynamicsResult:
    """对两标的因果对齐对数价格执行协整平稳性与 OU 半衰期估计。"""
    as_of_utc = _ensure_utc(as_of_time)
    log_a, log_b = _align_log_prices(series_a, series_b, as_of_time=as_of_utc)
    n_total = int(len(log_a))

    if n_total < min_observations:
        return SpreadDynamicsResult(
            ticker_a=ticker_a.upper(),
            ticker_b=ticker_b.upper(),
            as_of_time=as_of_utc,
            n_observations=n_total,
            status="not_estimable",
            not_estimable_reason=(
                f"共同有效交易日 {n_total} < 最低平稳性检验门槛 {min_observations}。"
            ),
        )

    la = log_a[-lookback_window:]
    lb = log_b[-lookback_window:]
    n = int(len(la))

    # OLS 估计对数价格对冲比率 log(A) = c + gamma * log(B) + u
    lb_var = float(np.var(lb))
    if lb_var <= 1e-12:
        return SpreadDynamicsResult(
            ticker_a=ticker_a.upper(),
            ticker_b=ticker_b.upper(),
            as_of_time=as_of_utc,
            n_observations=n,
            status="not_estimable",
            not_estimable_reason="对冲基准标的价格方差退化，无法估计价差。",
        )

    x_ols = np.column_stack([np.ones(n, dtype=np.float64), lb])
    beta_ols = np.linalg.solve(x_ols.T @ x_ols, x_ols.T @ la)
    intercept = float(beta_ols[0])
    hedge_ratio = float(beta_ols[1])
    spread = la - (intercept + hedge_ratio * lb)

    # 使用截至 t-1 的历史标准差计算当期 z-score（避免当日跳跃污染分母）
    hist_std = float(np.std(spread[:-1], ddof=1)) if n >= 3 else 0.0
    hist_mean = float(np.mean(spread[:-1])) if n >= 3 else 0.0
    current_z = (
        float((spread[-1] - hist_mean) / hist_std) if hist_std > 1e-12 else None
    )

    adf_t = _fit_adf_lag1(spread)
    crit_5pct = _mackinnon_eg_5pct_critical(n)
    ar1 = _fit_ar1_delta(spread)

    if adf_t is None or ar1 is None:
        return SpreadDynamicsResult(
            ticker_a=ticker_a.upper(),
            ticker_b=ticker_b.upper(),
            as_of_time=as_of_utc,
            n_observations=n,
            status="not_estimable",
            not_estimable_reason="残差序列退化，无法完成 ADF/AR(1) 回归。",
            hedge_ratio=hedge_ratio,
            adf_critical_5pct=crit_5pct,
            current_spread_zscore=current_z,
        )

    phi, _ = ar1
    is_stationary = adf_t < crit_5pct

    # 前后半窗滚动稳定性检查：两个子窗均需呈现负 phi（均值回归方向一致）
    mid = n // 2
    sub1 = _fit_ar1_delta(spread[:mid])
    sub2 = _fit_ar1_delta(spread[mid:])
    stability_passed = bool(
        sub1 is not None and sub2 is not None and sub1[0] < 0.0 and sub2[0] < 0.0
    )

    if not is_stationary:
        return SpreadDynamicsResult(
            ticker_a=ticker_a.upper(),
            ticker_b=ticker_b.upper(),
            as_of_time=as_of_utc,
            n_observations=n,
            status="not_estimable",
            not_estimable_reason=(
                f"价差未通过 5% 协整平稳性检验（ADF t={adf_t:.2f} >= 临界值 {crit_5pct:.2f}）。"
            ),
            hedge_ratio=hedge_ratio,
            adf_t_stat=adf_t,
            adf_critical_5pct=crit_5pct,
            is_stationary_5pct=False,
            ar1_phi=phi,
            current_spread_zscore=current_z,
            stability_passed=stability_passed,
        )

    if not (-1.0 < phi < -1e-4):
        return SpreadDynamicsResult(
            ticker_a=ticker_a.upper(),
            ticker_b=ticker_b.upper(),
            as_of_time=as_of_utc,
            n_observations=n,
            status="not_estimable",
            not_estimable_reason=(
                f"AR(1) 系数 phi={phi:.4f} 不在有效均值回归区间 (-1, 0)，拒绝计算半衰期。"
            ),
            hedge_ratio=hedge_ratio,
            adf_t_stat=adf_t,
            adf_critical_5pct=crit_5pct,
            is_stationary_5pct=True,
            ar1_phi=phi,
            current_spread_zscore=current_z,
            stability_passed=stability_passed,
        )

    if not stability_passed:
        return SpreadDynamicsResult(
            ticker_a=ticker_a.upper(),
            ticker_b=ticker_b.upper(),
            as_of_time=as_of_utc,
            n_observations=n,
            status="not_estimable",
            not_estimable_reason="前后半窗滚动稳定性检验未通过（均值回归参数漂移）。",
            hedge_ratio=hedge_ratio,
            adf_t_stat=adf_t,
            adf_critical_5pct=crit_5pct,
            is_stationary_5pct=True,
            ar1_phi=phi,
            current_spread_zscore=current_z,
            stability_passed=False,
        )

    half_life = -math.log(2.0) / math.log(1.0 + phi)
    if half_life > max_reasonable_half_life:
        return SpreadDynamicsResult(
            ticker_a=ticker_a.upper(),
            ticker_b=ticker_b.upper(),
            as_of_time=as_of_utc,
            n_observations=n,
            status="not_estimable",
            not_estimable_reason=(
                f"估计半衰期 {half_life:.1f} 日超出合理上限 {max_reasonable_half_life:.0f} 日，"
                "回归速度过慢无统计实用性。"
            ),
            hedge_ratio=hedge_ratio,
            adf_t_stat=adf_t,
            adf_critical_5pct=crit_5pct,
            is_stationary_5pct=True,
            ar1_phi=phi,
            current_spread_zscore=current_z,
            stability_passed=True,
        )

    return SpreadDynamicsResult(
        ticker_a=ticker_a.upper(),
        ticker_b=ticker_b.upper(),
        as_of_time=as_of_utc,
        n_observations=n,
        status="estimable",
        hedge_ratio=round(hedge_ratio, 6),
        adf_t_stat=round(adf_t, 4),
        adf_critical_5pct=round(crit_5pct, 4),
        is_stationary_5pct=True,
        ar1_phi=round(phi, 6),
        half_life_days=round(half_life, 2),
        current_spread_zscore=round(current_z, 4) if current_z is not None else None,
        stability_passed=True,
    )
