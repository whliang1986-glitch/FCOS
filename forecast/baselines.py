"""朴素预测基准（Phase F1-02）：hold_benchmark、same_as_prev_day、hist_vol_band。"""

from __future__ import annotations

import math
from collections.abc import Sequence
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

Direction = Literal["up", "down", "flat"]

DEFAULT_FLAT_THRESHOLD = 0.001


class BaselinePrediction(BaseModel):
    """朴素基准单条预测输出。"""

    model_config = ConfigDict(extra="forbid")

    name: str = Field(min_length=1)
    direction: Direction
    probability: float = Field(ge=0.0, le=1.0)
    expected_return: float
    lower_bound: float | None = None
    upper_bound: float | None = None
    volatility: float | None = None


def classify_direction(
    return_value: float,
    *,
    flat_threshold: float = DEFAULT_FLAT_THRESHOLD,
) -> Direction:
    """根据收益率与中性阈值判定方向。"""
    if return_value > flat_threshold:
        return "up"
    if return_value < -flat_threshold:
        return "down"
    return "flat"


def hold_benchmark(
    *,
    expected_return: float = 0.0,
    flat_threshold: float = DEFAULT_FLAT_THRESHOLD,
) -> BaselinePrediction:
    """持有/无变化基准：默认预测中性持平（flat），零超额预期。"""
    direction = classify_direction(expected_return, flat_threshold=flat_threshold)
    return BaselinePrediction(
        name="hold_benchmark",
        direction=direction,
        probability=0.5,
        expected_return=expected_return,
    )


def same_as_prev_day(
    prev_return: float,
    *,
    flat_threshold: float = DEFAULT_FLAT_THRESHOLD,
) -> BaselinePrediction:
    """昨日延续基准：假定今日方向与前一日收益率方向一致。"""
    direction = classify_direction(prev_return, flat_threshold=flat_threshold)
    # 轻微偏置但保持保守校准，避免过度自信
    confidence = 0.55 if direction != "flat" else 0.5
    return BaselinePrediction(
        name="same_as_prev_day",
        direction=direction,
        probability=confidence,
        expected_return=prev_return,
    )


def hist_vol_band(
    returns: Sequence[float],
    *,
    band_multiplier: float = 1.0,
    flat_threshold: float = DEFAULT_FLAT_THRESHOLD,
) -> BaselinePrediction:
    """历史波动率区间基准：基于历史收益率均值与标准差生成预期区间。"""
    if not returns:
        raise ValueError("hist_vol_band requires at least one historical return observation")
    if band_multiplier <= 0.0:
        raise ValueError("band_multiplier must be positive")

    n = len(returns)
    mean_ret = sum(returns) / n
    if n > 1:
        variance = sum((r - mean_ret) ** 2 for r in returns) / (n - 1)
        sigma = math.sqrt(variance)
    else:
        sigma = 0.0

    lower = mean_ret - band_multiplier * sigma
    upper = mean_ret + band_multiplier * sigma
    direction = classify_direction(mean_ret, flat_threshold=flat_threshold)

    if sigma > 0.0 and direction != "flat":
        signal_strength = min(abs(mean_ret) / sigma, 2.0) / 2.0
        probability = min(0.9, max(0.5, 0.5 + 0.25 * signal_strength))
    else:
        probability = 0.5

    return BaselinePrediction(
        name="hist_vol_band",
        direction=direction,
        probability=probability,
        expected_return=mean_ret,
        lower_bound=lower,
        upper_bound=upper,
        volatility=sigma,
    )


def compute_all_baselines(
    returns: Sequence[float],
    *,
    band_multiplier: float = 1.0,
    flat_threshold: float = DEFAULT_FLAT_THRESHOLD,
) -> dict[str, BaselinePrediction]:
    """统一计算全部三项朴素基准；returns 按时间升序排列。"""
    if not returns:
        raise ValueError("returns must not be empty to compute baselines")
    return {
        "hold_benchmark": hold_benchmark(flat_threshold=flat_threshold),
        "same_as_prev_day": same_as_prev_day(returns[-1], flat_threshold=flat_threshold),
        "hist_vol_band": hist_vol_band(
            returns,
            band_multiplier=band_multiplier,
            flat_threshold=flat_threshold,
        ),
    }
