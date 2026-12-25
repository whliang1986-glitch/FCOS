import type { AppLanguage } from "./translations";

const REGIME_ZH: Record<string, string> = {
  TREND_UP: "上升趋势",
  RANGE_REVERT: "区间震荡回归",
  TREND_DOWN: "下行趋势",
  STRESS_DISLOCATED: "高压失序",
  NORMAL: "常态平稳",
};

const INBOX_KIND_ZH: Record<string, string> = {
  FACTOR_PROMOTE: "因子晋升",
  STRATEGY_PROMOTE: "策略晋升",
  SHADOW_PROMOTE: "挑战者晋升",
  TRADING_LIST_ADD: "交易池准入",
  RISK_LOOSEN: "风控参数调整",
  ORDER_INTENT: "交易意图确认",
  RISK_ALERT: "风控告警",
};

const VERDICT_ZH: Record<string, string> = {
  CHALLENGER_ELIGIBLE_FOR_APPROVAL: "挑战者胜出待批",
  APPROVED_CHAMPION: "已晋升冠军",
  KEEP_CHAMPION: "维持现有冠军",
};

const THEME_ZH: Record<string, string> = {
  broad: "宽基均衡",
  ai_semis_breakout: "算力半导体突破",
  macro_rates_vol: "宏观利率波动",
  energy_power: "能源与电力",
  geopolitical: "地缘风险",
  earnings: "财报催化",
};

export function formatRegimeLabel(lang: AppLanguage, raw?: string | null): string {
  const key = (raw ?? "").trim().toUpperCase();
  if (!key) return lang === "en" ? "Normal" : "常态";
  if (lang === "en") return key;
  return REGIME_ZH[key] ?? raw ?? "常态";
}

export function formatInboxKind(lang: AppLanguage, kind: string): string {
  if (lang === "en") return kind;
  return INBOX_KIND_ZH[kind.trim().toUpperCase()] ?? kind;
}

export function formatVerdictLabel(lang: AppLanguage, verdict?: string | null): string {
  if (!verdict) return lang === "en" ? "Pending" : "待回测";
  if (lang === "en") return verdict;
  return VERDICT_ZH[verdict.trim().toUpperCase()] ?? verdict;
}

export function formatThemeLabel(lang: AppLanguage, theme: string): string {
  if (lang === "en") return theme;
  return THEME_ZH[theme.trim().toLowerCase()] ?? theme;
}

export function localizeInboxTitle(lang: AppLanguage, raw: string): string {
  if (lang === "en") return raw;
  return raw
    .replace(/Challenger Shadow 胜出/g, "挑战者影子对照胜出")
    .replace(/MARS Shadow 胜出/g, "多因子影子对照胜出")
    .replace(/mars_6alpha_ensemble:1\.0\.0/g, "多因子六引擎集成策略")
    .replace(/mars_multi_alpha:1\.0\.0/g, "多因子融合策略")
    .replace(/mars_trend_only:1\.0\.0/g, "单趋势基准策略")
    .replace(/\bPAPER\b/g, "模拟盘")
    .replace(/\bLIVE\b/g, "实盘")
    .replace(/\bSharpe\b/g, "夏普比率");
}
