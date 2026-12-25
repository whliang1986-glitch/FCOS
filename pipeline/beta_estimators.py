"""动态 Beta 基准对比组与纯因果先验卡尔曼滤波（v2.1 终稿 · Stage 1 模块 A）。

核心原则：
1. 四组估计器同台对照：static（1.0）、rolling_ols、vasicek_shrunk（向先验收缩）、kalman_prior。
2. 严格因果防前视：
   - 仅使用 ``observed_at <= as_of_time`` 且按共同交易日对齐的观测序列；
   - 事件创新残差与 z_score 严格使用更新前的先验参数 ``(prior_alpha, prior_beta)`` 计算，
     严禁用更新后的后验 Beta 回算同一时点误差，且严禁后向平滑（RTS Smoother）。
3. 诚实表达不确定性：短历史（如刚 IPO 的标的，有效对齐样本 < min_observations）或基准零方差时，
   动态估计器显式返回 ``quality_status="insufficient_history"`` 且 ``beta=None``，绝不静默填 1.0。
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from datetime import UTC, date, datetime
from typing import Literal

import numpy as np
from pydantic import BaseModel, ConfigDict, Field

BetaQualityStatus = Literal["ok", "insufficient_history", "degenerate_benchmark"]
BetaMethodName = Literal["static", "rolling_ols", "vasicek_shrunk", "kalman_prior"]


class ReturnPoint(BaseModel):
    """带双时间语义的单日收益率观测点。"""

    model_config = ConfigDict(extra="forbid")

    effective_date: date
    daily_return: float
    observed_at: datetime


class BetaEstimateResult(BaseModel):
    """单个 Beta 估计器的确定性输出结果。"""

    model_config = ConfigDict(extra="forbid")

    method: BetaMethodName
    quality_status: BetaQualityStatus
    n_observations: int = Field(ge=0)
    prior_alpha: float | None = None
    prior_beta: float | None = None
    posterior_alpha: float | None = None
    posterior_beta: float | None = None
    beta_std_error: float | None = Field(default=None, ge=0.0)
    innovation: float | None = None
    innovation_std: float | None = Field(default=None, gt=0.0)
    z_score: float | None = None
    missing_reason: str | None = None


class BetaComparisonSuite(BaseModel):
    """同一标的在同一 as_of_time 下的四组 Beta 估计器 Shadow 对比结果。"""

    model_config = ConfigDict(extra="forbid")

    ticker: str = Field(min_length=1)
    benchmark_ticker: str = Field(min_length=1)
    as_of_time: datetime
    aligned_observations: int = Field(ge=0)
    min_observations: int = Field(ge=1)
    rolling_window: int = Field(ge=1)
    estimates: dict[BetaMethodName, BetaEstimateResult]
    parameter_version: str = "beta-suite-v1"


def _ensure_utc(dt: datetime) -> datetime:
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


def align_causal_return_series(
    target_points: Sequence[ReturnPoint],
    benchmark_points: Sequence[ReturnPoint],
    *,
    as_of_time: datetime,
) -> tuple[list[date], np.ndarray, np.ndarray]:
    """按共同交易日内连接对齐标的与基准收益率，并严格剔除 observed_at > as_of_time 及非有限值。"""
    as_of_utc = _ensure_utc(as_of_time)

    # 若同一交易日存在多条修正记录，仅取 observed_at <= as_of_time 中最新一条
    target_by_date: dict[date, tuple[datetime, float]] = {}
    for pt in target_points:
        obs_utc = _ensure_utc(pt.observed_at)
        if obs_utc > as_of_utc or not math.isfinite(pt.daily_return):
            continue
        prev = target_by_date.get(pt.effective_date)
        if prev is None or obs_utc >= prev[0]:
            target_by_date[pt.effective_date] = (obs_utc, float(pt.daily_return))

    bench_by_date: dict[date, tuple[datetime, float]] = {}
    for pt in benchmark_points:
        obs_utc = _ensure_utc(pt.observed_at)
        if obs_utc > as_of_utc or not math.isfinite(pt.daily_return):
            continue
        prev = bench_by_date.get(pt.effective_date)
        if prev is None or obs_utc >= prev[0]:
            bench_by_date[pt.effective_date] = (obs_utc, float(pt.daily_return))

    common_dates = sorted(set(target_by_date.keys()) & set(bench_by_date.keys()))
    if not common_dates:
        return [], np.array([], dtype=np.float64), np.array([], dtype=np.float64)

    y = np.array([target_by_date[d][1] for d in common_dates], dtype=np.float64)
    x = np.array([bench_by_date[d][1] for d in common_dates], dtype=np.float64)
    return common_dates, y, x


def _ols_fit(
    x: np.ndarray,
    y: np.ndarray,
) -> tuple[float, float, float, float] | None:
    """对样本窗口执行简单 OLS 回归 y = alpha + beta * x。

    返回 ``(alpha, beta, beta_se, resid_std)``；基准方差退化时返回 ``None``。
    """
    n = int(len(x))
    if n < 3:
        return None
    x_mean = float(np.mean(x))
    y_mean = float(np.mean(y))
    dx = x - x_mean
    dy = y - y_mean
    sxx = float(np.dot(dx, dx))
    if sxx <= 1e-14:
        return None

    beta = float(np.dot(dx, dy) / sxx)
    alpha = y_mean - beta * x_mean
    resid = y - (alpha + beta * x)
    dof = max(n - 2, 1)
    s2 = float(np.dot(resid, resid) / dof)
    resid_std = math.sqrt(max(s2, 1e-12))
    beta_se = math.sqrt(max(s2 / sxx, 1e-12))
    return alpha, beta, beta_se, resid_std


def _estimate_static(
    y: np.ndarray,
    x: np.ndarray,
    *,
    static_beta: float = 1.0,
) -> BetaEstimateResult:
    n = int(len(y))
    if n == 0:
        return BetaEstimateResult(
            method="static",
            quality_status="insufficient_history",
            n_observations=0,
            prior_alpha=0.0,
            prior_beta=static_beta,
            posterior_alpha=0.0,
            posterior_beta=static_beta,
            missing_reason="无可用对齐收益率观测。",
        )

    excess = y - static_beta * x
    innovation = float(excess[-1])
    if n >= 3:
        # 严格使用最新一点之前的历史窗口估计波动率，避免把当日异常涨跌混入分母
        hist_excess = excess[:-1]
        innov_std = float(np.std(hist_excess, ddof=1)) if len(hist_excess) >= 2 else 0.0
    else:
        innov_std = 0.0

    z_score = innovation / innov_std if innov_std > 1e-12 else None
    return BetaEstimateResult(
        method="static",
        quality_status="ok",
        n_observations=n,
        prior_alpha=0.0,
        prior_beta=static_beta,
        posterior_alpha=0.0,
        posterior_beta=static_beta,
        beta_std_error=0.0,
        innovation=innovation,
        innovation_std=innov_std if innov_std > 1e-12 else None,
        z_score=z_score,
    )


def _estimate_rolling_and_vasicek(
    y: np.ndarray,
    x: np.ndarray,
    *,
    min_observations: int,
    rolling_window: int,
    shrinkage_prior: float,
    shrinkage_prior_std: float,
) -> tuple[BetaEstimateResult, BetaEstimateResult]:
    n = int(len(y))
    # 至少需要 min_observations 条有效对齐观测才能计算稳定滚动估计
    if n < min_observations:
        reason = f"有效对齐交易日 {n} < 最低门槛 {min_observations}（短历史或停牌缺失）。"
        ols_res = BetaEstimateResult(
            method="rolling_ols",
            quality_status="insufficient_history",
            n_observations=n,
            missing_reason=reason,
        )
        vas_res = BetaEstimateResult(
            method="vasicek_shrunk",
            quality_status="insufficient_history",
            n_observations=n,
            missing_reason=reason,
        )
        return ols_res, vas_res

    # 1. 后验估计（截至 t，包含最新点）
    post_slice_x = x[-rolling_window:]
    post_slice_y = y[-rolling_window:]
    post_fit = _ols_fit(post_slice_x, post_slice_y)

    # 2. 严格先验估计（截至 t-1，用于计算 t 时刻创新残差与 z_score）
    prior_x = x[:-1][-rolling_window:]
    prior_y = y[:-1][-rolling_window:]
    prior_fit = _ols_fit(prior_x, prior_y) if len(prior_x) >= max(3, min_observations - 1) else None

    if post_fit is None or prior_fit is None:
        reason = "基准收益率滚动窗口方差退化，无法稳定估计 OLS Beta。"
        return (
            BetaEstimateResult(
                method="rolling_ols",
                quality_status="degenerate_benchmark",
                n_observations=n,
                missing_reason=reason,
            ),
            BetaEstimateResult(
                method="vasicek_shrunk",
                quality_status="degenerate_benchmark",
                n_observations=n,
                missing_reason=reason,
            ),
        )

    prior_alpha, prior_beta, prior_se, prior_resid_std = prior_fit
    post_alpha, post_beta, post_se, _ = post_fit

    # OLS 先验创新残差（严格用 t-1 拟合参数预测 t）
    ols_innov = float(y[-1] - (prior_alpha + prior_beta * x[-1]))
    ols_z = ols_innov / prior_resid_std if prior_resid_std > 1e-12 else None

    ols_result = BetaEstimateResult(
        method="rolling_ols",
        quality_status="ok",
        n_observations=n,
        prior_alpha=prior_alpha,
        prior_beta=prior_beta,
        posterior_alpha=post_alpha,
        posterior_beta=post_beta,
        beta_std_error=post_se,
        innovation=ols_innov,
        innovation_std=prior_resid_std,
        z_score=ols_z,
    )

    # Vasicek 贝叶斯收缩：w = sigma_prior^2 / (sigma_prior^2 + se^2)
    prior_var = max(shrinkage_prior_std**2, 1e-8)
    w_prior = prior_var / (prior_var + prior_se**2)
    vas_prior_beta = w_prior * prior_beta + (1.0 - w_prior) * shrinkage_prior
    vas_prior_alpha = float(np.mean(prior_y) - vas_prior_beta * np.mean(prior_x))

    w_post = prior_var / (prior_var + post_se**2)
    vas_post_beta = w_post * post_beta + (1.0 - w_post) * shrinkage_prior
    vas_post_alpha = float(np.mean(post_slice_y) - vas_post_beta * np.mean(post_slice_x))
    vas_post_se = math.sqrt((prior_var * (post_se**2)) / (prior_var + post_se**2))

    # 在先验窗口上用收缩 Beta 计算残差标准差，再用先验参数计算当期创新
    vas_hist_resid = prior_y - (vas_prior_alpha + vas_prior_beta * prior_x)
    vas_innov_std = float(np.std(vas_hist_resid, ddof=1)) if len(vas_hist_resid) >= 2 else 0.0
    vas_innov = float(y[-1] - (vas_prior_alpha + vas_prior_beta * x[-1]))
    vas_z = vas_innov / vas_innov_std if vas_innov_std > 1e-12 else None

    vas_result = BetaEstimateResult(
        method="vasicek_shrunk",
        quality_status="ok",
        n_observations=n,
        prior_alpha=vas_prior_alpha,
        prior_beta=vas_prior_beta,
        posterior_alpha=vas_post_alpha,
        posterior_beta=vas_post_beta,
        beta_std_error=vas_post_se,
        innovation=vas_innov,
        innovation_std=vas_innov_std if vas_innov_std > 1e-12 else None,
        z_score=vas_z,
    )
    return ols_result, vas_result


def _estimate_kalman_prior(
    y: np.ndarray,
    x: np.ndarray,
    *,
    min_observations: int,
    prior_beta_init: float,
    process_noise_q: float,
    obs_noise_r: float,
) -> BetaEstimateResult:
    """纯因果前向 2x2 状态空间卡尔曼滤波（Joseph 稳定更新形式，禁用后向平滑）。"""
    n = int(len(y))
    if n < min_observations:
        return BetaEstimateResult(
            method="kalman_prior",
            quality_status="insufficient_history",
            n_observations=n,
            missing_reason=(
                f"有效对齐交易日 {n} < 最低门槛 {min_observations}（短历史或停牌缺失）。"
            ),
        )

    if float(np.var(x)) <= 1e-14:
        return BetaEstimateResult(
            method="kalman_prior",
            quality_status="degenerate_benchmark",
            n_observations=n,
            missing_reason="基准收益率方差退化，无法稳定递推 Kalman Beta。",
        )

    theta = np.array([0.0, prior_beta_init], dtype=np.float64)
    cov = np.diag([0.01, 0.25]).astype(np.float64)
    q_mat = np.diag([process_noise_q * 0.1, process_noise_q]).astype(np.float64)
    eye2 = np.eye(2, dtype=np.float64)

    last_prior_theta = theta.copy()
    last_innov = 0.0
    last_innov_std = math.sqrt(obs_noise_r)

    for idx in range(n):
        # 1. 严格因果预测步（Prior）
        theta_pred = theta
        cov_pred = cov + q_mat

        h_vec = np.array([1.0, float(x[idx])], dtype=np.float64)
        y_hat = float(np.dot(h_vec, theta_pred))
        innov = float(y[idx] - y_hat)
        s_var = float(h_vec @ cov_pred @ h_vec + obs_noise_r)
        s_var = max(s_var, 1e-12)

        last_prior_theta = theta_pred.copy()
        last_innov = innov
        last_innov_std = math.sqrt(s_var)

        # 2. 后验更新步（Joseph 形式保证协方差对称半正定）
        k_gain = (cov_pred @ h_vec) / s_var
        theta = theta_pred + k_gain * innov
        ikh = eye2 - np.outer(k_gain, h_vec)
        cov = ikh @ cov_pred @ ikh.T + obs_noise_r * np.outer(k_gain, k_gain)

    beta_se = math.sqrt(max(float(cov[1, 1]), 0.0))
    z_score = last_innov / last_innov_std if last_innov_std > 1e-12 else None
    return BetaEstimateResult(
        method="kalman_prior",
        quality_status="ok",
        n_observations=n,
        prior_alpha=float(last_prior_theta[0]),
        prior_beta=float(last_prior_theta[1]),
        posterior_alpha=float(theta[0]),
        posterior_beta=float(theta[1]),
        beta_std_error=beta_se,
        innovation=last_innov,
        innovation_std=last_innov_std,
        z_score=z_score,
    )


def estimate_beta_suite(
    *,
    ticker: str,
    benchmark_ticker: str,
    target_points: Sequence[ReturnPoint],
    benchmark_points: Sequence[ReturnPoint],
    as_of_time: datetime,
    min_observations: int = 20,
    rolling_window: int = 60,
    shrinkage_prior: float = 1.0,
    shrinkage_prior_std: float = 0.5,
    kalman_process_noise_q: float = 1e-4,
    kalman_obs_noise_r: float = 1e-3,
) -> BetaComparisonSuite:
    """运行全部四组 Beta 估计器并返回完整 Shadow 对比结果（纯确定性、严格防前视）。"""
    as_of_utc = _ensure_utc(as_of_time)
    _, y, x = align_causal_return_series(
        target_points,
        benchmark_points,
        as_of_time=as_of_utc,
    )
    static_res = _estimate_static(y, x, static_beta=shrinkage_prior)
    ols_res, vas_res = _estimate_rolling_and_vasicek(
        y,
        x,
        min_observations=min_observations,
        rolling_window=rolling_window,
        shrinkage_prior=shrinkage_prior,
        shrinkage_prior_std=shrinkage_prior_std,
    )
    kalman_res = _estimate_kalman_prior(
        y,
        x,
        min_observations=min_observations,
        prior_beta_init=shrinkage_prior,
        process_noise_q=kalman_process_noise_q,
        obs_noise_r=kalman_obs_noise_r,
    )
    return BetaComparisonSuite(
        ticker=ticker.upper(),
        benchmark_ticker=benchmark_ticker.upper(),
        as_of_time=as_of_utc,
        aligned_observations=int(len(y)),
        min_observations=min_observations,
        rolling_window=rolling_window,
        estimates={
            "static": static_res,
            "rolling_ols": ols_res,
            "vasicek_shrunk": vas_res,
            "kalman_prior": kalman_res,
        },
    )
