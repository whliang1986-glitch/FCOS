"""防泄漏统一信号收缩融合与概率校准实验框架（v2.1 终稿 · Stage 3 模块 E-2）。

核心原则：
1. 严格受 ``UnlockReadinessReport`` 门控：有效独立样本（ESS）、总样本数或体制覆盖不足时，
   显式拒绝晋升，保留 ``uncalibrated_heuristic`` 标记。
2. 零跨折泄露：所有特征标准化、L2 Ridge 收缩系数、Platt Scaling 与 Isotonic（PAVA）校准器
   均只在各训练折内部拟合，仅在对应 Purged 验证折上做样本外推断。
3. 零重型依赖：纯 NumPy 实现，严格通过 mypy --strict。
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from typing import Literal

import numpy as np
from pydantic import BaseModel, ConfigDict, Field

from forecast.evaluation_protocol import (
    BootstrapComparisonResult,
    LabeledForecastSample,
    SplitManifest,
    UnlockReadinessReport,
    block_bootstrap_metric_diff,
    build_purged_walk_forward_splits,
    check_calibration_readiness,
)
from forecast.verifier import compute_brier_score, compute_log_loss

CalibratorName = Literal["uncalibrated", "platt", "isotonic"]


class PlattCalibrator:
    """一维 L2 正则逻辑回归 Platt Scaling 概率校准器（仅在训练折拟合）。"""

    def __init__(self, *, l2_reg: float = 1.0, max_iter: int = 50) -> None:
        self._l2_reg = l2_reg
        self._max_iter = max_iter
        self.slope: float = 1.0
        self.intercept: float = 0.0

    @staticmethod
    def _to_logit(p: np.ndarray) -> np.ndarray:
        clipped = np.clip(p, 1e-4, 1.0 - 1e-4)
        return np.asarray(np.log(clipped / (1.0 - clipped)), dtype=np.float64)

    def fit(self, probs: np.ndarray, labels: np.ndarray) -> PlattCalibrator:
        x = self._to_logit(probs)
        y = labels.astype(np.float64)
        w = np.array([0.0, 1.0], dtype=np.float64)  # [intercept, slope]
        x_mat = np.column_stack([np.ones(len(x), dtype=np.float64), x])
        reg = np.diag([0.0, self._l2_reg])

        for _ in range(self._max_iter):
            logits = np.clip(x_mat @ w, -20.0, 20.0)
            pred = 1.0 / (1.0 + np.exp(-logits))
            grad = x_mat.T @ (pred - y) + reg @ w
            weights = np.maximum(pred * (1.0 - pred), 1e-6)
            hess = (x_mat.T * weights) @ x_mat + reg + np.eye(2) * 1e-6
            step = np.linalg.solve(hess, grad)
            w = w - step
            if float(np.linalg.norm(step)) < 1e-6:
                break

        self.intercept = float(w[0])
        self.slope = float(w[1])
        return self

    def predict(self, probs: np.ndarray) -> np.ndarray:
        x = self._to_logit(probs)
        logits = np.clip(self.intercept + self.slope * x, -20.0, 20.0)
        return np.asarray(np.clip(1.0 / (1.0 + np.exp(-logits)), 0.01, 0.99), dtype=np.float64)


class IsotonicCalibrator:
    """基于 PAVA（Pool Adjacent Violators Algorithm）的单调非递减保序校准器。"""

    def __init__(self) -> None:
        self._x_knots: np.ndarray = np.array([0.0, 1.0], dtype=np.float64)
        self._y_knots: np.ndarray = np.array([0.0, 1.0], dtype=np.float64)

    def fit(self, probs: np.ndarray, labels: np.ndarray) -> IsotonicCalibrator:
        order = np.argsort(probs)
        x_sorted = probs[order].astype(np.float64)
        y_sorted = labels[order].astype(np.float64)

        # PAVA 合并相邻违背单调性的块
        blocks: list[list[float]] = []  # [sum_y, count, x_min, x_max]
        for x_val, y_val in zip(x_sorted, y_sorted, strict=True):
            blocks.append([float(y_val), 1.0, float(x_val), float(x_val)])
            while len(blocks) >= 2:
                prev_mean = blocks[-2][0] / blocks[-2][1]
                curr_mean = blocks[-1][0] / blocks[-1][1]
                if prev_mean <= curr_mean:
                    break
                last = blocks.pop()
                blocks[-1][0] += last[0]
                blocks[-1][1] += last[1]
                blocks[-1][3] = last[3]

        xs: list[float] = []
        ys: list[float] = []
        for b_sum, b_cnt, x_min, x_max in blocks:
            val = max(0.01, min(0.99, b_sum / b_cnt))
            xs.append(0.5 * (x_min + x_max))
            ys.append(val)

        self._x_knots = np.array(xs, dtype=np.float64)
        self._y_knots = np.array(ys, dtype=np.float64)
        return self

    def predict(self, probs: np.ndarray) -> np.ndarray:
        return np.asarray(
            np.clip(np.interp(probs, self._x_knots, self._y_knots), 0.01, 0.99),
            dtype=np.float64,
        )


class RidgeSignalCombiner:
    """训练折内标准化 + L2 Ridge 收缩多信号融合器（用于预期收益回归基准对比）。"""

    def __init__(self, *, alpha: float = 10.0) -> None:
        self._alpha = alpha
        self._feature_names: list[str] = []
        self._mean: np.ndarray = np.array([], dtype=np.float64)
        self._std: np.ndarray = np.array([], dtype=np.float64)
        self._intercept: float = 0.0
        self._weights: np.ndarray = np.array([], dtype=np.float64)

    def fit(
        self,
        feature_dicts: Sequence[dict[str, float]],
        targets: Sequence[float],
    ) -> RidgeSignalCombiner:
        if not feature_dicts:
            raise ValueError("feature_dicts must not be empty")
        self._feature_names = sorted({k for row in feature_dicts for k in row})
        x = self._to_matrix(feature_dicts)
        y = np.array(targets, dtype=np.float64)

        self._mean = np.mean(x, axis=0)
        raw_std = np.std(x, axis=0)
        self._std = np.where(raw_std > 1e-8, raw_std, 1.0)
        z = (x - self._mean) / self._std

        self._intercept = float(np.mean(y))
        y_centered = y - self._intercept
        d = z.shape[1]
        reg = self._alpha * np.eye(d, dtype=np.float64)
        self._weights = np.linalg.solve(z.T @ z + reg, z.T @ y_centered)
        return self

    def _to_matrix(self, feature_dicts: Sequence[dict[str, float]]) -> np.ndarray:
        n = len(feature_dicts)
        d = len(self._feature_names)
        mat = np.zeros((n, d), dtype=np.float64)
        for i, row in enumerate(feature_dicts):
            for j, key in enumerate(self._feature_names):
                val = row.get(key, 0.0)
                mat[i, j] = float(val) if math.isfinite(val) else 0.0
        return mat

    def predict(self, feature_dicts: Sequence[dict[str, float]]) -> np.ndarray:
        x = self._to_matrix(feature_dicts)
        z = (x - self._mean) / self._std
        return np.asarray(self._intercept + z @ self._weights, dtype=np.float64)


class CalibrationCandidateSummary(BaseModel):
    """单个概率校准候选在 Purged Walk-Forward 样本外的汇总表现。"""

    model_config = ConfigDict(extra="forbid")

    name: CalibratorName
    out_of_sample_count: int = Field(ge=0)
    mean_brier_score: float = Field(ge=0.0)
    mean_log_loss: float = Field(ge=0.0)
    ece: float = Field(ge=0.0, le=1.0)
    brier_vs_uncalibrated: BootstrapComparisonResult | None = None
    logloss_vs_uncalibrated: BootstrapComparisonResult | None = None


class CalibrationExperimentReport(BaseModel):
    """防泄漏概率校准实验完整报告与晋升建议。"""

    model_config = ConfigDict(extra="forbid")

    readiness: UnlockReadinessReport
    executed: bool
    split_manifest: SplitManifest | None = None
    candidates: dict[CalibratorName, CalibrationCandidateSummary] = Field(default_factory=dict)
    recommended_calibrator: CalibratorName = "uncalibrated"
    recommendation_reason: str


def compute_ece(
    probs: Sequence[float],
    hits: Sequence[bool],
    *,
    n_bins: int = 10,
) -> float:
    """计算预期校准误差 Expected Calibration Error (ECE)。"""
    n = len(probs)
    if n == 0:
        return 0.0
    p_arr = np.clip(np.array(probs, dtype=np.float64), 0.0, 1.0)
    y_arr = np.array([1.0 if h else 0.0 for h in hits], dtype=np.float64)
    edges = np.linspace(0.0, 1.0, n_bins + 1)
    ece = 0.0
    for idx in range(n_bins):
        lo, hi = edges[idx], edges[idx + 1]
        mask = (p_arr >= lo) & (p_arr <= hi if idx == n_bins - 1 else p_arr < hi)
        cnt = int(np.sum(mask))
        if cnt > 0:
            ece += (cnt / n) * abs(float(np.mean(p_arr[mask])) - float(np.mean(y_arr[mask])))
    return round(float(ece), 6)


def run_purged_calibration_experiment(
    samples: Sequence[LabeledForecastSample],
    *,
    min_ess: int = 60,
    min_total_samples: int = 150,
    min_per_class: int = 15,
    min_distinct_regimes: int = 2,
    n_splits: int = 4,
    embargo_hours: float = 24.0,
    block_size: int = 5,
    n_bootstrap: int = 400,
    seed: int = 42,
) -> CalibrationExperimentReport:
    """运行受 ESS 门控的 Purged Walk-Forward 概率校准实验。"""
    readiness = check_calibration_readiness(
        samples,
        min_ess=min_ess,
        min_total_samples=min_total_samples,
        min_per_class=min_per_class,
        min_distinct_regimes=min_distinct_regimes,
    )
    if not readiness.is_ready:
        return CalibrationExperimentReport(
            readiness=readiness,
            executed=False,
            recommended_calibrator="uncalibrated",
            recommendation_reason=(
                "未达到校准器多维解锁门槛，保持 uncalibrated_heuristic 状态："
                + "；".join(readiness.blockers)
            ),
        )

    min_train = max(20, len(samples) // (n_splits + 1))
    manifest = build_purged_walk_forward_splits(
        samples,
        n_splits=n_splits,
        min_train_size=min_train,
        embargo_hours=embargo_hours,
    )

    oos_hits: list[bool] = []
    oos_probs: dict[CalibratorName, list[float]] = {
        "uncalibrated": [],
        "platt": [],
        "isotonic": [],
    }

    for fold in manifest.folds:
        if len(fold.train_indices) < 10 or not fold.val_indices:
            continue
        train_p = np.array(
            [samples[i].raw_probability for i in fold.train_indices],
            dtype=np.float64,
        )
        train_y = np.array(
            [1.0 if samples[i].is_hit else 0.0 for i in fold.train_indices],
            dtype=np.float64,
        )
        val_p = np.array([samples[i].raw_probability for i in fold.val_indices], dtype=np.float64)

        platt = PlattCalibrator().fit(train_p, train_y)
        iso = IsotonicCalibrator().fit(train_p, train_y)

        platt_pred = platt.predict(val_p)
        iso_pred = iso.predict(val_p)

        for local_i, sample_idx in enumerate(fold.val_indices):
            oos_hits.append(samples[sample_idx].is_hit)
            oos_probs["uncalibrated"].append(float(val_p[local_i]))
            oos_probs["platt"].append(float(platt_pred[local_i]))
            oos_probs["isotonic"].append(float(iso_pred[local_i]))

    if not oos_hits:
        return CalibrationExperimentReport(
            readiness=readiness,
            executed=False,
            split_manifest=manifest,
            recommended_calibrator="uncalibrated",
            recommendation_reason="Purged 切分后无有效样本外验证折，保持 uncalibrated。",
        )

    base_brier = [
        compute_brier_score(p, h) for p, h in zip(oos_probs["uncalibrated"], oos_hits, strict=True)
    ]
    base_ll = [
        compute_log_loss(p, h) for p, h in zip(oos_probs["uncalibrated"], oos_hits, strict=True)
    ]

    summaries: dict[CalibratorName, CalibrationCandidateSummary] = {
        "uncalibrated": CalibrationCandidateSummary(
            name="uncalibrated",
            out_of_sample_count=len(oos_hits),
            mean_brier_score=float(np.mean(base_brier)),
            mean_log_loss=float(np.mean(base_ll)),
            ece=compute_ece(oos_probs["uncalibrated"], oos_hits),
        )
    }

    best_name: CalibratorName = "uncalibrated"
    best_brier = summaries["uncalibrated"].mean_brier_score

    for cname in ("platt", "isotonic"):
        cand_name: CalibratorName = cname
        c_brier = [
            compute_brier_score(p, h)
            for p, h in zip(oos_probs[cand_name], oos_hits, strict=True)
        ]
        c_ll = [
            compute_log_loss(p, h) for p, h in zip(oos_probs[cand_name], oos_hits, strict=True)
        ]
        brier_cmp = block_bootstrap_metric_diff(
            c_brier,
            base_brier,
            metric_name="brier_score",
            block_size=block_size,
            n_bootstrap=n_bootstrap,
            seed=seed,
        )
        ll_cmp = block_bootstrap_metric_diff(
            c_ll,
            base_ll,
            metric_name="log_loss",
            block_size=block_size,
            n_bootstrap=n_bootstrap,
            seed=seed,
        )
        mean_b = float(np.mean(c_brier))
        summaries[cand_name] = CalibrationCandidateSummary(
            name=cand_name,
            out_of_sample_count=len(oos_hits),
            mean_brier_score=mean_b,
            mean_log_loss=float(np.mean(c_ll)),
            ece=compute_ece(oos_probs[cand_name], oos_hits),
            brier_vs_uncalibrated=brier_cmp,
            logloss_vs_uncalibrated=ll_cmp,
        )
        if brier_cmp.significantly_better and ll_cmp.significantly_better and mean_b < best_brier:
            best_brier = mean_b
            best_name = cand_name

    if best_name == "uncalibrated":
        reason = (
            "Platt 与 Isotonic 在样本外时间块 Bootstrap 95% CI 下均未同时显著优于"
            "未校准基线，保持 uncalibrated。"
        )
    else:
        reason = (
            f"校准器 {best_name} 在 Purged Walk-Forward 样本外 Brier Score 与 Log Loss "
            "均显著优于基线（95% 时间块 Bootstrap CI 严格小于 0），"
            "建议经配置中心进入 shadow 灰度观察。"
        )

    return CalibrationExperimentReport(
        readiness=readiness,
        executed=True,
        split_manifest=manifest,
        candidates=summaries,
        recommended_calibrator=best_name,
        recommendation_reason=reason,
    )
