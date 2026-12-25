"""去重后事件到达强度基准与单变量 Hawkes 自激点过程探索模块（v2.1 终稿 · Stage 4）。

核心原则：
1. 去重与新颖度先行：强制按 ``cluster_id`` 归并同一事件（取最早 ``observed_at``），
   并过滤低新颖度转载/复述，防止机器人转载制造虚假自激。
2. 简单基准先行：始终输出 24h/7d 滚动计数与指数衰减强度，作为对照基准。
3. 探索性 Hawkes 点过程严格约束：
   - 仅使用 ``observed_at <= as_of_time`` 的因果事件流；
   - O(N) 递推对数似然拟合，强制分支比 ``branching_ratio = alpha / beta < 0.95``（亚临界稳态）；
   - 样本不足、跨度过短或未通过 AIC 检验跑赢齐次泊松基线时，显式返回 ``not_estimable`` 或
     ``no_self_excitation_over_poisson``，绝不伪造“叙事风暴”告警。
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from datetime import UTC, datetime, timedelta
from typing import Literal

import numpy as np
from pydantic import BaseModel, ConfigDict, Field

HawkesFitStatus = Literal[
    "estimable",
    "no_self_excitation_over_poisson",
    "insufficient_events",
    "not_estimable",
]


class DeduplicatedEventPoint(BaseModel):
    """经事件聚类归并后的单条离散事件到达观测点。"""

    model_config = ConfigDict(extra="forbid")

    event_id: str = Field(min_length=1)
    cluster_id: str = Field(min_length=1)
    observed_at: datetime
    published_at: datetime | None = None
    novelty_score: float = Field(default=1.0, ge=0.0, le=1.0)
    independent_source_count: int = Field(default=1, ge=1)


class EventIntensityResult(BaseModel):
    """事件到达强度简单基准 + 探索性 Hawkes 点过程诊断输出。"""

    model_config = ConfigDict(extra="forbid")

    scope_key: str = Field(min_length=1)
    as_of_time: datetime
    raw_event_count: int = Field(ge=0)
    deduplicated_novel_count: int = Field(ge=0)
    duplicates_collapsed: int = Field(ge=0)
    low_novelty_filtered: int = Field(ge=0)
    rolling_count_24h: int = Field(ge=0)
    rolling_count_7d: int = Field(ge=0)
    exp_decay_intensity: float = Field(ge=0.0)
    baseline_rate_per_day: float = Field(ge=0.0)
    surge_ratio_24h_vs_baseline: float | None = Field(default=None, ge=0.0)
    hawkes_status: HawkesFitStatus = "insufficient_events"
    hawkes_mu_per_hour: float | None = Field(default=None, ge=0.0)
    hawkes_alpha_per_hour: float | None = Field(default=None, ge=0.0)
    hawkes_beta_per_hour: float | None = Field(default=None, gt=0.0)
    hawkes_branching_ratio: float | None = Field(default=None, ge=0.0, lt=1.0)
    hawkes_current_intensity: float | None = Field(default=None, ge=0.0)
    poisson_aic: float | None = None
    hawkes_aic: float | None = None
    not_estimable_reason: str | None = None
    disclaimer: str = (
        "探索性去重事件强度统计：新闻/公告密度上升不等同于真实基本面风险，"
        "需结合证据等级与价格反应交叉印证。"
    )


def _ensure_utc(dt: datetime) -> datetime:
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


def _hawkes_log_likelihood_hours(
    t_hours: np.ndarray,
    horizon_hours: float,
    mu: float,
    alpha: float,
    beta: float,
) -> float:
    """单变量指数核 Hawkes 过程 O(N) 精确对数似然（时间单位：小时）。"""
    if mu <= 1e-10 or alpha < 0.0 or beta <= 1e-6 or alpha >= beta:
        return -math.inf

    n = len(t_hours)
    if n == 0 or horizon_hours <= 0.0:
        return -math.inf

    # 递推 R_k = exp(-beta * (t_k - t_{k-1})) * (1 + R_{k-1})
    ll = 0.0
    r_prev = 0.0
    for k in range(n):
        if k > 0:
            dt = float(t_hours[k] - t_hours[k - 1])
            r_curr = math.exp(-beta * max(dt, 0.0)) * (1.0 + r_prev)
        else:
            r_curr = 0.0
        lam = mu + alpha * r_curr
        if lam <= 1e-15 or not math.isfinite(lam):
            return -math.inf
        ll += math.log(lam)
        r_prev = r_curr

    # 积分补偿项：mu * T + (alpha / beta) * sum(1 - exp(-beta * (T - t_k)))
    tail = 1.0 - np.exp(-beta * np.maximum(horizon_hours - t_hours, 0.0))
    compensator = mu * horizon_hours + (alpha / beta) * float(np.sum(tail))
    return ll - compensator


def _fit_hawkes_mle_grid(
    t_hours: np.ndarray,
    horizon_hours: float,
) -> tuple[float, float, float, float, float] | None:
    """确定性网格 + 局部坐标细化拟合亚临界单变量 Hawkes 过程。

    返回 ``(mu, alpha, beta, hawkes_ll, poisson_ll)``；无法收敛或数值退化时返回 ``None``。
    """
    n = len(t_hours)
    if n < 12 or horizon_hours < 24.0:
        return None

    lam_poisson = n / horizon_hours
    if lam_poisson <= 1e-10:
        return None
    poisson_ll = n * math.log(lam_poisson) - lam_poisson * horizon_hours

    # 粗网格搜索（覆盖小时级到数日级衰减半衰期，严格亚临界 branching ratio <= 0.90）
    beta_grid = (0.04, 0.1, 0.25, 0.6, 1.5, 3.0)
    br_grid = (0.1, 0.25, 0.45, 0.65, 0.80, 0.90)
    mu_scales = (0.15, 0.35, 0.60, 0.85)

    best_ll = -math.inf
    best_params: tuple[float, float, float] | None = None

    for beta in beta_grid:
        for br in br_grid:
            alpha = br * beta
            for m_scale in mu_scales:
                mu = max(lam_poisson * (1.0 - br) * m_scale, 1e-6)
                ll = _hawkes_log_likelihood_hours(t_hours, horizon_hours, mu, alpha, beta)
                if ll > best_ll:
                    best_ll = ll
                    best_params = (mu, alpha, beta)

    if best_params is None or not math.isfinite(best_ll):
        return None

    # 局部乘法步长坐标细化（确定性、无随机种子漂移）
    mu_b, alpha_b, beta_b = best_params
    br_b = alpha_b / beta_b
    for step in (0.25, 0.10, 0.04):
        improved = True
        iters = 0
        while improved and iters < 12:
            improved = False
            iters += 1
            for d_mu in (-step, 0.0, step):
                cand_mu = max(mu_b * (1.0 + d_mu), 1e-6)
                for d_br in (-step, 0.0, step):
                    cand_br = max(0.01, min(0.94, br_b + d_br * 0.5))
                    for d_beta in (-step, 0.0, step):
                        cand_beta = max(0.01, min(6.0, beta_b * (1.0 + d_beta)))
                        cand_alpha = cand_br * cand_beta
                        ll = _hawkes_log_likelihood_hours(
                            t_hours,
                            horizon_hours,
                            cand_mu,
                            cand_alpha,
                            cand_beta,
                        )
                        if ll > best_ll + 1e-6:
                            best_ll = ll
                            mu_b, alpha_b, beta_b, br_b = (
                                cand_mu,
                                cand_alpha,
                                cand_beta,
                                cand_br,
                            )
                            improved = True

    return mu_b, alpha_b, beta_b, best_ll, poisson_ll


def evaluate_event_intensity(
    *,
    scope_key: str,
    events: Sequence[DeduplicatedEventPoint],
    as_of_time: datetime,
    lookback_days: int = 30,
    min_novelty_score: float = 0.30,
    decay_half_life_hours: float = 24.0,
    min_events_for_hawkes: int = 12,
    enable_hawkes: bool = True,
) -> EventIntensityResult:
    """评估去重后事件到达强度基准与探索性 Hawkes 自激状态（严格防前视）。"""
    as_of_utc = _ensure_utc(as_of_time)
    window_start = as_of_utc - timedelta(days=lookback_days)

    # 1. 严格防前视过滤 + 按 cluster_id 归并去重（取最早 observed_at）
    causal_in_window = [
        ev
        for ev in events
        if window_start <= _ensure_utc(ev.observed_at) <= as_of_utc
    ]
    raw_count = len(causal_in_window)

    by_cluster: dict[str, DeduplicatedEventPoint] = {}
    for ev in causal_in_window:
        prev = by_cluster.get(ev.cluster_id)
        if prev is None or _ensure_utc(ev.observed_at) < _ensure_utc(prev.observed_at):
            by_cluster[ev.cluster_id] = ev

    duplicates_collapsed = raw_count - len(by_cluster)

    novel_events: list[DeduplicatedEventPoint] = []
    low_novelty_filtered = 0
    for ev in by_cluster.values():
        if ev.novelty_score < min_novelty_score:
            low_novelty_filtered += 1
        else:
            novel_events.append(ev)

    novel_events.sort(key=lambda e: (_ensure_utc(e.observed_at), e.cluster_id))
    n_novel = len(novel_events)

    # 2. 简单低复杂度基准（24h 计数、7d 计数、指数衰减强度、24h 相对基线激增比）
    cutoff_24h = as_of_utc - timedelta(hours=24)
    cutoff_7d = as_of_utc - timedelta(days=7)
    count_24h = sum(1 for e in novel_events if _ensure_utc(e.observed_at) >= cutoff_24h)
    count_7d = sum(1 for e in novel_events if _ensure_utc(e.observed_at) >= cutoff_7d)

    decay_rate = math.log(2.0) / max(decay_half_life_hours, 1e-3)
    exp_intensity = 0.0
    for ev in novel_events:
        age_hours = (as_of_utc - _ensure_utc(ev.observed_at)).total_seconds() / 3600.0
        exp_intensity += ev.novelty_score * math.exp(-decay_rate * max(age_hours, 0.0))

    baseline_rate_per_day = n_novel / max(float(lookback_days), 1.0)
    surge_ratio = (
        round(count_24h / baseline_rate_per_day, 4) if baseline_rate_per_day > 1e-9 else None
    )

    if not enable_hawkes:
        return EventIntensityResult(
            scope_key=scope_key,
            as_of_time=as_of_utc,
            raw_event_count=raw_count,
            deduplicated_novel_count=n_novel,
            duplicates_collapsed=duplicates_collapsed,
            low_novelty_filtered=low_novelty_filtered,
            rolling_count_24h=count_24h,
            rolling_count_7d=count_7d,
            exp_decay_intensity=round(exp_intensity, 6),
            baseline_rate_per_day=round(baseline_rate_per_day, 6),
            surge_ratio_24h_vs_baseline=surge_ratio,
            hawkes_status="not_estimable",
            not_estimable_reason="Hawkes 探索开关未启用，仅输出简单计数与指数衰减基准。",
        )

    if n_novel < min_events_for_hawkes:
        return EventIntensityResult(
            scope_key=scope_key,
            as_of_time=as_of_utc,
            raw_event_count=raw_count,
            deduplicated_novel_count=n_novel,
            duplicates_collapsed=duplicates_collapsed,
            low_novelty_filtered=low_novelty_filtered,
            rolling_count_24h=count_24h,
            rolling_count_7d=count_7d,
            exp_decay_intensity=round(exp_intensity, 6),
            baseline_rate_per_day=round(baseline_rate_per_day, 6),
            surge_ratio_24h_vs_baseline=surge_ratio,
            hawkes_status="insufficient_events",
            not_estimable_reason=(
                f"去重新颖事件仅 {n_novel} 条（< 最低门槛 {min_events_for_hawkes} 条），"
                "拒绝拟合 Hawkes 点过程。"
            ),
        )

    # 3. 拟合单变量指数核 Hawkes 并与齐次泊松 AIC 对比
    horizon_hours = float(lookback_days * 24)
    t_hours = np.array(
        [
            (_ensure_utc(ev.observed_at) - window_start).total_seconds() / 3600.0
            for ev in novel_events
        ],
        dtype=np.float64,
    )
    fitted = _fit_hawkes_mle_grid(t_hours, horizon_hours)
    if fitted is None:
        return EventIntensityResult(
            scope_key=scope_key,
            as_of_time=as_of_utc,
            raw_event_count=raw_count,
            deduplicated_novel_count=n_novel,
            duplicates_collapsed=duplicates_collapsed,
            low_novelty_filtered=low_novelty_filtered,
            rolling_count_24h=count_24h,
            rolling_count_7d=count_7d,
            exp_decay_intensity=round(exp_intensity, 6),
            baseline_rate_per_day=round(baseline_rate_per_day, 6),
            surge_ratio_24h_vs_baseline=surge_ratio,
            hawkes_status="not_estimable",
            not_estimable_reason="Hawkes 似然优化未收敛或参数退化。",
        )

    mu, alpha, beta, hawkes_ll, poisson_ll = fitted
    # AIC: 泊松 1 参数，Hawkes 3 参数
    poisson_aic = 2.0 * 1.0 - 2.0 * poisson_ll
    hawkes_aic = 2.0 * 3.0 - 2.0 * hawkes_ll

    # 必须严格在 AIC 上优于齐次泊松（差值 > 2.0）才承认存在统计自激特征
    if hawkes_aic >= poisson_aic - 2.0:
        return EventIntensityResult(
            scope_key=scope_key,
            as_of_time=as_of_utc,
            raw_event_count=raw_count,
            deduplicated_novel_count=n_novel,
            duplicates_collapsed=duplicates_collapsed,
            low_novelty_filtered=low_novelty_filtered,
            rolling_count_24h=count_24h,
            rolling_count_7d=count_7d,
            exp_decay_intensity=round(exp_intensity, 6),
            baseline_rate_per_day=round(baseline_rate_per_day, 6),
            surge_ratio_24h_vs_baseline=surge_ratio,
            hawkes_status="no_self_excitation_over_poisson",
            poisson_aic=round(poisson_aic, 3),
            hawkes_aic=round(hawkes_aic, 3),
            not_estimable_reason=(
                f"Hawkes AIC ({hawkes_aic:.2f}) 未显著优于齐次泊松基线 ({poisson_aic:.2f})，"
                "未观测到显著事件自激。"
            ),
        )

    branching_ratio = alpha / beta
    current_lam = mu + alpha * float(
        np.sum(np.exp(-beta * np.maximum(horizon_hours - t_hours, 0.0)))
    )

    return EventIntensityResult(
        scope_key=scope_key,
        as_of_time=as_of_utc,
        raw_event_count=raw_count,
        deduplicated_novel_count=n_novel,
        duplicates_collapsed=duplicates_collapsed,
        low_novelty_filtered=low_novelty_filtered,
        rolling_count_24h=count_24h,
        rolling_count_7d=count_7d,
        exp_decay_intensity=round(exp_intensity, 6),
        baseline_rate_per_day=round(baseline_rate_per_day, 6),
        surge_ratio_24h_vs_baseline=surge_ratio,
        hawkes_status="estimable",
        hawkes_mu_per_hour=round(mu, 6),
        hawkes_alpha_per_hour=round(alpha, 6),
        hawkes_beta_per_hour=round(beta, 6),
        hawkes_branching_ratio=round(branching_ratio, 4),
        hawkes_current_intensity=round(current_lam, 6),
        poisson_aic=round(poisson_aic, 3),
        hawkes_aic=round(hawkes_aic, 3),
    )
