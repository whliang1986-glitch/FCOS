"""防泄漏时间序列验证协议、有效独立样本量（ESS）与时间块 Bootstrap（v2.1 终稿 · Stage 3 模块 E-1）。

核心原则：
1. 以多维证据门槛取代单一 ``N >= 100``：同时检查重叠折算后的有效独立样本量（ESS）、
   总样本量、正负类别覆盖与跨波动体制覆盖。
2. 标签感知的 Purge + Embargo：按每条预测的 ``[as_of_time, target_at]`` 真实持有区间剔除
   与验证折重叠的训练样本，杜绝跨期信息泄露。
3. 不把单次 Brier / Log Loss 下降直接称作统计显著：使用固定随机种子的时间块 Bootstrap
   估计 95% 置信区间，检验差异是否跨零。
"""

from __future__ import annotations

import hashlib
import json
from collections.abc import Sequence
from datetime import UTC, datetime, timedelta
from typing import Literal

import numpy as np
from pydantic import BaseModel, ConfigDict, Field


class LabeledForecastSample(BaseModel):
    """用于防泄漏验证与校准实验的已结算样本契约。"""

    model_config = ConfigDict(extra="forbid")

    sample_id: str = Field(min_length=1)
    ticker: str = Field(min_length=1)
    as_of_time: datetime
    target_at: datetime
    realized_direction: Literal["up", "down", "flat"]
    is_hit: bool
    raw_probability: float = Field(ge=0.0, le=1.0)
    realized_return: float
    regime_label: str = "normal"
    features: dict[str, float] = Field(default_factory=dict)


class UnlockReadinessReport(BaseModel):
    """统一信号融合与概率校准器的多维解锁准入报告。"""

    model_config = ConfigDict(extra="forbid")

    is_ready: bool
    total_samples: int = Field(ge=0)
    effective_sample_size: float = Field(ge=0.0)
    min_total_samples: int = Field(ge=1)
    min_ess: int = Field(ge=1)
    positive_hits: int = Field(ge=0)
    negative_misses: int = Field(ge=0)
    distinct_regimes: list[str] = Field(default_factory=list)
    blockers: list[str] = Field(default_factory=list)


class PurgedFoldSpec(BaseModel):
    """单个防泄漏时间序列验证折的精确切分规范。"""

    model_config = ConfigDict(extra="forbid")

    fold_index: int = Field(ge=0)
    train_indices: list[int]
    val_indices: list[int]
    purged_indices: list[int]
    embargoed_indices: list[int]
    val_start: datetime
    val_end: datetime


class SplitManifest(BaseModel):
    """可复现的时间序列切分清单与指纹哈希。"""

    model_config = ConfigDict(extra="forbid")

    protocol_version: str = "purged-wf-v1"
    total_samples: int = Field(ge=0)
    n_splits: int = Field(ge=1)
    embargo_hours: float = Field(ge=0.0)
    folds: list[PurgedFoldSpec]
    manifest_sha256: str = Field(min_length=64, max_length=64)


class BootstrapComparisonResult(BaseModel):
    """时间块 Bootstrap 损失差值（candidate - baseline）置信区间评估。"""

    model_config = ConfigDict(extra="forbid")

    metric_name: str
    candidate_mean: float
    baseline_mean: float
    mean_diff: float
    ci_low_95: float
    ci_high_95: float
    significantly_better: bool
    n_samples: int = Field(ge=0)
    block_size: int = Field(ge=1)
    n_bootstrap: int = Field(ge=1)


def _ensure_utc(dt: datetime) -> datetime:
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


def compute_effective_sample_size(samples: Sequence[LabeledForecastSample]) -> float:
    """按预测标签区间 ``[as_of_time, target_at]`` 重叠度计算有效独立样本量（Average Uniqueness）。

    每条样本 i 的并发重叠数 c_i >= 1，唯一性权重 u_i = 1 / c_i，总 ESS = sum(u_i)。
    若全部样本时间区间互不重叠，ESS 等于样本总数 N。
    """
    n = len(samples)
    if n == 0:
        return 0.0

    intervals = [(_ensure_utc(s.as_of_time), _ensure_utc(s.target_at)) for s in samples]
    ess = 0.0
    for start_i, end_i in intervals:
        concurrent = 0
        for start_j, end_j in intervals:
            if start_j <= end_i and start_i <= end_j:
                concurrent += 1
        ess += 1.0 / max(concurrent, 1)
    return round(ess, 4)


def check_calibration_readiness(
    samples: Sequence[LabeledForecastSample],
    *,
    min_ess: int = 60,
    min_total_samples: int = 150,
    min_per_class: int = 15,
    min_distinct_regimes: int = 2,
) -> UnlockReadinessReport:
    """多维检查样本是否满足启用融合与概率校准器的统计门槛。"""
    total = len(samples)
    ess = compute_effective_sample_size(samples)
    hits = sum(1 for s in samples if s.is_hit)
    misses = total - hits
    regimes = sorted({s.regime_label for s in samples if s.regime_label})

    blockers: list[str] = []
    if total < min_total_samples:
        blockers.append(f"总到期样本 {total} < 最低门槛 {min_total_samples}")
    if ess < float(min_ess):
        blockers.append(f"有效独立样本量 ESS={ess:.1f} < 最低门槛 {min_ess}")
    if hits < min_per_class or misses < min_per_class:
        blockers.append(
            f"命中/未命中类别覆盖不足（hits={hits}, misses={misses}, 要求各 >= {min_per_class}）"
        )
    if len(regimes) < min_distinct_regimes:
        blockers.append(
            f"市场体制覆盖不足（仅覆盖 {len(regimes)} 种体制: {regimes}, "
            f"要求 >= {min_distinct_regimes}）"
        )

    return UnlockReadinessReport(
        is_ready=len(blockers) == 0,
        total_samples=total,
        effective_sample_size=ess,
        min_total_samples=min_total_samples,
        min_ess=min_ess,
        positive_hits=hits,
        negative_misses=misses,
        distinct_regimes=regimes,
        blockers=blockers,
    )


