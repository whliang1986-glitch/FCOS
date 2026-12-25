import type { CustomAgent } from "../data/agentsData";
import type { BriefingEntry, GraphRelationItem, UniverseAsset } from "../data/fcosData";
import { loadLastPipelineRun, runAgentCatalystPipeline } from "./agentPipelineRunner";
import type { DailyMarketNote, IntradayCorrectionItem } from "../views/MarketIntelView";
import {
  buildAgentPromptWithMemory,
  distillAgentPlaybook,
  loadLearnedExperiences,
  STORAGE_EXP_KEY,
  StoredExperienceItem,
} from "./agentLearning";
import { dispatchByTaskType } from "./multiModelOrchestrator";
import {
  fetchQtsAutonomousLoopState,
  fetchQtsDailyReport,
  fetchQtsLearningFeedback,
  fetchQtsV3Snapshot,
  fetchUnifiedMarketQuotes,
  mapSymbolsToSectorEtfs,
  publishDailyForecastToBridge,
  QtsAutonomousLoopState,
  triggerQtsAutonomousFullCycle,
  triggerQtsDataLakeAutoIngest,
  triggerQtsRollingRefit,
  triggerQtsV3Validation,
  triggerRustIntelCycle,
} from "./qtsBridge";
import { appendSharedAiTurn } from "./sharedAiSession";

export type UiMode = "simple" | "expert";

export const UI_MODE_STORAGE_KEY = "fcos_ui_mode_v1";
export const AUTOPILOT_AI_STORAGE_KEY = "fcos_autopilot_ai_enabled_v1";
export const DAILY_SOP_STORAGE_KEY = "fcos_daily_sop_state_v1";
export const JOURNAL_STORAGE_KEY = "fcos_daily_market_journal_v1";
export const SOURCE_CALIBRATION_STORAGE_KEY = "fcos_source_calibration_v1";

export interface TickerCalibrationStat {
  settled: number;
  hits: number;
  brierSum: number;
  weightMultiplier: number; // 0.75 ~ 1.25 自校准权重
}

export interface SourceCalibrationState {
  updatedAtUtc: string;
  totalSettled: number;
  hits: number;
  avgBrier: number;
  tickerStats: Record<string, TickerCalibrationStat>;
}

export function loadSourceCalibration(): SourceCalibrationState {
  try {
    const raw = localStorage.getItem(SOURCE_CALIBRATION_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as SourceCalibrationState;
      if (parsed && typeof parsed.totalSettled === "number" && parsed.tickerStats) {
        return parsed;
      }
    }
  } catch {
    // ignore
  }
  return {
    updatedAtUtc: "",
    totalSettled: 0,
    hits: 0,
    avgBrier: 0.25,
    tickerStats: {},
  };
}

export function getCalibrationWeightForTickers(tickers: string[]): number {
  const cal = loadSourceCalibration();
  const vals = tickers
    .map((t) => cal.tickerStats[t.trim().toUpperCase()]?.weightMultiplier)
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  if (vals.length === 0) return 1.0;
  const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
  return Number(Math.max(0.75, Math.min(1.25, avg)).toFixed(3));
}

