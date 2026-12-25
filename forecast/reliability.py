"""五维非聚合预测可信度与风险评估向量（v2.1 终稿 · Stage 0 模块 D）。

设计原则：
1. 不输出实盘仓位或分数凯利下注比例，严格恪守 FCOS 纯研究与决策支持边界。
2. 沿袭 SCIIE 四维影响矩阵思想，将预测质量拆分为五个正交维度，绝不混成一个黑盒总分。
3. 样本未校准、盘前流动性不足、历史数据过短或市场体制高不确定时，必须显式写入 caveats。
"""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

ForecastReliabilityLevel = Literal["calibrated", "uncalibrated_heuristic", "low_sample"]
ExpectedReturnQualityLevel = Literal["above_baseline", "parity", "unverified"]
LiquidityRiskLevel = Literal["low", "elevated", "high_low_liquidity"]
EvidenceQualityLevel = Literal["A", "B", "C", "D", "macro_only"]


class ForecastReliabilityProfile(BaseModel):
    """预测五维非聚合可信度与风险向量（不构成仓位建议）。"""

    model_config = ConfigDict(extra="forbid")

    forecast_reliability: ForecastReliabilityLevel
    expected_return_quality: ExpectedReturnQualityLevel
    liquidity_risk: LiquidityRiskLevel
    evidence_quality: EvidenceQualityLevel
    regime_uncertainty: float | None = Field(default=None, ge=0.0, le=1.0)
    caveats: list[str] = Field(default_factory=list)


def build_reliability_profile(
    *,
    is_calibrated: bool = False,
    effective_sample_size: float = 0.0,
    min_ess_for_calibration: int = 60,
    beats_baseline_out_of_sample: bool | None = None,
    pricing_state: str | None = None,
    is_liquid: bool = True,
    microstructure_warning: bool = False,
    evidence_tier: EvidenceQualityLevel = "macro_only",
    regime_uncertainty: float | None = None,
    beta_quality_status: str = "ok",
    extra_caveats: list[str] | None = None,
) -> ForecastReliabilityProfile:
    """纯确定性构造五维预测可信度与风险评估向量。"""
    caveats: list[str] = list(extra_caveats or [])

    if is_calibrated and effective_sample_size >= float(min_ess_for_calibration):
        reliability: ForecastReliabilityLevel = "calibrated"
    elif effective_sample_size < float(min_ess_for_calibration):
        reliability = "low_sample"
        caveats.append(
            f"有效独立样本不足（ESS={effective_sample_size:.1f} < {min_ess_for_calibration}），"
            "当前概率尚未经过样本外校准。"
        )
    else:
        reliability = "uncalibrated_heuristic"
        caveats.append("当前使用确定性启发式概率映射，尚未切换至校准器。")

    if beats_baseline_out_of_sample is True:
        ret_quality: ExpectedReturnQualityLevel = "above_baseline"
    elif beats_baseline_out_of_sample is False:
        ret_quality = "parity"
        caveats.append("样本外预期收益尚未稳定优于简单基准。")
    else:
        ret_quality = "unverified"

    if pricing_state == "indeterminate_low_liquidity" or not is_liquid:
        liq_risk: LiquidityRiskLevel = "high_low_liquidity"
        caveats.append("盘前/观察窗口流动性不足，价格发现可靠性低。")
    elif microstructure_warning:
        liq_risk = "elevated"
        caveats.append("微观结构流动性代理指标出现异常放大，需警惕价格冲击失真。")
    else:
        liq_risk = "low"

    if beta_quality_status != "ok":
        caveats.append(f"Beta 估计状态为 {beta_quality_status}，超额收益剥离存在额外不确定性。")

    if regime_uncertainty is not None and regime_uncertainty >= 0.75:
        caveats.append(
            f"市场体制后验熵偏高（{regime_uncertainty:.2f}），可能正处于波动体制切换拐点。"
        )

    return ForecastReliabilityProfile(
        forecast_reliability=reliability,
        expected_return_quality=ret_quality,
        liquidity_risk=liq_risk,
        evidence_quality=evidence_tier,
        regime_uncertainty=regime_uncertainty,
        caveats=caveats,
    )
