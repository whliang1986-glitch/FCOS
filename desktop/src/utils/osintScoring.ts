import { BriefingEntry, IntelCategoryType } from "../data/fcosData";

export type SourceGrade = "A" | "B" | "C";
export type SourceFamily =
  | "official_regulatory"
  | "prediction_market"
  | "institutional_media"
  | "global_osint_pulse"
  | "community_rss";

export interface SourceCredibility {
  grade: SourceGrade;
  family: SourceFamily;
  weight: number;
  labelZh: string;
}

/**
 * 借鉴 OpenCTI / Admiralty Code 来源信誉分级：
 * - A 级 (1.00)：监管/央行官方一级源（SEC EDGAR 8-K/Form 4/10-K、Federal Reserve、FRED）
 * - B 级 (0.85)：机构财经与预测市场赔率（Finnhub、CNBC、Reuters/Bloomberg、Polymarket）
 * - C 级 (0.65)：广域聚合与新闻脉冲（Yahoo Finance、GDELT、Tavily/Exa、RSS）
 */
export function classifySourceCredibility(sourceName?: string, sourceUrl?: string): SourceCredibility {
  const src = String(sourceName || "").toLowerCase();
  const url = String(sourceUrl || "").toLowerCase();

  if (
    src.includes("sec") ||
    src.includes("edgar") ||
    src.includes("federal reserve") ||
    src.includes("fred") ||
    url.includes("sec.gov") ||
    url.includes("federalreserve.gov") ||
    url.includes("fred.stlouisfed.org")
  ) {
    return {
      grade: "A",
      family: "official_regulatory",
      weight: 1.0,
      labelZh: "A级·官方监管",
    };
  }

  if (src.includes("polymarket") || url.includes("polymarket.com")) {
    return {
      grade: "B",
      family: "prediction_market",
      weight: 0.9,
      labelZh: "B级·预测赔率",
    };
  }

  if (
    src.includes("finnhub") ||
    src.includes("cnbc") ||
    src.includes("reuters") ||
    src.includes("bloomberg") ||
    src.includes("wsj") ||
    src.includes("financial times") ||
    src.includes("nasdaq")
  ) {
    return {
      grade: "B",
      family: "institutional_media",
      weight: 0.85,
      labelZh: "B级·机构财经",
    };
  }

  if (src.includes("gdelt") || url.includes("gdeltproject.org")) {
    return {
      grade: "C",
      family: "global_osint_pulse",
      weight: 0.72,
      labelZh: "C级·GDELT脉冲",
    };
  }

  return {
    grade: "C",
    family: "community_rss",
    weight: 0.65,
    labelZh: "C级·广域资讯",
  };
}

/**
 * 情报半衰期配置（小时）：
 * - 盘中/重要经济数据：4 小时（避免过期数据干扰 0DTE 与日内交易）
 * - 美联储动态 / 重要政策：36 小时
 * - 公司财报 / 8-K 关键条款：72 小时
 * - 产业链动态 / Form 4 高管真买：120 小时
 */
export function getHalfLifeHours(category: IntelCategoryType, secSignalTag?: string): number {
  const tag = String(secSignalTag || "").toLowerCase();
  if (tag.includes("form 4") || tag.includes("真买")) return 120;
  if (tag.includes("赔率")) return 24;
  if (tag.includes("gdelt")) return 12;
  switch (category) {
    case "重要经济数据":
      return 6;
    case "美联储动态":
    case "重要政策":
      return 36;
    case "公司财报":
      return 72;
    case "产业链动态":
    default:
      return 96;
  }
}

export interface TimeDecayResult {
  freshnessPct: number;
  decayFactor: number;
  isStale: boolean;
  ageHours: number;
  ageLabelZh: string;
}

export function computeTimeDecay(
  timestampMs: number | undefined,
  halfLifeHours: number,
  nowMs: number = Date.now()
): TimeDecayResult {
  if (!timestampMs || !Number.isFinite(timestampMs)) {
    return { freshnessPct: 60, decayFactor: 0.6, isStale: false, ageHours: 0, ageLabelZh: "近期" };
  }
  const ageHours = Math.max(0, (nowMs - timestampMs) / 3_600_000);
  const hl = Math.max(1, halfLifeHours);
  const decayFactor = Math.pow(0.5, ageHours / hl);
  const freshnessPct = Math.max(5, Math.min(100, Math.round(decayFactor * 100)));
  const isStale = freshnessPct < 25;

  const ageLabelZh =
    ageHours < 1
      ? `${Math.max(1, Math.round(ageHours * 60))}m前`
      : ageHours < 24
        ? `${Math.round(ageHours)}h前`
        : `${Math.round(ageHours / 24)}d前`;

  return { freshnessPct, decayFactor, isStale, ageHours, ageLabelZh };
}

/**
 * 综合优先级排序分 = 级别基础分 × 信誉权重 × (0.35 + 0.65 × 半衰期衰减) × 跨源共振加成
 */
export function computeEffectivePriorityScore(entry: BriefingEntry, nowMs: number = Date.now()): number {
  const tierBase =
    entry.tier === "S1" ? 100 : entry.tier === "S2" ? 72 : entry.tier === "S3" ? 45 : 25;
  const cred = entry.sourceGrade
    ? { weight: entry.sourceGrade === "A" ? 1.0 : entry.sourceGrade === "B" ? 0.85 : 0.65 }
    : classifySourceCredibility(entry.evidenceChain?.sourceName || entry.category, entry.evidenceChain?.sourceUrl);
  const hl = entry.halfLifeHours ?? getHalfLifeHours(entry.intelCategory, entry.secSignalTag);
  const { decayFactor } = computeTimeDecay(entry.timestamp, hl, nowMs);
  const convCount = Math.max(1, entry.convergenceCount ?? 1);
  const convBonus = 1 + Math.min(0.45, (convCount - 1) * 0.18);
  const verifiedBonus = entry.verified ? 1.1 : 1.0;
  return tierBase * cred.weight * (0.35 + 0.65 * decayFactor) * convBonus * verifiedBonus;
}