function updateSourceCalibrationAfterSettlement(
  tickers: string[],
  hitStatus: "hit" | "partial" | "miss",
  realizedPctBySym: Record<string, number>
): SourceCalibrationState {
  const cur = loadSourceCalibration();
  const y = hitStatus === "hit" ? 1.0 : hitStatus === "partial" ? 0.5 : 0.0;
  const predP = 0.7;
  const brier = (predP - y) ** 2;
  const nextStats: Record<string, TickerCalibrationStat> = { ...cur.tickerStats };
  const cleanTickers = Array.from(
    new Set(
      tickers
        .map((t) => t.trim().toUpperCase())
        .filter((t) => t.length >= 1 && t.length <= 8)
    )
  ).slice(0, 8);

  for (const sym of cleanTickers) {
    const prev = nextStats[sym] ?? { settled: 0, hits: 0, brierSum: 0, weightMultiplier: 1.0 };
    const pct = realizedPctBySym[sym];
    const symHit =
      typeof pct === "number" && Number.isFinite(pct)
        ? (hitStatus === "hit" ? 1 : hitStatus === "partial" && pct >= 0 ? 1 : 0)
        : hitStatus === "hit"
        ? 1
        : 0;
    const settled = prev.settled + 1;
    const hits = prev.hits + symHit;
    const brierSum = prev.brierSum + brier;
    const hitRate = hits / settled;
    // 基于贝叶斯平滑后的历史命中率自动升降权（0.75 ~ 1.25）
    const smoothRate = (hits + 2) / (settled + 4);
    const weightMultiplier = Number(
      Math.max(0.75, Math.min(1.25, 0.75 + (smoothRate - 0.25) * 0.8 + (hitRate - 0.5) * 0.15)).toFixed(3)
    );
    nextStats[sym] = { settled, hits, brierSum: Number(brierSum.toFixed(4)), weightMultiplier };
  }

  const totalSettled = cur.totalSettled + 1;
  const totalHits = cur.hits + (hitStatus === "hit" ? 1 : 0);
  const avgBrier = Number(
    ((cur.avgBrier * cur.totalSettled + brier) / totalSettled).toFixed(4)
  );
  const next: SourceCalibrationState = {
    updatedAtUtc: new Date().toISOString(),
    totalSettled,
    hits: totalHits,
    avgBrier,
    tickerStats: nextStats,
  };
  try {
    localStorage.setItem(SOURCE_CALIBRATION_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore
  }
  return next;
}

export interface DailySopState {
  dateEt: string;
  preMarketScanAt?: string;
  preMarketForecastAt?: string;
  postMarketReviewAt?: string;
  weekendReviewAt?: string;
  weekAheadPrepAt?: string;
  holidayBriefAt?: string;
  lastSummary?: string;
}

export type MarketDayKind =
  | "trading_day"
  | "early_close"
  | "saturday_review"
  | "sunday_prep"
  | "holiday";

export interface MarketSessionInfo {
  dateEt: string;
  weekday: string;
  hour: number;
  minute: number;
  kind: MarketDayKind;
  isMarketClosed: boolean;
  isEarlyClose: boolean;
  closeEt: string;
  postMarketStartMins: number;
  holidayNameZh?: string;
  holidayNameEn?: string;
  nextTradingDayEt: string;
  bannerZh: string;
  bannerEn: string;
}

export function getTodayEtDate(now = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const y = parts.find((p) => p.type === "year")?.value ?? String(now.getFullYear());
  const m = parts.find((p) => p.type === "month")?.value ?? "01";
  const d = parts.find((p) => p.type === "day")?.value ?? "01";
  return `${y}-${m}-${d}`;
}

interface HolidayMeta {
  zh: string;
  en: string;
}

// 2025-2028 NYSE / NASDAQ 全部法定休市日（含落于周末时的顺延/提前补休日），2029+ 自动启用算法推算不失效
const NYSE_FULL_HOLIDAYS: Record<string, HolidayMeta> = {
  // 2025
  "2025-01-01": { zh: "元旦休市", en: "New Year's Day" },
  "2025-01-09": { zh: "卡特前总统国葬休市", en: "National Day of Mourning" },
  "2025-01-20": { zh: "马丁·路德·金纪念日休市", en: "Martin Luther King Jr. Day" },
  "2025-02-17": { zh: "美国总统日休市", en: "Presidents' Day" },
  "2025-04-18": { zh: "耶稣受难日休市", en: "Good Friday" },
  "2025-05-26": { zh: "阵亡将士纪念日休市", en: "Memorial Day" },
  "2025-06-19": { zh: "六月节休市", en: "Juneteenth" },
  "2025-07-04": { zh: "美国独立日休市", en: "Independence Day" },
  "2025-09-01": { zh: "美国劳动节休市", en: "Labor Day" },
  "2025-11-27": { zh: "感恩节休市", en: "Thanksgiving Day" },
  "2025-12-25": { zh: "圣诞节休市", en: "Christmas Day" },
  // 2026
  "2026-01-01": { zh: "元旦休市", en: "New Year's Day" },
  "2026-01-19": { zh: "马丁·路德·金纪念日休市", en: "Martin Luther King Jr. Day" },
  "2026-02-16": { zh: "美国总统日休市", en: "Presidents' Day" },
  "2026-04-03": { zh: "耶稣受难日休市", en: "Good Friday" },
  "2026-05-25": { zh: "阵亡将士纪念日休市", en: "Memorial Day" },
  "2026-06-19": { zh: "六月节休市", en: "Juneteenth" },
  "2026-07-03": { zh: "美国独立日补休", en: "Independence Day (Observed)" },
  "2026-09-07": { zh: "美国劳动节休市", en: "Labor Day" },
  "2026-11-26": { zh: "感恩节休市", en: "Thanksgiving Day" },
  "2026-12-25": { zh: "圣诞节休市", en: "Christmas Day" },
  // 2027
  "2027-01-01": { zh: "元旦休市", en: "New Year's Day" },
  "2027-01-18": { zh: "马丁·路德·金纪念日休市", en: "Martin Luther King Jr. Day" },
  "2027-02-15": { zh: "美国总统日休市", en: "Presidents' Day" },
  "2027-03-26": { zh: "耶稣受难日休市", en: "Good Friday" },
  "2027-05-31": { zh: "阵亡将士纪念日休市", en: "Memorial Day" },
  "2027-06-18": { zh: "六月节补休", en: "Juneteenth (Observed)" },
  "2027-07-05": { zh: "美国独立日补休", en: "Independence Day (Observed)" },
  "2027-09-06": { zh: "美国劳动节休市", en: "Labor Day" },
  "2027-11-25": { zh: "感恩节休市", en: "Thanksgiving Day" },
  "2027-12-24": { zh: "圣诞节补休", en: "Christmas Day (Observed)" },
  // 2028
  "2028-01-01": { zh: "元旦休市", en: "New Year's Day" },
  "2028-01-17": { zh: "马丁·路德·金纪念日休市", en: "Martin Luther King Jr. Day" },
  "2028-02-21": { zh: "美国总统日休市", en: "Presidents' Day" },
  "2028-04-14": { zh: "耶稣受难日休市", en: "Good Friday" },
  "2028-05-29": { zh: "阵亡将士纪念日休市", en: "Memorial Day" },
  "2028-06-19": { zh: "六月节休市", en: "Juneteenth" },
  "2028-07-04": { zh: "美国独立日休市", en: "Independence Day" },
  "2028-09-04": { zh: "美国劳动节休市", en: "Labor Day" },
  "2028-11-23": { zh: "感恩节休市", en: "Thanksgiving Day" },
  "2028-12-25": { zh: "圣诞节休市", en: "Christmas Day" },
};

// 美股提前收盘半日交易（美东 13:00 收盘，盘后复盘自动提前至 13:15 ET）
const NYSE_EARLY_CLOSE_DAYS: Record<string, HolidayMeta> = {
  "2025-07-03": { zh: "独立日前夕（美东 13:00 提前收盘）", en: "Pre-Independence Day (13:00 ET Close)" },
  "2025-11-28": { zh: "感恩节次日黑五（美东 13:00 提前收盘）", en: "Black Friday (13:00 ET Close)" },
  "2025-12-24": { zh: "平安夜（美东 13:00 提前收盘）", en: "Christmas Eve (13:00 ET Close)" },
  "2026-11-27": { zh: "感恩节次日黑五（美东 13:00 提前收盘）", en: "Black Friday (13:00 ET Close)" },
  "2026-12-24": { zh: "平安夜（美东 13:00 提前收盘）", en: "Christmas Eve (13:00 ET Close)" },
  "2027-11-26": { zh: "感恩节次日黑五（美东 13:00 提前收盘）", en: "Black Friday (13:00 ET Close)" },
  "2028-07-03": { zh: "独立日前夕（美东 13:00 提前收盘）", en: "Pre-Independence Day (13:00 ET Close)" },
  "2028-11-24": { zh: "感恩节次日黑五（美东 13:00 提前收盘）", en: "Black Friday (13:00 ET Close)" },
};

function formatYmdUtc(d: Date): string {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function observedFixedHoliday(year: number, monthIdx0: number, day: number): string {
  const dt = new Date(Date.UTC(year, monthIdx0, day));
  const wd = dt.getUTCDay();
  if (wd === 6) dt.setUTCDate(dt.getUTCDate() - 1);
  else if (wd === 0) dt.setUTCDate(dt.getUTCDate() + 1);
  return formatYmdUtc(dt);
}

function nthWeekdayOfMonth(year: number, monthIdx0: number, weekday: number, nth: number): string {
  const first = new Date(Date.UTC(year, monthIdx0, 1));
  const delta = (weekday - first.getUTCDay() + 7) % 7;
  const day = 1 + delta + (nth - 1) * 7;
  return formatYmdUtc(new Date(Date.UTC(year, monthIdx0, day)));
}

function lastWeekdayOfMonth(year: number, monthIdx0: number, weekday: number): string {
  const last = new Date(Date.UTC(year, monthIdx0 + 1, 0));
  const delta = (last.getUTCDay() - weekday + 7) % 7;
  last.setUTCDate(last.getUTCDate() - delta);
  return formatYmdUtc(last);
}

function computeGoodFridayYmd(year: number): string {
  // Anonymous Gregorian Easter algorithm minus 2 days
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  const easter = new Date(Date.UTC(year, month - 1, day));
  easter.setUTCDate(easter.getUTCDate() - 2);
  return formatYmdUtc(easter);
}

function lookupNyseFullHoliday(dateEt: string): HolidayMeta | null {
  if (NYSE_FULL_HOLIDAYS[dateEt]) return NYSE_FULL_HOLIDAYS[dateEt];
  const y = Number.parseInt(dateEt.slice(0, 4), 10);
  if (!Number.isFinite(y) || y < 2029) return null;
  if (dateEt === observedFixedHoliday(y, 0, 1)) return { zh: "元旦休市", en: "New Year's Day" };
  if (dateEt === nthWeekdayOfMonth(y, 0, 1, 3)) return { zh: "马丁·路德·金纪念日休市", en: "Martin Luther King Jr. Day" };
  if (dateEt === nthWeekdayOfMonth(y, 1, 1, 3)) return { zh: "美国总统日休市", en: "Presidents' Day" };
  if (dateEt === computeGoodFridayYmd(y)) return { zh: "耶稣受难日休市", en: "Good Friday" };
  if (dateEt === lastWeekdayOfMonth(y, 4, 1)) return { zh: "阵亡将士纪念日休市", en: "Memorial Day" };
  if (dateEt === observedFixedHoliday(y, 5, 19)) return { zh: "六月节休市", en: "Juneteenth" };
  if (dateEt === observedFixedHoliday(y, 6, 4)) return { zh: "美国独立日休市", en: "Independence Day" };
  if (dateEt === nthWeekdayOfMonth(y, 8, 1, 1)) return { zh: "美国劳动节休市", en: "Labor Day" };
  if (dateEt === nthWeekdayOfMonth(y, 10, 4, 4)) return { zh: "感恩节休市", en: "Thanksgiving Day" };
  if (dateEt === observedFixedHoliday(y, 11, 25)) return { zh: "圣诞节休市", en: "Christmas Day" };
  return null;
}

function lookupNyseEarlyClose(dateEt: string): HolidayMeta | null {
  if (NYSE_EARLY_CLOSE_DAYS[dateEt]) return NYSE_EARLY_CLOSE_DAYS[dateEt];
  const y = Number.parseInt(dateEt.slice(0, 4), 10);
  if (!Number.isFinite(y) || y < 2029) return null;
  const tg = nthWeekdayOfMonth(y, 10, 4, 4);
  const bf = new Date(`${tg}T12:00:00Z`);
  bf.setUTCDate(bf.getUTCDate() + 1);
  if (dateEt === formatYmdUtc(bf)) return { zh: "感恩节次日黑五（美东 13:00 提前收盘）", en: "Black Friday (13:00 ET Close)" };
  const dt = new Date(`${dateEt}T12:00:00Z`);
  const wd = dt.getUTCDay();
  if (dateEt.endsWith("-12-24") && wd >= 1 && wd <= 4) {
    return { zh: "平安夜（美东 13:00 提前收盘）", en: "Christmas Eve (13:00 ET Close)" };
  }
  if (dateEt.endsWith("-07-03") && wd >= 1 && wd <= 4) {
    return { zh: "独立日前夕（美东 13:00 提前收盘）", en: "Pre-Independence Day (13:00 ET Close)" };
  }
  return null;
}

export function getNextNyseTradingDay(fromDateEt: string): string {
  const dt = new Date(`${fromDateEt}T12:00:00Z`);
  if (!Number.isFinite(dt.getTime())) return fromDateEt;
  for (let i = 1; i <= 14; i += 1) {
    dt.setUTCDate(dt.getUTCDate() + 1);
    const wd = dt.getUTCDay();
    const ymd = formatYmdUtc(dt);
    if (wd !== 0 && wd !== 6 && !lookupNyseFullHoliday(ymd)) {
      return ymd;
    }
  }
  return fromDateEt;
}

export function getMarketSessionInfoForDate(dateEt: string, hour = 12, minute = 0): MarketSessionInfo {
  const dt = new Date(`${dateEt}T12:00:00Z`);
  const wdIdx = Number.isFinite(dt.getTime()) ? dt.getUTCDay() : 1;
  const wdNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
  const weekday = wdNames[wdIdx] ?? "Mon";
  const nextTradingDayEt = getNextNyseTradingDay(dateEt);
  const fullHoliday = lookupNyseFullHoliday(dateEt);
  const earlyClose = lookupNyseEarlyClose(dateEt);

  if (wdIdx === 6) {
    return {
      dateEt,
      weekday,
      hour,
      minute,
      kind: "saturday_review",
      isMarketClosed: true,
      isEarlyClose: false,
      closeEt: "CLOSED",
      postMarketStartMins: 10 * 60,
      holidayNameZh: "周六休市",
      holidayNameEn: "Saturday Closed",
      nextTradingDayEt,
      bannerZh: `休市模式 · 周六周度复盘与策略体检（下个交易日：${nextTradingDayEt} · 绝不向 QTS 推送交易信号）`,
      bannerEn: `Market Closed · Saturday Weekly Review & Strategy QA (Next Open: ${nextTradingDayEt} · No Signals Pushed)`,
    };
  }
  if (wdIdx === 0) {
    return {
      dateEt,
      weekday,
      hour,
      minute,
      kind: "sunday_prep",
      isMarketClosed: true,
      isEarlyClose: false,
      closeEt: "CLOSED",
      postMarketStartMins: 14 * 60,
      holidayNameZh: "周日休市",
      holidayNameEn: "Sunday Closed",
      nextTradingDayEt,
      bannerZh: `休市模式 · 周日下周宏观与交易预演（下个交易日：${nextTradingDayEt} · 绝不向 QTS 推送交易信号）`,
      bannerEn: `Market Closed · Sunday Week-Ahead Outlook & Blackout Prep (Next Open: ${nextTradingDayEt})`,
    };
  }
  if (fullHoliday) {
    return {
      dateEt,
      weekday,
      hour,
      minute,
      kind: "holiday",
      isMarketClosed: true,
      isEarlyClose: false,
      closeEt: "CLOSED",
      postMarketStartMins: 14 * 60,
      holidayNameZh: fullHoliday.zh,
      holidayNameEn: fullHoliday.en,
      nextTradingDayEt,
      bannerZh: `节假日休市 · ${fullHoliday.zh}（下个交易日：${nextTradingDayEt} · 自动暂停盘前/盘后，仅支持节中复盘与复市预演）`,
      bannerEn: `NYSE Holiday · ${fullHoliday.en} (Next Open: ${nextTradingDayEt} · Daily Pre/Post Paused)`,
    };
  }
  if (earlyClose) {
    return {
      dateEt,
      weekday,
      hour,
      minute,
      kind: "early_close",
      isMarketClosed: false,
      isEarlyClose: true,
      closeEt: "13:00",
      postMarketStartMins: 13 * 60 + 15,
      holidayNameZh: earlyClose.zh,
      holidayNameEn: earlyClose.en,
      nextTradingDayEt,
      bannerZh: `半日交易 · ${earlyClose.zh}（盘后复盘自动提前至 13:15 ET）`,
      bannerEn: `Early Close · ${earlyClose.en} (Post-Market Review at 13:15 ET)`,
    };
  }
  return {
    dateEt,
    weekday,
    hour,
    minute,
    kind: "trading_day",
    isMarketClosed: false,
    isEarlyClose: false,
    closeEt: "16:00",
    postMarketStartMins: 16 * 60 + 20,
    nextTradingDayEt,
    bannerZh: `常规美股交易日（美东 09:30–16:00 · 盘前预判 + 盘后复盘闭环）`,
    bannerEn: `Regular NYSE Trading Day (09:30–16:00 ET)`,
  };
}

export function getMarketSessionInfo(now = new Date()): MarketSessionInfo {
  const dateEt = getTodayEtDate(now);
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(now);
  const rawHour = Number.parseInt(fmt.find((p) => p.type === "hour")?.value ?? "0", 10) || 0;
  const minute = Number.parseInt(fmt.find((p) => p.type === "minute")?.value ?? "0", 10) || 0;
  return getMarketSessionInfoForDate(dateEt, rawHour === 24 ? 0 : rawHour, minute);
}

export function getEtClockParts(now = new Date()): {
  dateEt: string;
  hour: number;
  minute: number;
  isWeekend: boolean;
} {
  const info = getMarketSessionInfo(now);
  return {
    dateEt: info.dateEt,
    hour: info.hour,
    minute: info.minute,
    isWeekend: info.isMarketClosed,
  };
}

export function loadUiMode(): UiMode {
  try {
    const raw = localStorage.getItem(UI_MODE_STORAGE_KEY);
    if (raw === "expert" || raw === "simple") return raw;
  } catch {
    // ignore
  }
  return "simple";
}

export function saveUiMode(mode: UiMode): void {
  try {
    localStorage.setItem(UI_MODE_STORAGE_KEY, mode);
  } catch {
    // ignore
  }
}

export function loadAutopilotAiEnabled(): boolean {
  try {
    const raw = localStorage.getItem(AUTOPILOT_AI_STORAGE_KEY);
    // 默认开启全自动盘前/盘后 AI 巡检（仅当用户显式设为 "0" 时关闭）
    return raw !== "0";
  } catch {
    return true;
  }
}

export function saveAutopilotAiEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(AUTOPILOT_AI_STORAGE_KEY, enabled ? "1" : "0");
  } catch {
    // ignore
  }
}

