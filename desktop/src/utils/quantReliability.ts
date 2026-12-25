import type { BriefingEntry, GraphRelationItem } from "../data/fcosData";

export interface ClientReliabilityProfile {
  forecast_reliability: "calibrated" | "uncalibrated_heuristic" | "low_sample";
  expected_return_quality: "above_baseline" | "parity" | "unverified";
  liquidity_risk: "low" | "elevated" | "high_low_liquidity";
  evidence_quality: "A" | "B" | "C" | "D" | "macro_only";
  regime_uncertainty: number | null;
  caveats: string[];
}

/**
 * 与后端 forecast/reliability.py 严格同构的纯确定性五维非聚合可信度评估器（不输出实盘仓位）。
 */
export function evaluateBriefingReliability(
  item: BriefingEntry,
  relations: GraphRelationItem[] = []
): ClientReliabilityProfile {
  const caveats: string[] = [];

  const symSet = new Set(item.tickers.map((t) => t.toUpperCase()));
  const matchedActive = relations.filter(
    (r) =>
      r.status === "active" &&
      (symSet.has(r.source_ticker.toUpperCase()) || symSet.has(r.target_ticker.toUpperCase()))
  );

  let evidenceQuality: ClientReliabilityProfile["evidence_quality"] = "macro_only";
  if (matchedActive.some((r) => r.evidence_tier === "A")) {
    evidenceQuality = "A";
  } else if (matchedActive.some((r) => r.evidence_tier === "B")) {
    evidenceQuality = "B";
  } else if (matchedActive.some((r) => r.evidence_tier === "C")) {
    evidenceQuality = "C";
  } else if (item.verified && item.verificationMode === "official") {
    evidenceQuality = "A";
  } else if (item.verified) {
    evidenceQuality = "B";
  } else {
    evidenceQuality = "C";
    caveats.push("情报尚未完成正式核验，当前仅作观察级假设路径。");
  }

  let liquidityRisk: ClientReliabilityProfile["liquidity_risk"] = "low";
  if (item.pricing_state === "indeterminate_low_liquidity" || item.adv20_ratio < 0.005) {
    liquidityRisk = "high_low_liquidity";
    caveats.push("盘前成交额低于 0.50% ADV20 硬门槛，价格发现可靠性不足。");
  } else if (
    item.microstructure_warning ||
    (item.amihud_self_quantile !== undefined && item.amihud_self_quantile >= 0.95)
  ) {
    liquidityRisk = "elevated";
    caveats.push("低频流动性代理指标处于标的自身历史高位分位，警惕盘口薄弱导致的价格冲击失真。");
  }

  if (item.beta_quality_status && item.beta_quality_status !== "ok") {
    caveats.push(`Beta 估计状态为 ${item.beta_quality_status}，超额收益剥离存在额外不确定性。`);
  }

  const regimeUncertainty =
    typeof item.regime_uncertainty === "number" ? item.regime_uncertainty : null;
  if (regimeUncertainty !== null && regimeUncertainty >= 0.75) {
    caveats.push(`市场体制后验熵偏高（${regimeUncertainty.toFixed(2)}），可能正处波动切换拐点。`);
  }

  caveats.push("当前概率校准器处于低样本 Shadow 观察态（ESS 未达解锁门槛），输出仅作研究参考。");

  return {
    forecast_reliability: "low_sample",
    expected_return_quality: "unverified",
    liquidity_risk: liquidityRisk,
    evidence_quality: evidenceQuality,
    regime_uncertainty: regimeUncertainty,
    caveats,
  };
}
