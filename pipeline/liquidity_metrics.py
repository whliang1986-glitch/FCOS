"""低频流动性代理与盘前价格冲击指标（v2.1 终稿 · Stage 2 模块 C-1）。

核心原则：
1. 概念诚实：在仅有 5 分钟 OHLCV 而无买卖方向订单流/盘口深度时，严禁将指标命名为标准 Kyle's λ；
   统一命名为无方向 ``price_impact_proxy``（价格冲击代理）与 ``amihud_illiquidity``。
2. 标的自身历史归一化：不采用跨标的写死的绝对倍数阈值，而是基于标的自身因果历史窗口
   （默认 60 日）计算 Amihud 自身分位数，超过配置分位（如 0.95）时触发 ``microstructure_warning``。
3. 优雅降级：零成交 Bar、异常打印、数据缺失或短历史时显式输出质量状态与警告原因，
   绝不制造虚假精确值，也不自动声称“未定价”。
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from datetime import UTC, datetime
from typing import Literal

import numpy as np
from pydantic import BaseModel, ConfigDict, Field

LiquidityQualityStatus = Literal["ok", "insufficient_history", "low_bar_coverage", "zero_volume"]


class DailyLiquidityPoint(BaseModel):
    """用于 Amihud 历史分位基线的单日成交额与收益率观测。"""

    model_config = ConfigDict(extra="forbid")

    effective_at: datetime
    observed_at: datetime
    daily_return: float
    dollar_volume: float = Field(ge=0.0)


class IntradayBarPoint(BaseModel):
    """盘前/盘中高频 Bar（如 5 分钟 OHLCV），用于计算无方向价格冲击代理。"""

    model_config = ConfigDict(extra="forbid")

    effective_at: datetime
    observed_at: datetime
    open_price: float = Field(gt=0.0)
    high_price: float = Field(gt=0.0)
    low_price: float = Field(gt=0.0)
    close_price: float = Field(gt=0.0)
    volume: float = Field(ge=0.0)
    dollar_volume: float | None = Field(default=None, ge=0.0)


class LiquidityMetricsResult(BaseModel):
    """微观结构低频流动性代理与质量诊断输出。"""

    model_config = ConfigDict(extra="forbid")

    ticker: str = Field(min_length=1)
    as_of_time: datetime
    session: str = "premarket"
    amihud_illiquidity: float | None = Field(default=None, ge=0.0)
    amihud_self_quantile: float | None = Field(default=None, ge=0.0, le=1.0)
    amihud_history_count: int = Field(default=0, ge=0)
    price_impact_proxy: float | None = Field(default=None, ge=0.0)
    zero_volume_bar_ratio: float | None = Field(default=None, ge=0.0, le=1.0)
    valid_bars: int = Field(default=0, ge=0)
    total_bars: int = Field(default=0, ge=0)
    microstructure_warning: bool = False
    quality_status: LiquidityQualityStatus = "ok"
    warning_reasons: list[str] = Field(default_factory=list)
    metric_disclaimer: str = (
        "基于低频 OHLCV 的无方向流动性与价格冲击代理指标（非标准逐笔订单流 Kyle λ）。"
    )


def _ensure_utc(dt: datetime) -> datetime:
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


def compute_amihud_ratio(abs_return: float, dollar_volume: float) -> float | None:
    """计算单期 Amihud 非流动性指标 |R| / DollarVolume（成交额 <= 0 时返回 None）。"""
    if not math.isfinite(abs_return) or not math.isfinite(dollar_volume) or dollar_volume <= 0.0:
        return None
    return abs(abs_return) / dollar_volume


def evaluate_liquidity_metrics(
    *,
    ticker: str,
    as_of_time: datetime,
    session: str = "premarket",
    window_return: float | None = None,
    window_dollar_volume: float | None = None,
    daily_history: Sequence[DailyLiquidityPoint] = (),
    intraday_bars: Sequence[IntradayBarPoint] = (),
    self_quantile_window: int = 60,
    min_history_days: int = 20,
    spike_quantile_threshold: float = 0.95,
    max_zero_volume_bar_ratio: float = 0.50,
) -> LiquidityMetricsResult:
    """纯确定性计算低频 Amihud 自身分位与盘前无方向价格冲击代理（严格防前视）。"""
    as_of_utc = _ensure_utc(as_of_time)
    warnings: list[str] = []

    # 1. 计算观察窗口 Amihud 与标的自身历史分位数（严格 observed_at <= as_of_time）
    current_amihud: float | None = None
    if window_return is not None and window_dollar_volume is not None:
        current_amihud = compute_amihud_ratio(abs(window_return), window_dollar_volume)

    valid_hist = [
        p
        for p in daily_history
        if _ensure_utc(p.observed_at) <= as_of_utc
        and math.isfinite(p.daily_return)
        and math.isfinite(p.dollar_volume)
        and p.dollar_volume > 0.0
    ]
    valid_hist.sort(key=lambda p: (_ensure_utc(p.effective_at), _ensure_utc(p.observed_at)))
    hist_amihud_vals = [
        abs(p.daily_return) / p.dollar_volume for p in valid_hist[-self_quantile_window:]
    ]

    amihud_quantile: float | None = None
    if current_amihud is not None and len(hist_amihud_vals) >= min_history_days:
        arr = np.array(hist_amihud_vals, dtype=np.float64)
        amihud_quantile = float(np.mean(arr <= current_amihud))
        if amihud_quantile >= spike_quantile_threshold:
            warnings.append(
                f"Amihud 非流动性位于标的近 {len(hist_amihud_vals)} 日自身 "
                f"{amihud_quantile:.1%} 分位（>= {spike_quantile_threshold:.0%}），"
                "单位成交额价格冲击异常放大。"
            )
    elif current_amihud is not None and len(hist_amihud_vals) < min_history_days:
        warnings.append(
            f"Amihud 自身历史基线不足（{len(hist_amihud_vals)} < {min_history_days} 日），"
            "无法做分位归一化。"
        )

    # 2. 基于因果过滤后的盘前/盘中 Bar 计算无方向价格冲击代理（price_impact_proxy）
    causal_bars = [b for b in intraday_bars if _ensure_utc(b.observed_at) <= as_of_utc]
    causal_bars.sort(key=lambda b: (_ensure_utc(b.effective_at), _ensure_utc(b.observed_at)))

    total_bars = len(causal_bars)
    zero_vol_bars = 0
    valid_bar_count = 0
    impact_samples: list[float] = []

    for bar in causal_bars:
        if bar.volume <= 0.0:
            zero_vol_bars += 1
            continue
        dvol = (
            float(bar.dollar_volume)
            if bar.dollar_volume is not None
            else float(bar.volume * bar.close_price)
        )
        if not math.isfinite(dvol) or dvol <= 0.0:
            zero_vol_bars += 1
            continue
        bar_ret = abs(bar.close_price - bar.open_price) / bar.open_price
        if not math.isfinite(bar_ret):
            continue
        valid_bar_count += 1
        # 无方向冲击代理：|bar_ret| / sqrt(dollar_volume)
        impact_samples.append(bar_ret / math.sqrt(dvol))

    zero_vol_ratio: float | None = None
    price_impact_proxy: float | None = None
    if total_bars > 0:
        zero_vol_ratio = zero_vol_bars / total_bars
        if valid_bar_count >= 3:
            # 使用中位数抵抗盘前单笔异常打印（outlier print）
            price_impact_proxy = float(np.median(np.array(impact_samples, dtype=np.float64)))
        if zero_vol_ratio > max_zero_volume_bar_ratio:
            warnings.append(
                f"观察时段零成交 Bar 占比达 {zero_vol_ratio:.1%}"
                f"（> {max_zero_volume_bar_ratio:.0%}），盘口连续性较差。"
            )

    # 3. 判定综合数据质量状态与警告标记
    quality: LiquidityQualityStatus = "ok"
    if window_dollar_volume is not None and window_dollar_volume <= 0.0:
        quality = "zero_volume"
        warnings.append("事件观察窗口成交额为零，无法计算流动性代理。")
    elif total_bars > 0 and valid_bar_count == 0:
        quality = "zero_volume"
    elif total_bars > 0 and (
        valid_bar_count < 3 or (zero_vol_ratio or 0.0) > max_zero_volume_bar_ratio
    ):
        quality = "low_bar_coverage"
    elif len(hist_amihud_vals) < min_history_days and current_amihud is not None:
        quality = "insufficient_history"

    has_warning = bool(
        quality in ("zero_volume", "low_bar_coverage")
        or (amihud_quantile is not None and amihud_quantile >= spike_quantile_threshold)
    )

    return LiquidityMetricsResult(
        ticker=ticker.upper(),
        as_of_time=as_of_utc,
        session=session,
        amihud_illiquidity=current_amihud,
        amihud_self_quantile=amihud_quantile,
        amihud_history_count=len(hist_amihud_vals),
        price_impact_proxy=price_impact_proxy,
        zero_volume_bar_ratio=zero_vol_ratio,
        valid_bars=valid_bar_count,
        total_bars=total_bars,
        microstructure_warning=has_warning,
        quality_status=quality,
        warning_reasons=warnings,
    )