export function loadDailySopState(): DailySopState {
  const todayEt = getTodayEtDate();
  try {
    const raw = localStorage.getItem(DAILY_SOP_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as DailySopState;
      if (parsed && parsed.dateEt === todayEt) {
        return parsed;
      }
    }
  } catch {
    // ignore
  }
  return { dateEt: todayEt };
}

export function saveDailySopState(patch: Partial<DailySopState>): DailySopState {
  const cur = loadDailySopState();
  const next: DailySopState = { ...cur, ...patch, dateEt: getTodayEtDate() };
  try {
    localStorage.setItem(DAILY_SOP_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore
  }
  return next;
}

/**
 * 全自动归并同日重复日记碎片（如历史遗留 catalyst-* / wf-note-* / copilot-note-*）：
 * 每个交易日严格只保留 1 份主档（优先保留 auto-sop-{date} 或含盘前/盘后复盘记录者），
 * 同日其余盘中智能体分析无损折叠进主档的 `intradayUpdates` 时间线。
 */
export function consolidateDailyJournalNotes(raw: DailyMarketNote[]): DailyMarketNote[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const nonDaily: DailyMarketNote[] = [];
  const byDate = new Map<string, DailyMarketNote[]>();

  for (const n of raw) {
    if (!n || typeof n !== "object" || !n.date) continue;
    if (n.noteKind && n.noteKind !== "daily") {
      nonDaily.push(n);
      continue;
    }
    const bucket = byDate.get(n.date) ?? [];
    bucket.push(n);
    byDate.set(n.date, bucket);
  }

  const mergedDaily: DailyMarketNote[] = [];
  for (const [date, list] of byDate.entries()) {
    if (list.length === 1) {
      mergedDaily.push(list[0]);
      continue;
    }
    // 优先级：1) auto-sop-{date} 主档  2) 已有盘后复盘结果  3) 非 catalyst-/wf-note-/copilot-note- 碎片  4) 最早创建的盘前预判
    const score = (x: DailyMarketNote): number => {
      let s = 0;
      if (x.id === `auto-sop-${date}`) s += 100;
      if (x.reviewSummary || x.hitStatus) s += 50;
      if (!/^(catalyst-|wf-note-|copilot-note-)/.test(x.id)) s += 30;
      if (x.author?.includes("盘前值守管家")) s += 20;
      return s;
    };
    const sorted = [...list].sort((a, b) => score(b) - score(a));
    // 保留主档原始 id，避免把已关联复盘经验的 note-* 改名后造成 noteId 悬空断链
    const masterId = sorted[0].id || `auto-sop-${date}`;
    const mergedOldIds = new Set<string>();
    const master: DailyMarketNote = {
      ...sorted[0],
      id: masterId,
      noteKind: "daily",
      intradayUpdates: Array.isArray(sorted[0].intradayUpdates) ? [...sorted[0].intradayUpdates] : [],
    };
    const seenIds = new Set((master.intradayUpdates ?? []).map((u) => u.id));
    const prependedUpdates: IntradayCorrectionItem[] = [];
    for (const extra of sorted.slice(1)) {
      if (extra.id && extra.id !== masterId) {
        mergedOldIds.add(extra.id);
      }
      if (Array.isArray(extra.intradayUpdates)) {
        for (const u of extra.intradayUpdates) {
          if (u?.id && !seenIds.has(u.id)) {
            seenIds.add(u.id);
            prependedUpdates.push(u);
          }
        }
      }
      // 保留有效内容（含仅填写了 analysis 的记录）作为盘中动态修正项，不丢失任何人工/智能体分析
      const pred = String(extra.prediction || "").trim();
      const ana = String(extra.analysis || "").trim();
      const summaryText = pred || ana;
      if (summaryText && !seenIds.has(extra.id)) {
        seenIds.add(extra.id);
        prependedUpdates.push({
          id: extra.id,
          timeEt: extra.reviewTime || `${date} 盘中`,
          source: extra.author || "智能体盘中修正",
          tickers: extra.tickers || master.tickers,
          summary: summaryText.slice(0, 220),
          detail: ana ? ana.slice(0, 600) : undefined,
          pushedToQts: extra.id.startsWith("catalyst-"),
        });
      }
      if (!master.reviewSummary && extra.reviewSummary) {
        master.reviewSummary = extra.reviewSummary;
        master.actualOutcome = extra.actualOutcome;
        master.hitStatus = extra.hitStatus;
        master.lessonNote = extra.lessonNote;
        master.reviewTime = extra.reviewTime;
      }
    }
    // 最新合并项优先排在前列，保留最近 12 条而不挤掉新修正
    master.intradayUpdates = [...prependedUpdates, ...(master.intradayUpdates ?? [])].slice(0, 12);
    // 同步迁移被合并旧记录的经验库 noteId，保证删除/编辑主档时经验关联完整
    if (mergedOldIds.size > 0) {
      try {
        const rawExp = localStorage.getItem(STORAGE_EXP_KEY);
        if (rawExp) {
          const parsedExp = JSON.parse(rawExp) as StoredExperienceItem[];
          if (Array.isArray(parsedExp)) {
            let changed = false;
            const remapped = parsedExp.map((e) => {
              if (e?.noteId && mergedOldIds.has(e.noteId)) {
                changed = true;
                return { ...e, noteId: masterId };
              }
              return e;
            });
            if (changed) {
              localStorage.setItem(STORAGE_EXP_KEY, JSON.stringify(remapped));
            }
          }
        }
      } catch {
        // ignore storage quota errors during noteId migration
      }
    }
    mergedDaily.push(master);
  }

  const all = [...mergedDaily, ...nonDaily].sort((a, b) => String(b.date).localeCompare(String(a.date)));
  return all.slice(0, 120);
}

/** 读取并自动归并每日日记（保证调用方永远看到“一日一主档”的干净状态）。 */
export function loadAndAutoConsolidateJournal(): DailyMarketNote[] {
  const raw = readJournalNotes();
  const clean = consolidateDailyJournalNotes(raw);
  if (clean.length !== raw.length) {
    writeJournalNotes(clean);
  }
  return clean;
}

/**
 * 将盘中突发事件/多智能体传导结论挂载为当日唯一主档下的「盘中动态修正」，
 * 绝不再新建第二张「每日盘前预判」卡片。
 */
export function appendIntradayCorrectionToTodayNote(item: {
  id?: string;
  source: string;
  tickers: string;
  summary: string;
  detail?: string;
  pushedToQts?: boolean;
}): DailyMarketNote {
  const dateEt = getTodayEtDate();
  const stamp = nowEtStamp();
  const notes = loadAndAutoConsolidateJournal();
  const masterId = `auto-sop-${dateEt}`;
  const idx = notes.findIndex(
    (n) => (n.id === masterId || n.date === dateEt) && (!n.noteKind || n.noteKind === "daily")
  );
  const updateEntry: IntradayCorrectionItem = {
    id: item.id || `intraday-${Date.now()}`,
    timeEt: stamp,
    source: item.source,
    tickers: item.tickers,
    summary: item.summary.slice(0, 240),
    detail: item.detail?.slice(0, 800),
    pushedToQts: item.pushedToQts ?? true,
  };

  let nextMaster: DailyMarketNote;
  if (idx >= 0) {
    const existing = notes[idx];
    const prevUpdates = Array.isArray(existing.intradayUpdates) ? existing.intradayUpdates : [];
    const mergedTickers = Array.from(
      new Set(
        `${existing.tickers || ""}, ${item.tickers || ""}`
          .split(/[,，\s]+/)
          .map((t) => t.trim().toUpperCase())
          .filter(Boolean)
      )
    )
      .slice(0, 8)
      .join(", ");
    nextMaster = {
      ...existing,
      tickers: mergedTickers || existing.tickers,
      intradayUpdates: [updateEntry, ...prevUpdates.filter((u) => u.id !== updateEntry.id)].slice(0, 12),
    };
    const nextNotes = notes.map((n, i) => (i === idx ? nextMaster : n));
    writeJournalNotes(nextNotes);
  } else {
    nextMaster = {
      id: masterId,
      date: dateEt,
      noteKind: "daily",
      author: "盘中值守修正（待补建盘前基准）",
      authorType: "agent",
      tickers: item.tickers || "SPY, QQQ",
      prediction: item.summary.slice(0, 180),
      analysis: item.detail?.slice(0, 800) || item.summary,
      intradayUpdates: [updateEntry],
    };
    writeJournalNotes([nextMaster, ...notes]);
  }
  return nextMaster;
}

function readJournalNotes(): DailyMarketNote[] {
  try {
    const raw = localStorage.getItem(JOURNAL_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed as DailyMarketNote[];
    }
  } catch {
    // ignore
  }
  return [];
}

function writeJournalNotes(notes: DailyMarketNote[]): void {
  try {
    localStorage.setItem(JOURNAL_STORAGE_KEY, JSON.stringify(notes.slice(0, 120)));
    window.dispatchEvent(new Event("fcos-module-sync"));
  } catch {
    // ignore
  }
}

function nowEtStamp(): string {
  const { dateEt, hour, minute } = getEtClockParts();
  return `${dateEt} ${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")} ET`;
}

export async function runPreMarketSopPipeline(opts: {
  briefings: BriefingEntry[];
  assets: UniverseAsset[];
  relations: GraphRelationItem[];
  onRunIntelScan?: () => Promise<void>;
  onSyncBridge?: () => Promise<void>;
  useLlm?: boolean;
}): Promise<{ ok: boolean; summary: string; sopState: DailySopState }> {
  const dateEt = getTodayEtDate();
  if (opts.onRunIntelScan) {
    try {
      await opts.onRunIntelScan();
    } catch {
      // continue even if external scan partially fails
    }
  }

  // Re-read freshest briefings from localStorage if scan updated them
  let latestBriefings = opts.briefings;
  try {
    const raw = localStorage.getItem("fcos_briefings_v2");
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        latestBriefings = parsed as BriefingEntry[];
      }
    }
  } catch {
    // keep passed briefings
  }

  const topBriefs = [...latestBriefings]
    .sort((a, b) => {
      const w = (t: string) => (t === "S1" ? 3 : t === "S2" ? 2 : 1);
      return w(b.tier) - w(a.tier);
    })
    .slice(0, 5);

  const tickersSet = new Set<string>();
  for (const b of topBriefs) {
    for (const tk of b.tickers.slice(0, 2)) tickersSet.add(tk.toUpperCase());
  }
  if (tickersSet.size === 0) {
    opts.assets.slice(0, 4).forEach((a) => tickersSet.add(a.ticker.toUpperCase()));
  }
  const focusTickers = Array.from(tickersSet).slice(0, 6);
  const mappedEtfs = mapSymbolsToSectorEtfs(focusTickers).slice(0, 4);
  const s1Count = latestBriefings.filter((b) => b.tier === "S1").length;
  const focusSet = new Set(focusTickers);
  const activeRelSummary = opts.relations
    .filter(
      (r) =>
        r.status === "active" &&
        (focusSet.has(r.source_ticker.toUpperCase()) || focusSet.has(r.target_ticker.toUpperCase()))
    )
    .slice(0, 4)
    .map((r) => `${r.source_ticker}→${r.target_ticker}(${r.relation_type}/${r.evidence_tier}级)`)
    .join("；");

  let prediction = `盘前重点关注 ${focusTickers.join(", ") || "SPY, QQQ"}（映射 ETF：${mappedEtfs.join(", ")}）；今日 S1 级高优催化 ${s1Count} 条，优先跟踪未定价主线并严控二线跟风回撤。`;
  let analysis = [
    ...topBriefs.map(
      (b, idx) =>
        `${idx + 1}. [${b.tier}|${b.intelCategory}] ${b.title}（${b.tickers.join(",")} · ${b.extractedElements.impact}）`
    ),
    ...(activeRelSummary ? [`SCIIE 活跃传导链：${activeRelSummary}`] : []),
  ].join("\n");
  let authorLabel = "盘前值守管家 (规则汇总)";

  const calWeight = getCalibrationWeightForTickers(focusTickers);
  if (opts.useLlm !== false) {
    try {
      const rawPrompt = [
        `请基于以下最新情报与 SCIIE 关系，为美东交易日 ${dateEt} 生成极简、可执行的盘前预判：`,
        `核心标的：${focusTickers.join(", ")} · 映射 ETF：${mappedEtfs.join(", ")} · 历史自校准置信权重：${calWeight.toFixed(2)}x`,
        ...(activeRelSummary ? [`SCIIE 活跃供应链传导：${activeRelSummary}`] : []),
        `高优情报摘要：\n${analysis || "暂无新增高优情报"}`,
        `请严格输出两段：`,
        `第一段以「预判：」开头（1-2 句核心方向与关注主线，严禁编造实时价格）；`,
        `第二段以「依据：」开头（2-3 条催化逻辑与风控边界）。`,
      ].join("\n\n");
      const prompt = buildAgentPromptWithMemory(rawPrompt, { tickers: focusTickers });
      const res = await dispatchByTaskType("pre_market", prompt);
      if (res.finalText && res.finalText.trim().length > 20) {
        const lines = res.finalText.split(/\n+/).map((s) => s.trim()).filter(Boolean);
        const predLine = lines.find((l) => l.startsWith("预判"));
        const bodyLines = lines.filter((l) => l !== predLine);
        if (predLine) {
          prediction = predLine.replace(/^预判[:：]\s*/, "");
          if (bodyLines.length > 0) {
            analysis = bodyLines.join("\n").replace(/^依据[:：]\s*/, "");
          }
        } else {
          prediction = lines[0].slice(0, 200);
          if (lines.length > 1) analysis = lines.slice(1).join("\n");
        }
        authorLabel = `盘前值守管家 (${res.via})`;
      }
    } catch {
      // deterministic fallback already populated
    }
  }

  const noteId = `auto-sop-${dateEt}`;
  const notes = loadAndAutoConsolidateJournal();
  const existingIdx = notes.findIndex(
    (n) => (n.id === noteId || n.date === dateEt) && (!n.noteKind || n.noteKind === "daily")
  );
  const existing = existingIdx >= 0 ? notes[existingIdx] : undefined;
  const sessionForDate = getMarketSessionInfoForDate(dateEt);
  const resolvedNoteKind: DailyMarketNote["noteKind"] =
    sessionForDate.kind === "saturday_review"
      ? "weekly_review"
      : sessionForDate.kind === "sunday_prep"
        ? "week_ahead"
        : sessionForDate.kind === "holiday"
          ? "holiday_brief"
          : "daily";
  const note: DailyMarketNote = {
    id: existing?.id ?? noteId,
    date: dateEt,
    author: authorLabel,
    authorType: "agent",
    tickers: focusTickers.join(", ") || "SPY, QQQ",
    prediction,
    analysis: analysis || "等待更多高优情报与盘前成交量验证。",
    briefingCount: latestBriefings.length,
    intradayUpdates: existing?.intradayUpdates,
    actualOutcome: existing?.actualOutcome,
    reviewSummary: existing?.reviewSummary,
    hitStatus: existing?.hitStatus,
    lessonNote: existing?.lessonNote,
    reviewTime: existing?.reviewTime,
    noteKind: resolvedNoteKind,
  };
  const nextNotes =
    existingIdx >= 0
      ? notes.map((n, i) => (i === existingIdx ? note : n))
      : [note, ...notes];
  writeJournalNotes(nextNotes);
  if (!sessionForDate.isMarketClosed) {
    if (opts.onSyncBridge) {
      try {
        await opts.onSyncBridge();
      } catch {
        await publishDailyForecastToBridge(note);
      }
    } else {
      await publishDailyForecastToBridge(note);
    }
  }

  const stamp = nowEtStamp();
  const summary = sessionForDate.isMarketClosed
    ? `休市研判归档（${dateEt} · ${sessionForDate.holidayNameZh ?? "休市"} · 已写入日志且严格隔离 QTS 信号）`
    : `盘前准备完成（${dateEt} · 关注 ${note.tickers} · 已写入日志并同步 QTS 桥接）`;
  const sopState = saveDailySopState({
    preMarketScanAt: stamp,
    preMarketForecastAt: stamp,
    lastSummary: summary,
  });
  return { ok: true, summary, sopState };
}

