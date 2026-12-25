"""市场体制基准组与纯因果前向 HMM 观测层（v2.1 终稿 · Stage 1 模块 B）。

核心原则：
1. 简单基准先行：始终计算 ``vol_quantile_regime``（滚动波动分位数）与 ``ewma_volatility``。
2. 候选因果 HMM 仅作 Shadow 观测：
   - 仅使用 ``observed_at <= as_of_time`` 且已收盘的历史 Bar；
   - 特征标准化与 Baum-Welch 拟合严格限定在训练窗口内，严禁引入未来统计量；
   - 推断阶段仅使用纯因果前向滤波 ``P(S_t | O_{1:t})``，严禁 Viterbi 与后向平滑；
   - 样本不足、似然退化或协方差奇异时显式返回 ``not_estimable`` 与 ``unstable_fit``。
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from datetime import UTC, datetime
from typing import Literal

import numpy as np
from pydantic import BaseModel, ConfigDict, Field

RegimeLabel = Literal["low_vol", "normal", "high_vol_stress"]
HMMRegimeLabel = Literal["low_vol", "normal", "high_vol_stress", "not_estimable"]
RegimeQualityStatus = Literal["ok", "insufficient_history", "unstable_fit"]


class DailyBarPoint(BaseModel):
    """用于市场体制推断的单日行情观测。"""

    model_config = ConfigDict(extra="forbid")

    effective_at: datetime
    observed_at: datetime
    close_price: float = Field(gt=0.0)
    high_price: float | None = Field(default=None, gt=0.0)
    low_price: float | None = Field(default=None, gt=0.0)
    daily_return: float | None = None


class RegimeSnapshot(BaseModel):
    """市场隐藏体制观测快照（默认仅作观测与研究标签，不直接控权）。"""

    model_config = ConfigDict(extra="forbid")

    ticker: str = Field(min_length=1)
    as_of_time: datetime
    n_observations: int = Field(ge=0)
    vol_quantile_regime: RegimeLabel
    vol_quantile_rank: float | None = Field(default=None, ge=0.0, le=1.0)
    ewma_volatility: float = Field(ge=0.0)
    hmm_n_states: int = Field(ge=2, le=5)
    hmm_dominant_regime: HMMRegimeLabel = "not_estimable"
    hmm_state_probs: dict[str, float] = Field(default_factory=dict)
    regime_uncertainty: float | None = Field(default=None, ge=0.0, le=1.0)
    transition_self_persistence: float | None = Field(default=None, ge=0.0, le=1.0)
    quality_status: RegimeQualityStatus = "ok"
    missing_reason: str | None = None
    model_version: str = "regime-v1"


def _ensure_utc(dt: datetime) -> datetime:
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


def _logsumexp_1d(vals: np.ndarray) -> float:
    m = float(np.max(vals))
    if not math.isfinite(m):
        return -math.inf
    return m + math.log(float(np.sum(np.exp(vals - m))))


def _extract_causal_series(
    bars: Sequence[DailyBarPoint],
    *,
    as_of_time: datetime,
) -> tuple[np.ndarray, np.ndarray]:
    """过滤 observed_at <= as_of_time 并提取升序日收益率与日内振幅代理。"""
    as_of_utc = _ensure_utc(as_of_time)
    valid = [
        b
        for b in bars
        if _ensure_utc(b.observed_at) <= as_of_utc and math.isfinite(b.close_price)
    ]
    valid.sort(key=lambda b: (_ensure_utc(b.effective_at), _ensure_utc(b.observed_at)))

    returns: list[float] = []
    ranges: list[float] = []
    prev_close: float | None = None

    for bar in valid:
        ret: float | None = None
        if bar.daily_return is not None and math.isfinite(bar.daily_return):
            ret = float(bar.daily_return)
        elif prev_close is not None and prev_close > 0.0:
            ret = math.log(bar.close_price / prev_close)
        prev_close = bar.close_price

        if ret is None or not math.isfinite(ret):
            continue

        if (
            bar.high_price is not None
            and bar.low_price is not None
            and bar.high_price >= bar.low_price > 0.0
        ):
            rng = math.log(bar.high_price / bar.low_price)
        else:
            rng = abs(ret)
        returns.append(ret)
        ranges.append(rng)

    return np.array(returns, dtype=np.float64), np.array(ranges, dtype=np.float64)


def _compute_ewma_vol(returns: np.ndarray, *, span: int = 20) -> float:
    if len(returns) == 0:
        return 0.0
    if len(returns) == 1:
        return abs(float(returns[0]))
    alpha = 2.0 / (span + 1.0)
    ewma_var = float(returns[0] ** 2)
    for r in returns[1:]:
        ewma_var = (1.0 - alpha) * ewma_var + alpha * float(r * r)
    return math.sqrt(max(ewma_var, 0.0))


def _compute_vol_quantile_regime(
    returns: np.ndarray,
    *,
    vol_window: int = 252,
    short_window: int = 5,
) -> tuple[RegimeLabel, float | None, np.ndarray]:
    """基于过去滚动窗口的已实现波动率分位数判定简单体制基准。"""
    n = len(returns)
    rv = np.zeros(n, dtype=np.float64)
    for i in range(n):
        start = max(0, i - short_window + 1)
        seg = returns[start : i + 1]
        if len(seg) >= 2:
            rv[i] = float(np.std(seg, ddof=1))
        else:
            rv[i] = abs(float(seg[0]))

    if n < 20:
        return "normal", None, rv

    hist_rv = rv[-vol_window:]
    current_rv = float(hist_rv[-1])
    rank = float(np.mean(hist_rv <= current_rv))

    if rank < 0.33:
        label: RegimeLabel = "low_vol"
    elif rank > 0.75:
        label = "high_vol_stress"
    else:
        label = "normal"
    return label, rank, rv


def _log_diag_gaussian_pdf(
    obs: np.ndarray,
    means: np.ndarray,
    variances: np.ndarray,
) -> np.ndarray:
    """计算每个时刻 t 在各隐藏状态 k 下的对角高斯对数发射概率矩阵 (T, K)。"""
    t_len, d_dim = obs.shape
    k_states = means.shape[0]
    log_b = np.empty((t_len, k_states), dtype=np.float64)
    const = -0.5 * d_dim * math.log(2.0 * math.pi)
    for k in range(k_states):
        var_k = np.maximum(variances[k], 1e-4)
        diff = obs - means[k]
        log_det = -0.5 * float(np.sum(np.log(var_k)))
        quad = -0.5 * np.sum((diff * diff) / var_k, axis=1)
        log_b[:, k] = const + log_det + quad
    return log_b


def _fit_and_filter_causal_hmm(
    features: np.ndarray,
    *,
    n_states: int = 3,
    max_iter: int = 35,
    tol: float = 1e-4,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, float] | None:
    """在给定训练窗口内完成标准化 + Baum-Welch 拟合，并仅通过纯因果前向算法输出末时刻后验概率。

    返回 ``(probs, sorted_means, sorted_transmat, persistence)``；退化时返回 ``None``。
    """
    t_len, d_dim = features.shape
    if t_len < max(40, n_states * 15):
        return None

    # 严格在窗口内标准化，不引入窗口外任何统计量
    col_mean = np.mean(features, axis=0)
    col_std = np.std(features, axis=0)
    if np.any(~np.isfinite(col_mean)) or np.any(~np.isfinite(col_std)):
        return None
    safe_std = np.where(col_std > 1e-8, col_std, 1.0)
    z = (features - col_mean) / safe_std

    # 确定性按 log-RV（第 1 列）分位数初始化状态中心，保证结果完全可复现
    vol_col = z[:, 1]
    quantiles = np.linspace(0.15, 0.85, n_states)
    edges = np.quantile(vol_col, quantiles)

    means = np.zeros((n_states, d_dim), dtype=np.float64)
    variances = np.ones((n_states, d_dim), dtype=np.float64)
    for k in range(n_states):
        if n_states == 1:
            mask = np.ones(t_len, dtype=bool)
        elif k == 0:
            mask = vol_col <= edges[0]
        elif k == n_states - 1:
            mask = vol_col >= edges[-1]
        else:
            mask = (vol_col > edges[k - 1]) & (vol_col <= edges[k])
        if int(np.sum(mask)) >= 3:
            means[k] = np.mean(z[mask], axis=0)
            variances[k] = np.maximum(np.var(z[mask], axis=0), 0.1)
        else:
            means[k] = np.array([0.0, float(edges[k]), 0.0], dtype=np.float64)[:d_dim]
            variances[k] = np.ones(d_dim, dtype=np.float64)

    pi = np.full(n_states, 1.0 / n_states, dtype=np.float64)
    trans = np.full((n_states, n_states), 0.1 / max(n_states - 1, 1), dtype=np.float64)
    np.fill_diagonal(trans, 0.9)

    prev_ll = -math.inf
    for _ in range(max_iter):
        log_b = _log_diag_gaussian_pdf(z, means, variances)
        log_pi = np.log(np.maximum(pi, 1e-12))
        log_a = np.log(np.maximum(trans, 1e-12))

        # E-step 仅用于训练窗口内的参数估计（Baum-Welch EM）
        log_alpha = np.empty((t_len, n_states), dtype=np.float64)
        log_alpha[0] = log_pi + log_b[0]
        for t in range(1, t_len):
            for j in range(n_states):
                log_alpha[t, j] = log_b[t, j] + _logsumexp_1d(log_alpha[t - 1] + log_a[:, j])

        ll = _logsumexp_1d(log_alpha[-1])
        if not math.isfinite(ll):
            return None

        log_beta = np.zeros((t_len, n_states), dtype=np.float64)
        for t in range(t_len - 2, -1, -1):
            for i in range(n_states):
                log_beta[t, i] = _logsumexp_1d(log_a[i, :] + log_b[t + 1, :] + log_beta[t + 1, :])

        log_gamma = log_alpha + log_beta - ll
        gamma = np.exp(log_gamma)
        gamma_sum = np.sum(gamma, axis=0)
        if np.any(gamma_sum < 1e-6) or np.any(~np.isfinite(gamma)):
            return None

        # 计算转移期望 xi_sum
        xi_sum = np.zeros((n_states, n_states), dtype=np.float64)
        for t in range(t_len - 1):
            log_xi = (
                log_alpha[t, :, None]
                + log_a
                + log_b[t + 1, None, :]
                + log_beta[t + 1, None, :]
                - ll
            )
            xi_sum += np.exp(log_xi)

        # M-step（带轻微 Dirichlet 平滑防止状态塌缩）
        pi = np.maximum(gamma[0], 1e-6)
        pi = pi / np.sum(pi)

        trans_num = xi_sum + 1e-3
        trans = trans_num / np.sum(trans_num, axis=1, keepdims=True)

        for k in range(n_states):
            w_k = gamma[:, k]
            w_sum = float(np.sum(w_k))
            means[k] = (w_k @ z) / w_sum
            diff = z - means[k]
            variances[k] = np.maximum((w_k @ (diff * diff)) / w_sum, 0.05)

        if abs(ll - prev_ll) < tol:
            break
        prev_ll = ll

    # 推断阶段：严格纯因果前向滤波 P(S_T | O_{1:T})（完全不碰后向 beta）
    log_b_final = _log_diag_gaussian_pdf(z, means, variances)
    log_pi_final = np.log(np.maximum(pi, 1e-12))
    log_a_final = np.log(np.maximum(trans, 1e-12))

    fwd = log_pi_final + log_b_final[0]
    fwd -= _logsumexp_1d(fwd)
    for t in range(1, t_len):
        next_fwd = np.empty(n_states, dtype=np.float64)
        for j in range(n_states):
            next_fwd[j] = log_b_final[t, j] + _logsumexp_1d(fwd + log_a_final[:, j])
        next_fwd -= _logsumexp_1d(next_fwd)
        fwd = next_fwd

    probs = np.exp(fwd)
    if np.any(~np.isfinite(probs)) or float(np.sum(probs)) <= 0.0:
        return None
    probs = probs / float(np.sum(probs))

    # 按波动率特征均值（第 1 维）升序重排，消除标签翻转
    order = np.argsort(means[:, 1])
    sorted_probs = probs[order]
    sorted_means = means[order]
    sorted_trans = trans[np.ix_(order, order)]
    persistence = float(np.mean(np.diag(sorted_trans)))
    return sorted_probs, sorted_means, sorted_trans, persistence


def _state_names_for_k(n_states: int) -> list[str]:
    if n_states == 2:
        return ["low_vol", "high_vol_stress"]
    if n_states == 3:
        return ["low_vol", "normal", "high_vol_stress"]
    names = ["low_vol"]
    for idx in range(1, n_states - 1):
        names.append(f"normal_{idx}")
    names.append("high_vol_stress")
    return names


def infer_market_regime(
    *,
    ticker: str,
    bars: Sequence[DailyBarPoint],
    as_of_time: datetime,
    vol_window: int = 252,
    ewma_span: int = 20,
    hmm_enabled: bool = True,
    hmm_n_states: int = 3,
    hmm_min_observations: int = 60,
) -> RegimeSnapshot:
    """运行低复杂度波动基准 + 候选纯因果前向 HMM，输出市场体制观测快照。"""
    as_of_utc = _ensure_utc(as_of_time)
    returns, ranges = _extract_causal_series(bars, as_of_time=as_of_utc)
    n = int(len(returns))
    ewma_vol = _compute_ewma_vol(returns, span=ewma_span)
    vol_regime, vol_rank, rv_series = _compute_vol_quantile_regime(
        returns,
        vol_window=vol_window,
    )

    if n < 20:
        return RegimeSnapshot(
            ticker=ticker.upper(),
            as_of_time=as_of_utc,
            n_observations=n,
            vol_quantile_regime="normal",
            vol_quantile_rank=None,
            ewma_volatility=ewma_vol,
            hmm_n_states=hmm_n_states,
            hmm_dominant_regime="not_estimable",
            hmm_state_probs={},
            regime_uncertainty=None,
            transition_self_persistence=None,
            quality_status="insufficient_history",
            missing_reason=f"有效日频收益率仅 {n} 条（< 20），无法稳定估计市场体制。",
        )

    if not hmm_enabled:
        return RegimeSnapshot(
            ticker=ticker.upper(),
            as_of_time=as_of_utc,
            n_observations=n,
            vol_quantile_regime=vol_regime,
            vol_quantile_rank=vol_rank,
            ewma_volatility=ewma_vol,
            hmm_n_states=hmm_n_states,
            hmm_dominant_regime="not_estimable",
            hmm_state_probs={},
            regime_uncertainty=None,
            transition_self_persistence=None,
            quality_status="ok",
            missing_reason="HMM 观测开关未启用，仅输出滚动波动分位数与 EWMA 基准。",
        )

    if n < hmm_min_observations:
        return RegimeSnapshot(
            ticker=ticker.upper(),
            as_of_time=as_of_utc,
            n_observations=n,
            vol_quantile_regime=vol_regime,
            vol_quantile_rank=vol_rank,
            ewma_volatility=ewma_vol,
            hmm_n_states=hmm_n_states,
            hmm_dominant_regime="not_estimable",
            hmm_state_probs={},
            regime_uncertainty=None,
            transition_self_persistence=None,
            quality_status="insufficient_history",
            missing_reason=f"有效日频观测 {n} < HMM 最低拟合门槛 {hmm_min_observations}。",
        )

    window_slice = slice(max(0, n - vol_window), n)
    feat_matrix = np.column_stack(
        [
            returns[window_slice],
            np.log(np.maximum(rv_series[window_slice], 1e-5)),
            ranges[window_slice],
        ]
    )

    fitted = _fit_and_filter_causal_hmm(feat_matrix, n_states=hmm_n_states)
    if fitted is None:
        return RegimeSnapshot(
            ticker=ticker.upper(),
            as_of_time=as_of_utc,
            n_observations=n,
            vol_quantile_regime=vol_regime,
            vol_quantile_rank=vol_rank,
            ewma_volatility=ewma_vol,
            hmm_n_states=hmm_n_states,
            hmm_dominant_regime="not_estimable",
            hmm_state_probs={},
            regime_uncertainty=None,
            transition_self_persistence=None,
            quality_status="unstable_fit",
            missing_reason="滚动 Baum-Welch 拟合出现状态退化或数值不稳定，降级为 not_estimable。",
        )

    probs, _, _, persistence = fitted
    names = _state_names_for_k(hmm_n_states)
    prob_map = {name: round(float(p), 6) for name, p in zip(names, probs, strict=True)}
    dom_idx = int(np.argmax(probs))
    raw_dom = names[dom_idx]
    dominant: HMMRegimeLabel = (
        "low_vol"
        if raw_dom == "low_vol"
        else ("high_vol_stress" if raw_dom == "high_vol_stress" else "normal")
    )

    # 归一化香农熵：0 表示极度确信，1 表示完全均匀不确定
    entropy = -sum(float(p) * math.log(max(float(p), 1e-12)) for p in probs)
    norm_entropy = max(0.0, min(1.0, entropy / math.log(hmm_n_states)))

    return RegimeSnapshot(
        ticker=ticker.upper(),
        as_of_time=as_of_utc,
        n_observations=n,
        vol_quantile_regime=vol_regime,
        vol_quantile_rank=vol_rank,
        ewma_volatility=ewma_vol,
        hmm_n_states=hmm_n_states,
        hmm_dominant_regime=dominant,
        hmm_state_probs=prob_map,
        regime_uncertainty=round(norm_entropy, 6),
        transition_self_persistence=round(persistence, 6),
        quality_status="ok",
    )