def build_purged_walk_forward_splits(
    samples: Sequence[LabeledForecastSample],
    *,
    n_splits: int = 4,
    min_train_size: int = 20,
    embargo_hours: float = 24.0,
) -> SplitManifest:
    """构造标签感知的 Expanding Purged Walk-Forward 切分清单。

    规则：
    1. 样本按 ``as_of_time`` 升序排列后，将后段划分为 ``n_splits`` 个连续验证折。
    2. 对任意验证折 ``[val_start, val_end]``，仅允许 ``target_at < val_start`` 的历史样本进入训练；
       凡 ``as_of_time < val_start`` 且 ``target_at >= val_start`` 者记入 ``purged_indices``。
    3. 位于验证折之后 ``embargo_hours`` 内的样本不参与当前折（记录于 ``embargoed_indices``）。
    """
    if n_splits < 1:
        raise ValueError("n_splits must be >= 1")
    n = len(samples)
    if n < min_train_size + n_splits:
        raise ValueError(
            f"Insufficient samples ({n}) for min_train_size={min_train_size}, n_splits={n_splits}"
        )

    # 校验样本已按 as_of_time 升序排列
    times = [(_ensure_utc(s.as_of_time), _ensure_utc(s.target_at)) for s in samples]
    for idx in range(1, n):
        if times[idx][0] < times[idx - 1][0]:
            raise ValueError("samples must be sorted ascending by as_of_time")

    val_pool = n - min_train_size
    fold_size = max(1, val_pool // n_splits)
    embargo_delta = timedelta(hours=embargo_hours)

    folds: list[PurgedFoldSpec] = []
    for f_idx in range(n_splits):
        val_start_idx = min_train_size + f_idx * fold_size
        val_end_idx = n if f_idx == n_splits - 1 else min(n, val_start_idx + fold_size)
        if val_start_idx >= val_end_idx:
            break

        val_indices = list(range(val_start_idx, val_end_idx))
        val_start_ts = min(times[i][0] for i in val_indices)
        val_end_ts = max(times[i][1] for i in val_indices)
        embargo_end_ts = val_end_ts + embargo_delta

        train_indices: list[int] = []
        purged_indices: list[int] = []
        embargoed_indices: list[int] = []

        for i in range(n):
            if val_start_idx <= i < val_end_idx:
                continue
            s_start, s_end = times[i]
            if i < val_start_idx:
                if s_end < val_start_ts:
                    train_indices.append(i)
                else:
                    purged_indices.append(i)
            elif s_start <= embargo_end_ts:
                embargoed_indices.append(i)

        folds.append(
            PurgedFoldSpec(
                fold_index=f_idx,
                train_indices=train_indices,
                val_indices=val_indices,
                purged_indices=purged_indices,
                embargoed_indices=embargoed_indices,
                val_start=val_start_ts,
                val_end=val_end_ts,
            )
        )

    digest_payload = {
        "n_splits": n_splits,
        "embargo_hours": embargo_hours,
        "sample_ids": [s.sample_id for s in samples],
        "folds": [(f.train_indices, f.val_indices, f.purged_indices) for f in folds],
    }
    sha256 = hashlib.sha256(
        json.dumps(digest_payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
    ).hexdigest()

    return SplitManifest(
        total_samples=n,
        n_splits=len(folds),
        embargo_hours=embargo_hours,
        folds=folds,
        manifest_sha256=sha256,
    )


def block_bootstrap_metric_diff(
    candidate_losses: Sequence[float],
    baseline_losses: Sequence[float],
    *,
    metric_name: str = "brier_score",
    block_size: int = 5,
    n_bootstrap: int = 500,
    seed: int = 42,
) -> BootstrapComparisonResult:
    """使用移动时间块 Bootstrap 评估损失差值（candidate - baseline）的 95% 置信区间。

    对 Brier Score / Log Loss 等越小越优的损失指标，仅当 95% 置信区间上限 ``ci_high_95 < 0``
    时才判定 ``significantly_better=True``。
    """
    if len(candidate_losses) != len(baseline_losses):
        raise ValueError("candidate_losses and baseline_losses must have equal length")
    n = len(candidate_losses)
    if n == 0:
        raise ValueError("loss sequences must not be empty")

    cand = np.array(candidate_losses, dtype=np.float64)
    base = np.array(baseline_losses, dtype=np.float64)
    diffs = cand - base

    eff_block = max(1, min(block_size, n))
    rng = np.random.default_rng(seed)
    n_blocks = (n + eff_block - 1) // eff_block
    max_start = max(1, n - eff_block + 1)

    boot_means = np.empty(n_bootstrap, dtype=np.float64)
    for b in range(n_bootstrap):
        starts = rng.integers(0, max_start, size=n_blocks)
        sampled = np.concatenate([diffs[s : s + eff_block] for s in starts])[:n]
        boot_means[b] = float(np.mean(sampled))

    ci_low = float(np.quantile(boot_means, 0.025))
    ci_high = float(np.quantile(boot_means, 0.975))
    mean_diff = float(np.mean(diffs))

    return BootstrapComparisonResult(
        metric_name=metric_name,
        candidate_mean=float(np.mean(cand)),
        baseline_mean=float(np.mean(base)),
        mean_diff=mean_diff,
        ci_low_95=ci_low,
        ci_high_95=ci_high,
        significantly_better=ci_high < 0.0,
        n_samples=n,
        block_size=eff_block,
        n_bootstrap=n_bootstrap,
    )