export async function runPostMarketSopPipeline(opts: {
  benchmarkQuotes: { sym: string; val: string; chg: string; up: boolean | null; source: string }[];
  bridgeOnline: boolean;
  useLlm?: boolean;
  /** 可选指定历史交易日，用于次日自动补复盘昨日遗漏记录 */
  targetDateEt?: string;
}): Promise<{ ok: boolean; summary: string; sopState: DailySopState }> {
  const dateEt = opts.targetDateEt || getTodayEtDate();
  const isToday = dateEt === getTodayEtDate();
  const notes = loadAndAutoConsolidateJournal();
  const masterId = `auto-sop-${dateEt}`;
  const todayIdx = notes.findIndex(
    (n) => (n.id === masterId || n.date === dateEt) && (!n.noteKind || n.noteKind === "daily")
  );
  const baseNote: DailyMarketNote =
    todayIdx >= 0
      ? notes[todayIdx]
      : {
          id: masterId,
          date: dateEt,
          noteKind: "daily",
          author: "盘后复盘管家",
          authorType: "agent",
          tickers: "SPY, QQQ",
          prediction: "当日未记录盘前预判，直接基于收盘实况与 QTS 执行报告做基线复盘。",
          analysis: "由全自动盘后复盘自动补建当日复盘档案。",
        };

  // 严防跨日错配：仅当复盘「今天」时才引用当日实时报价；历史补复盘绝不拿今天的实时行情去给过去交易日打分
  let quoteSummary = isToday
    ? opts.benchmarkQuotes
        .filter((q) => q.val && q.val !== "--" && q.val !== "—" && q.source !== "pending")
        .map((q) => `${q.sym} ${q.val} (${q.chg})`)
        .join(" · ")
    : "";
  const realizedPctBySym: Record<string, number> = {};
  const noteTickers = baseNote.tickers
    .split(/[,，\s]+/)
    .map((t) => t.trim().toUpperCase())
    .filter(Boolean);

  // 若 QTS 在线且为当日收盘复盘，主动拉取最新收盘报价；若为历史日期补复盘则仅依据当日 QTS 日报与归档复核，杜绝今日行情污染历史 Brier 校准
  if (opts.bridgeOnline && isToday) {
    try {
      let universeTks: string[] = [];
      try {
        const rawU = localStorage.getItem("fcos_universe_assets_v2");
        if (rawU) {
          const parsedU = JSON.parse(rawU) as { ticker?: string }[];
          if (Array.isArray(parsedU)) {
            universeTks = parsedU
              .map((a) => String(a?.ticker ?? "").trim().toUpperCase())
              .filter(Boolean);
          }
        }
      } catch {
        // ignore universe storage errors
      }
      const querySyms = Array.from(
        new Set([...noteTickers, ...universeTks.slice(0, 8), "SPY", "QQQ"])
      ).slice(0, 12);
      const fresh = await fetchUnifiedMarketQuotes(querySyms);
      if (fresh && fresh.quotes.length > 0) {
        quoteSummary = fresh.quotes
          .slice(0, 6)
          .map((q) => `${q.symbol} ${q.last} (${q.change_pct})`)
          .join(" · ");
        for (const q of fresh.quotes) {
          const pctNum = Number.parseFloat(String(q.change_pct ?? "").replace(/[+%]/g, ""));
          if (Number.isFinite(pctNum)) {
            realizedPctBySym[q.symbol.toUpperCase()] = pctNum;
          }
        }
      }
    } catch {
      // fallback to passed benchmarkQuotes
    }
  }

  let qtsReportSnippet = "";
  let qtsFeedback = null as Awaited<ReturnType<typeof fetchQtsLearningFeedback>>;
  if (opts.bridgeOnline) {
    const [rep, fb] = await Promise.all([
      fetchQtsDailyReport(dateEt).catch(() => ({ ok: false, markdown: "" })),
      fetchQtsLearningFeedback().catch(() => null),
    ]);
    if (rep.ok && rep.markdown) {
      qtsReportSnippet = rep.markdown.replace(/\s+/g, " ").slice(0, 360);
    }
    qtsFeedback = fb;
  }

  const qtsFeedbackSnippet =
    qtsFeedback?.lessons && qtsFeedback.lessons.length > 0
      ? `QTS 实盘/期权与漂移反馈：${qtsFeedback.lessons.slice(0, 2).join(" ")}`
      : "";

  const actualOutcome = [
    quoteSummary
      ? `基准与宇宙收盘：${quoteSummary}`
      : isToday
      ? "基准收盘：离线/待更新"
      : `历史补复盘（${dateEt}）：已隔离今日实时报价，严格依据该日 QTS 归档与盘中轨迹复核`,
    qtsReportSnippet ? `QTS 日终执行摘要：${qtsReportSnippet}` : "QTS 日终报告：当日无执行或暂未联机",
    ...(qtsFeedbackSnippet ? [qtsFeedbackSnippet] : []),
  ].join("；");

  let hitStatus: "hit" | "partial" | "miss" = "partial";
  let reviewSummary = `已完成 ${dateEt} 盘前预判与盘后实况自动对照。${quoteSummary ? `基准表现：${quoteSummary}。` : ""}`;
  let lessonNote = `保持双源核验与 ETF 流动性约束，针对 ${baseNote.tickers} 跟踪隔夜催化兑现节奏，避免尾盘追高。`;

  const intradayBrief =
    Array.isArray(baseNote.intradayUpdates) && baseNote.intradayUpdates.length > 0
      ? `【盘中动态修正轨迹（${baseNote.intradayUpdates.length} 次）】\n${baseNote.intradayUpdates
          .slice(0, 4)
          .map((u) => `- ${u.timeEt} [${u.source}]: ${u.summary}`)
          .join("\n")}`
      : "";

  if (opts.useLlm !== false) {
    try {
      const rawPrompt = [
        `请作为首席盘后复盘智能体，严格对照交易日（${dateEt}）盘前基准预判、盘中修正轨迹与真实收盘结果，杜绝编造未提供的数据：`,
        `【盘前基准预判】标的：${baseNote.tickers}\n${baseNote.prediction}`,
        ...(intradayBrief ? [intradayBrief] : []),
        `【收盘实况与 QTS 执行反馈】${actualOutcome}`,
        `请严格输出 3 行：`,
        `命中：hit 或 partial 或 miss`,
        `复盘：一句话总结命中与预期差（含盘中修正是否及时有效）`,
        `经验：一句话提炼明日可执行的校准红线`,
      ].join("\n\n");
      const res = await dispatchByTaskType("post_review", rawPrompt);
      if (res.finalText && res.finalText.trim().length > 15) {
        const lines = res.finalText.split(/\n+/).map((s) => s.trim()).filter(Boolean);
        const hitLine = lines.find((l) => /^命中[:：]/.test(l))?.toLowerCase() ?? "";
        if (hitLine.includes("miss")) hitStatus = "miss";
        else if (hitLine.includes("hit") && !hitLine.includes("partial")) hitStatus = "hit";
        else hitStatus = "partial";
        const revLine = lines.find((l) => /^复盘[:：]/.test(l));
        const lesLine = lines.find((l) => /^经验[:：]/.test(l));
        if (revLine) reviewSummary = revLine.replace(/^复盘[:：]\s*/, "");
        if (lesLine) lessonNote = lesLine.replace(/^经验[:：]\s*/, "");
      }
    } catch {
      // deterministic fallback already populated
    }
  }

  // 自动定量结算历史预测并反向校准信源/标的权重（历史补复盘若无当日客观收盘/QTS 日报，跳过 Brier 校准防污染）
  const hasObjectiveSettlement = isToday || Boolean(qtsReportSnippet);
  const calState = hasObjectiveSettlement
    ? updateSourceCalibrationAfterSettlement(noteTickers, hitStatus, realizedPctBySym)
    : loadSourceCalibration();
  const calLine = `自校准累计 ${calState.totalSettled} 次 · 命中率 ${Math.round((calState.hits / Math.max(1, calState.totalSettled)) * 100)}% · 平均 Brier ${calState.avgBrier.toFixed(3)}`;
  lessonNote = `${lessonNote}（${calLine}）`;

  const stamp = nowEtStamp();
  const updatedNote: DailyMarketNote = {
    ...baseNote,
    actualOutcome,
    reviewSummary,
    hitStatus,
    lessonNote,
    reviewTime: stamp,
  };
  const nextNotes =
    todayIdx >= 0
      ? notes.map((n, i) => (i === todayIdx ? updatedNote : n))
      : [updatedNote, ...notes];
  writeJournalNotes(nextNotes);

  // Upsert experience into agent learning store + distill playbook
  const expId = `exp-auto-${dateEt}`;
  const exps = loadLearnedExperiences().filter((e) => e.id !== expId);
  const newExp: StoredExperienceItem = {
    id: expId,
    date: dateEt,
    agentName: "盘后复盘管家",
    tickers: updatedNote.tickers,
    hitStatus,
    noteId: updatedNote.id,
    sourceType: "daily_review",
    lesson: lessonNote,
  };
  try {
    localStorage.setItem(STORAGE_EXP_KEY, JSON.stringify([newExp, ...exps].slice(0, 150)));
  } catch {
    // ignore
  }
  try {
    await distillAgentPlaybook(undefined, undefined, {
      includeDocuments: true,
      qtsFeedback,
    });
  } catch {
    // 绝不因蒸馏/存储满额中断后续 saveDailySopState，避免 60s 定时器死循环重试
  }
  if (!getMarketSessionInfoForDate(dateEt).isMarketClosed) {
    await publishDailyForecastToBridge(updatedNote);
  }

  const summary = `盘后全自动复盘与经验蒸馏完成（${dateEt} · 裁决 ${hitStatus.toUpperCase()} · 校准手册已更新）`;
  const sopState = isToday
    ? saveDailySopState({
        postMarketReviewAt: stamp,
        lastSummary: summary,
      })
    : loadDailySopState();
  return { ok: true, summary, sopState };
}

export type AutonomousStageStatus = "ok" | "standby" | "skipped" | "error";

export interface AutonomousStageEntry {
  id: "fcos_collect" | "fcos_signal" | "qts_research" | "qts_decision" | "qts_execute";
  label: string;
  status: AutonomousStageStatus;
  detail: string;
}

export interface FullAutonomousCycleReport {
  ranAtUtc: string;
  trigger: "boot" | "manual" | "scheduled";
  stages: AutonomousStageEntry[];
  qtsLoopState?: QtsAutonomousLoopState | null;
  summary: string;
}

const LAST_FULL_CYCLE_STORAGE_KEY = "fcos_last_full_autonomous_cycle_v1";

export function loadLastFullAutonomousCycle(): FullAutonomousCycleReport | null {
  try {
    const raw = localStorage.getItem(LAST_FULL_CYCLE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as FullAutonomousCycleReport;
    return parsed && Array.isArray(parsed.stages) ? parsed : null;
  } catch {
    return null;
  }
}

export function saveLastFullAutonomousCycle(report: FullAutonomousCycleReport): void {
  try {
    localStorage.setItem(LAST_FULL_CYCLE_STORAGE_KEY, JSON.stringify(report));
  } catch {
    // ignore
  }
}

/**
 * FCOS × QTS 五阶段全自动闭环联跑：
 * 1) FCOS 信息采集（Rust 24×7 + 前端扫描）
 * 2) FCOS 分析与 Protocol v1.1 信号推送
 * 3) QTS 自动因子挖掘与十步防前视回测 + MARS Walk-Forward 影子对照
 * 4) MARS 组合决策与不可变存证
 * 5) QTS PAPER 模拟盘执行态校验（TWS :7497 在线即实单执行，离线由 Shadow 演练接管；LIVE 实盘永久硬锁）
 */
export async function runUnifiedFullAutonomousCycle(params: {
  trigger: "boot" | "manual" | "scheduled";
  qtsOnline: boolean;
  hotTickers?: string[];
  agents?: CustomAgent[];
  assets?: UniverseAsset[];
  onRunIntelScan?: () => Promise<void>;
  onSyncBridge?: () => Promise<void>;
}): Promise<FullAutonomousCycleReport> {
  const stages: AutonomousStageEntry[] = [];

  // Stage 1: FCOS 自主信息采集
  try {
    const rustSt = await triggerRustIntelCycle();
    if (params.onRunIntelScan) {
      await params.onRunIntelScan();
    }
    stages.push({
      id: "fcos_collect",
      label: "1. FCOS 自动采集",
      status: "ok",
      detail: rustSt
        ? `Rust 守护累计 ${rustSt.total_scans} 轮 · 已推送 ${rustSt.signals_pushed} 条信号`
        : "前端实时情报扫描完成",
    });
  } catch (err) {
    stages.push({
      id: "fcos_collect",
      label: "1. FCOS 自动采集",
      status: "error",
      detail: err instanceof Error ? err.message : "采集异常",
    });
  }

  // Stage 2: 九大智能体并行蒸馏传导合成「情报催化因子」+ 桥接推送 + 热点标的自动补全 QTS 行情数据湖
  try {
    let pipelineNote = "";
    const hasEnabledAgents = Boolean(params.agents && params.agents.some((a) => a.enabled));
    if (hasEnabledAgents && params.trigger === "boot") {
      // 开机默认全自动运行：若 2 小时内尚未执行过九大智能体并行蒸馏传导，则在后台非阻塞自动启动一轮（绝不拖慢开机首屏）
      const lastPipe = loadLastPipelineRun();
      const lastPipeMs = lastPipe?.finishedAt ? Date.parse(lastPipe.finishedAt) : 0;
      const pipeStale = !Number.isFinite(lastPipeMs) || lastPipeMs <= 0 || Date.now() - lastPipeMs >= 2 * 3_600_000;
      if (pipeStale) {
        pipelineNote = "九大智能体并行蒸馏传导已在后台自动启动";
        void runAgentCatalystPipeline({
          agents: params.agents ?? [],
          assets: params.assets ?? [],
        }).catch(() => {
          // 后台静默容错，绝不中断主闭环
        });
      }
    } else if (hasEnabledAgents) {
      try {
        const pipeRep = await runAgentCatalystPipeline({
          agents: params.agents ?? [],
          assets: params.assets ?? [],
        });
        if (pipeRep.status === "vetoed") {
          pipelineNote = `红队风控(${pipeRep.vetoedBy})一票否决本次催化推送`;
        } else if (pipeRep.status === "published") {
          pipelineNote = `九大智能体并行蒸馏传导完成(${pipeRep.steps.filter((s) => s.status === "done").length}节点 · ${pipeRep.traceId ?? ""})`;
        }
      } catch {
        // 降级为常规协议推送，绝不阻塞主闭环
      }
    }
    if (params.onSyncBridge) {
      await params.onSyncBridge();
    }
    let autoIngested: string[] = [];
    if (params.qtsOnline) {
      const universeAllow = new Set(
        (params.assets ?? []).map((a) => a.ticker.trim().toUpperCase()).filter(Boolean)
      );
      const tickerSet = new Set<string>();
      for (const t of params.hotTickers ?? []) {
        const clean = t.trim().toUpperCase();
        if (clean && (universeAllow.size === 0 || universeAllow.has(clean))) tickerSet.add(clean);
      }
      if (tickerSet.size === 0 && universeAllow.size > 0) {
        for (const tk of Array.from(universeAllow).slice(0, 12)) {
          tickerSet.add(tk);
        }
      } else if (tickerSet.size === 0) {
        try {
          const raw = localStorage.getItem("fcos_briefings_v2");
          if (raw) {
            const parsed = JSON.parse(raw) as BriefingEntry[];
            if (Array.isArray(parsed)) {
              for (const b of parsed.slice(0, 10)) {
                for (const tk of b.tickers ?? []) {
                  const clean = tk.trim().toUpperCase();
                  if (clean) tickerSet.add(clean);
                }
              }
            }
          }
        } catch {
          // ignore localStorage read errors
        }
      }
      const candidates = Array.from(tickerSet).slice(0, 12);
      if (candidates.length > 0) {
        try {
          autoIngested = await triggerQtsDataLakeAutoIngest(candidates);
        } catch {
          // best-effort hotspot data lake enrichment
        }
      }
    }
    stages.push({
      id: "fcos_signal",
      label: "2. 情报催化特征推送",
      status: "ok",
      detail: [
        pipelineNote,
        autoIngested.length > 0
          ? `已输出核验情报催化因子（非下单指令，供 QTS 冠军策略融合）· 自动补齐 ${autoIngested.length} 只热点日线 (${autoIngested.slice(0, 4).join(",")})`
          : "已输出核验情报催化因子与 SCIIE 传导特征至 QTS 冠军策略输入池（非下单指令）",
      ]
        .filter(Boolean)
        .join(" · "),
    });
  } catch (err) {
    stages.push({
      id: "fcos_signal",
      label: "2. 情报催化特征推送",
      status: "error",
      detail: err instanceof Error ? err.message : "情报催化推送异常",
    });
  }

  // Stage 3 & 4 & 5: QTS 自动研究/回测/决策/执行闭环
  let qtsState: QtsAutonomousLoopState | null = null;
  if (!params.qtsOnline) {
    stages.push(
      {
        id: "qts_research",
        label: "3. QTS 离线回测与晋升",
        status: "standby",
        detail: "等待 QTS apid 联机（已自动拉起中）",
      },
      {
        id: "qts_decision",
        label: "4. 冠军策略融合决策",
        status: "standby",
        detail: "等待 QTS 引擎联机",
      },
      {
        id: "qts_execute",
        label: "5. 模拟盘风控执行",
        status: "standby",
        detail: "LIVE 实盘硬锁 · 等待 QTS 模拟盘联机",
      }
    );
  } else {
    const cyc = await triggerQtsAutonomousFullCycle();
    qtsState = cyc.state ?? (await fetchQtsAutonomousLoopState());
    if (cyc.ok && qtsState) {
      const themes = qtsState.last_intel_themes.slice(0, 2).join("/") || "broad";
      const sharpeTxt =
        typeof qtsState.last_challenger_sharpe === "number"
          ? `影子夏普 ${qtsState.last_challenger_sharpe.toFixed(2)}`
          : "数据湖预热后自动跑回测";
      stages.push({
        id: "qts_research",
        label: "3. QTS 离线回测与晋升",
        status: "ok",
        detail: `主题[${themes}] · 挖掘 ${qtsState.last_factors_submitted} / 通过 ${qtsState.last_factors_validated} · ${sharpeTxt}`,
      });
      const rPct =
        typeof qtsState.last_risk_scale === "number"
          ? `${Math.round(qtsState.last_risk_scale * 100)}%`
          : "—";
      const regimeZh: Record<string, string> = {
        TREND_UP: "单边趋势上行",
        RANGE_REVERT: "均值回归震荡",
        TREND_DOWN: "单边趋势下行",
        STRESS_DISLOCATED: "极端压力失序",
      };
      const regText = qtsState.last_regime ? (regimeZh[qtsState.last_regime] ?? qtsState.last_regime) : "常规";
      stages.push({
        id: "qts_decision",
        label: "4. 冠军策略融合决策",
        status: qtsState.last_decision_id ? "ok" : "standby",
        detail: qtsState.last_decision_id
          ? `市场体制=${regText} · 风险预算 ${rPct} · 存证 ${qtsState.last_decision_id.slice(0, 14)}`
          : "等待数据湖预热完成生成决策快照",
      });
      stages.push({
        id: "qts_execute",
        label: "5. 模拟盘风控执行",
        status: qtsState.paper_execution_online ? "ok" : "standby",
        detail: qtsState.paper_execution_online
          ? "IBKR 模拟盘 (:7497) 全自动执行中 · 实盘硬锁"
          : "前向仿真演练运行中（打开 TWS :7497 自动切入模拟盘）",
      });
    } else {
      stages.push(
        {
          id: "qts_research",
          label: "3. QTS 离线回测与晋升",
          status: "error",
          detail: cyc.error || "QTS 全周期调用受阻",
        },
        {
          id: "qts_decision",
          label: "4. 冠军策略融合决策",
          status: "standby",
          detail: qtsState?.last_decision_id ? `沿用最近存证 ${qtsState.last_decision_id}` : "待重试",
        },
        {
          id: "qts_execute",
          label: "5. 模拟盘风控执行",
          status: "standby",
          detail: "实盘硬锁 · 保护性待机",
        }
      );
    }
  }

  const okCount = stages.filter((s) => s.status === "ok").length;
  const triggerLbl =
    params.trigger === "boot" ? "开机自启" : params.trigger === "manual" ? "一键全链路" : "定时巡检";
  const summary = `[${triggerLbl}] FCOS × QTS 全自动闭环完成（${okCount}/5 阶段已激活 · LIVE 实盘硬锁）`;
  const report: FullAutonomousCycleReport = {
    ranAtUtc: new Date().toISOString(),
    trigger: params.trigger,
    stages,
    qtsLoopState: qtsState,
    summary,
  };
  saveLastFullAutonomousCycle(report);
  appendSharedAiTurn({
    source: "cockpit",
    role: "assistant",
    via: "FCOS×QTS 全自动闭环引擎",
    text: `${summary}\n${stages.map((s) => `- ${s.label}: ${s.detail}`).join("\n")}`,
    actions: ["full_autonomous_cycle"],
  });
  return report;
}

/**
 * 休市日专属 SOP（周六周度深度复盘体检 / 周日下周宏观与交易预演 / 美股法定节假日复盘与复市预演）：
 * 铁律：严禁向 QTS 交易信号 Outbox 推送任何交易指令，也不写入日度命中率结算，彻底杜绝休市日伪信号与统计污染。
 */
export async function runClosedMarketSopPipeline(opts: {
  mode: "saturday_review" | "sunday_prep" | "holiday";
  targetDateEt?: string;
  briefings: BriefingEntry[];
  assets: UniverseAsset[];
  useLlm?: boolean;
  /** dryRun=true 时仅用于左侧编辑区起草预览，不触发 QTS 重训、不写盘且不改动 SOP 状态 */
  dryRun?: boolean;
}): Promise<{ ok: boolean; summary: string; sopState: DailySopState; note: DailyMarketNote }> {
  const dateEt = opts.targetDateEt || getTodayEtDate();
  const sess = getMarketSessionInfoForDate(dateEt);
  const notes = readJournalNotes();
  const cal = loadSourceCalibration();
  const recentDaily = notes
    .filter((n) => !n.noteKind || n.noteKind === "daily")
    .slice(0, 5);
  const reviewedCount = recentDaily.filter((n) => Boolean(n.hitStatus)).length;
  const hitCount = recentDaily.filter((n) => n.hitStatus === "hit").length;
  const partialCount = recentDaily.filter((n) => n.hitStatus === "partial").length;
  const weekAcc =
    reviewedCount > 0 ? `${Math.round(((hitCount + partialCount * 0.5) / reviewedCount) * 100)}%` : "待积累";

  const focusTickers = Array.from(
    new Set([
      ...opts.assets.slice(0, 5).map((a) => a.ticker.toUpperCase()),
      ...opts.briefings.slice(0, 4).flatMap((b) => b.tickers.slice(0, 2).map((t) => t.toUpperCase())),
    ])
  ).slice(0, 6);
  const tickersText = focusTickers.join(", ") || "SPY, QQQ, XLK, XLF";

  const isDryRun = Boolean(opts.dryRun);
  const [v3Snap, v3Val, qlibRefit, qtsFb] = await Promise.all([
    fetchQtsV3Snapshot().catch(() => null),
    !isDryRun && opts.mode === "saturday_review" ? triggerQtsV3Validation().catch(() => null) : Promise.resolve(null),
    !isDryRun && opts.mode === "saturday_review" ? triggerQtsRollingRefit().catch(() => null) : Promise.resolve(null),
    opts.mode === "saturday_review" ? fetchQtsLearningFeedback().catch(() => null) : Promise.resolve(null),
  ]);

  const v3SummaryLine = v3Snap
    ? `QTS v3.0 实时状态：L2 风险开关=${v3Snap.regime.level}（z_NTL ${v3Snap.regime.z_ntl.toFixed(2)} · 均相关 ${v3Snap.regime.rho_bar.toFixed(2)}）· 放行 ${v3Snap.risk_gate.approved_count} 笔 · 事件日历已接入 ${v3Snap.calendar_event_count} 条预告${v3Snap.dataset_version_hash ? ` · 快照指纹 ${v3Snap.dataset_version_hash}` : ""}`
    : "QTS 本地引擎待联机（休市期不推送任何交易信号）";

  const v3ValLine =
    opts.mode === "saturday_review" && v3Val?.ok
      ? `周六策略体检结果：V1 防未来=${v3Val.v1Passed ? "通过" : "未通过"} · V3 ±15%扰动=${v3Val.v3Robust ? "稳健" : "偏高"} · V4 期权滑点=${v3Val.v4Viable ? "正边际" : "偏紧"}（覆盖 ${v3Val.symbolsCount ?? 0} 只标的）`
      : null;

  const qlibRefitLine =
    opts.mode === "saturday_review" && qlibRefit?.ok
      ? `周六 Qlib Rolling+DoubleEnsemble 自动滚动重训：${qlibRefit.note || `已完成（样本 ${qlibRefit.sample_obs ?? 0}）`}`
      : null;

  const qtsFeedbackLines =
    opts.mode === "saturday_review" && qtsFb?.lessons && qtsFb.lessons.length > 0
      ? qtsFb.lessons.slice(0, 4).map((l) => `- [QTS 实盘归因] ${l}`)
      : [];

  let noteKind: NonNullable<DailyMarketNote["noteKind"]> = "weekly_review";
  let noteId = `auto-weekly-${dateEt}`;
  let author = "周度复盘与体检官 (休市自治)";
  let prediction = "";
  let analysis = "";

  if (opts.mode === "saturday_review") {
    noteKind = "weekly_review";
    noteId = `auto-weekly-${dateEt}`;
    author = "周度复盘与体检官 (休市自治)";
    prediction = `【周度复盘 · ${dateEt}】近 5 个交易日复盘样本 ${reviewedCount} 笔，综合命中率 ${weekAcc}（累计 Brier=${cal.avgBrier.toFixed(3)}）；下个交易日 ${sess.nextTradingDayEt}。`;
    const lessonLines = recentDaily
      .map((n) => (n.lessonNote ? `- [${n.date}] ${n.lessonNote}` : null))
      .filter(Boolean)
      .slice(0, 5);
    analysis = [
      `【1. 本周交易日复盘汇总】`,
      `- 覆盖交易日：${recentDaily.map((n) => n.date).join(" / ") || "暂无本周日度记录"}`,
      `- 命中统计：命中 ${hitCount} · 部分命中 ${partialCount} · 综合校准 ${weekAcc}`,
      `【2. QTS v3.0 周末离线策略体检与 Qlib 自动重训】`,
      `- ${v3SummaryLine}`,
      ...(v3ValLine ? [`- ${v3ValLine}`] : []),
      ...(qlibRefitLine ? [`- ${qlibRefitLine}`] : []),
      ...qtsFeedbackLines,
      `【3. 本周沉淀经验与文档蒸馏（供下周智能体记忆加载）】`,
      ...(lessonLines.length > 0 ? lessonLines : ["- 本周暂无新增偏差教训，保持严守硬风控与 2× 成本基线。"]),
      `【4. 信号隔离声明】`,
      `- 周六休市归档报告仅用于记忆蒸馏与策略体检，严禁向 QTS Outbox 推送交易信号。`,
    ].join("\n");
    if (!isDryRun) {
      try {
        await distillAgentPlaybook(undefined, undefined, {
          includeDocuments: true,
          qtsFeedback: qtsFb,
        });
      } catch {
        // ignore playbook distill error
      }
    }
  } else if (opts.mode === "sunday_prep") {
    noteKind = "week_ahead";
    noteId = `auto-weekahead-${dateEt}`;
    author = "下周交易预演官 (休市自治)";
    prediction = `【下周预演 · 复市 ${sess.nextTradingDayEt}】聚焦 ${tickersText}；${v3Snap ? `当前 L2=${v3Snap.regime.level}，已接入 ${v3Snap.calendar_event_count} 条宏观/财报预告` : "待开盘前核验隔夜催化与事件黑窗"}。`;
    const weekendNews = opts.briefings
      .slice(0, 5)
      .map((b, i) => `${i + 1}. [${b.tier}|${b.intelCategory}] ${b.title} (${b.tickers.join(",")})`);
    analysis = [
      `【1. 下周复市与风控基线（下个交易日：${sess.nextTradingDayEt}）】`,
      `- ${v3SummaryLine}`,
      `- 宏观黑窗预警：${v3Snap?.event_mask.macro_blackout ? "当前处于高危宏观黑窗，严禁盲目新开仓" : "开盘前请核对「事件日历」中 FOMC / CPI / PCE / NFP 与 OPEX 日期"}`,
      `【2. 周末积累重点情报与主线观察】`,
      ...(weekendNews.length > 0 ? weekendNews : ["- 周末暂无高优突发情报，关注美东周日 18:00 股指期货开盘跳空方向。"]),
      `【3. 周一早盘衔接清单】`,
      `- 关注标的：${tickersText}`,
      `- 铁律：周末预演绝不向 QTS 推送交易指令，待 ${sess.nextTradingDayEt} 08:30 ET 实时盘前预判正式接管。`,
    ].join("\n");
  } else {
    noteKind = "holiday_brief";
    noteId = `auto-holiday-${dateEt}`;
    author = "节假日值守官 (休市自治)";
    const hName = sess.holidayNameZh || "美股法定节假日休市";
    prediction = `【${hName} · ${dateEt}】美股全日休市，已自动暂停盘前/盘后自动预判；下个交易日 ${sess.nextTradingDayEt}，聚焦 ${tickersText} 复市预演。`;
    const recentBriefs = opts.briefings
      .slice(0, 4)
      .map((b, i) => `${i + 1}. [${b.tier}|${b.intelCategory}] ${b.title}`);
    analysis = [
      `【1. 休市日历与复市衔接】`,
      `- 今日状态：${hName}（NYSE / NASDAQ 全日休市）`,
      `- 下个交易日：${sess.nextTradingDayEt}（复市前 08:30 ET 自动恢复盘前预判）`,
      `【2. QTS v3.0 休市风控快照】`,
      `- ${v3SummaryLine}`,
      `【3. 节中海外与地缘情报观察】`,
      ...(recentBriefs.length > 0 ? recentBriefs : ["- 节中海外市场相对平静，重点防范复市首日早盘流动性跳空与期权隐含波动率衰减。"]),
      `【4. 信号隔离声明】`,
      `- 节假日休市期间严格零信号推送至 QTS Outbox，不计入日度盘前命中率统计。`,
    ].join("\n");
  }

  if (opts.useLlm !== false) {
    try {
      const modeTitle =
        opts.mode === "saturday_review"
          ? "周六周度深度复盘与经验蒸馏"
          : opts.mode === "sunday_prep"
          ? "周日下周宏观与交易预演"
          : `${sess.holidayNameZh || "美股节假日"}休市复盘与复市预演`;
      const rawPrompt = [
        `今日美东日期 ${dateEt}（${modeTitle}，下个交易日 ${sess.nextTradingDayEt}，今日美股休市）。`,
        `请基于以下真实归档与 QTS v3.0 状态，提炼一份精炼、结构化的休市投研纪要（严禁编造当日盘中价格，明确标注休市无交易信号）：`,
        analysis,
        `第一行以「核心结论：」开头（1-2 句），随后分点给出复盘/复市预案与风控边界。`,
      ].join("\n\n");
      const prompt = buildAgentPromptWithMemory(rawPrompt, { tickers: focusTickers });
      const res = await dispatchByTaskType(
        opts.mode === "saturday_review" ? "post_review" : "pre_market",
        prompt
      );
      if (res.finalText && res.finalText.trim().length > 30) {
        const lines = res.finalText.split(/\n+/).map((s) => s.trim()).filter(Boolean);
        const head = lines.find((l) => l.startsWith("核心结论"));
        if (head) {
          prediction = head.replace(/^核心结论[:：]\s*/, "");
          const rest = lines.filter((l) => l !== head);
          if (rest.length > 0) analysis = rest.join("\n");
        } else {
          analysis = res.finalText.trim();
        }
        author = `${author.split(" ")[0]} (${res.via})`;
      }
    } catch {
      // keep deterministic structured report
    }
  }

  const existingIdx = notes.findIndex((n) => n.id === noteId);
  const note: DailyMarketNote = {
    id: noteId,
    date: dateEt,
    noteKind,
    author,
    authorType: "agent",
    tickers: tickersText,
    prediction,
    analysis,
    briefingCount: opts.briefings.length,
    reviewTime: nowEtStamp(),
  };
  if (isDryRun) {
    return {
      ok: true,
      summary: prediction,
      sopState: loadDailySopState(),
      note,
    };
  }
  const nextNotes =
    existingIdx >= 0
      ? notes.map((n, i) => (i === existingIdx ? note : n))
      : [note, ...notes];
  writeJournalNotes(nextNotes);

  const stamp = nowEtStamp();
  const patch: Partial<DailySopState> =
    opts.mode === "saturday_review"
      ? { weekendReviewAt: stamp, lastSummary: `周六周度复盘与策略体检已完成 (${dateEt})` }
      : opts.mode === "sunday_prep"
      ? { weekAheadPrepAt: stamp, lastSummary: `周日下周交易预演已完成（复市 ${sess.nextTradingDayEt}）` }
      : { holidayBriefAt: stamp, lastSummary: `${sess.holidayNameZh || "节假日"}复市预演已完成（复市 ${sess.nextTradingDayEt}）` };
  const sopState = saveDailySopState(patch);

  appendSharedAiTurn({
    source: "cockpit",
    role: "assistant",
    via: author,
    text: `${prediction}\n\n${analysis.slice(0, 600)}`,
    actions: [noteKind],
  });

  return {
    ok: true,
    summary: patch.lastSummary || prediction,
    sopState,
    note,
  };
}
