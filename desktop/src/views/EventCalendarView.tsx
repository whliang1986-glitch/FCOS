import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { CalendarDays, Filter, Search, Star, ChevronDown, ChevronRight, Sparkles, Plus, Trash2, RefreshCw } from "lucide-react";
import {
  CalendarBucket,
  CalendarCategory,
  CalendarEventItem,
} from "../data/calendarData";
import { BriefingEntry } from "../data/fcosData";
import { AppLanguage } from "../i18n/translations";

interface EventCalendarViewProps {
  language: AppLanguage;
  isLight: boolean;
  briefings?: BriefingEntry[];
  watchlistTickers?: string[];
  onClickTicker: (ticker: string) => void;
}

interface RustCalendarFetchResult {
  ok: boolean;
  events_json: string;
  sources: string[];
  finnhub_connected: boolean;
  fetched_at: string;
  error: string;
}

interface RawLiveCalendarEvent {
  id?: string;
  eventUtc?: string;
  dateStr?: string;
  timeET?: string;
  country?: string;
  currency?: string;
  importance?: number;
  category?: string;
  titleZh?: string;
  titleEn?: string;
  actual?: string;
  forecast?: string;
  previous?: string;
  outcome?: string;
  tickers?: string[];
  aiNoteZh?: string;
  aiNoteEn?: string;
  source?: string;
  subType?: string;
  dateShiftDays?: number;
  dateShiftLabel?: string;
}

type CalendarRangeTab = "upcoming_7d" | "today" | "tomorrow" | "upcoming_30d" | "past";

const CUSTOM_CALENDAR_KEY = "fcos_custom_calendar_events_v1";
const LIVE_CALENDAR_CACHE_KEY = "fcos_live_calendar_cache_v5";
const CALENDAR_TTL_MS = 6 * 60 * 60 * 1000; // 6 小时常规有效期 + 每日 ET 07:30 盘前自动滚更

interface PersistedCalendarPayload {
  events: CalendarEventItem[];
  sources: string[];
  watchlistKey: string;
  etDate: string;
  etMinutes: number;
  at: number;
}

function getNyClockParts(nowMs = Date.now()): { etDate: string; etMinutes: number } {
  const dt = new Date(nowMs);
  const etDate = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(dt);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(dt);
  const rawHh = Number(parts.find((p) => p.type === "hour")?.value ?? "0");
  const hh = Number.isFinite(rawHh) ? rawHh % 24 : 0;
  const mm = Number(parts.find((p) => p.type === "minute")?.value ?? "0");
  return { etDate, etMinutes: hh * 60 + (Number.isFinite(mm) ? mm : 0) };
}

function readPersistedCalendar(): PersistedCalendarPayload | null {
  try {
    const raw = localStorage.getItem(LIVE_CALENDAR_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedCalendarPayload>;
    if (!Array.isArray(parsed.events)) return null;
    return {
      events: parsed.events,
      sources: Array.isArray(parsed.sources) ? parsed.sources : [],
      watchlistKey: typeof parsed.watchlistKey === "string" ? parsed.watchlistKey : "",
      etDate: typeof parsed.etDate === "string" ? parsed.etDate : "",
      etMinutes: typeof parsed.etMinutes === "number" ? parsed.etMinutes : 0,
      at: typeof parsed.at === "number" ? parsed.at : 0,
    };
  } catch {
    return null;
  }
}

function calendarNeedsAutoRefresh(
  cached: PersistedCalendarPayload | null,
  currentWatchlistKey: string
): { needed: boolean; dailyRollover: boolean } {
  if (!cached || cached.events.length === 0) return { needed: true, dailyRollover: false };
  if (cached.watchlistKey !== currentWatchlistKey) return { needed: true, dailyRollover: false };
  const now = Date.now();
  const { etDate, etMinutes } = getNyClockParts(now);
  // 跨美东交易日，或已过当日 ET 07:30 盘前而缓存还是 07:30 之前的
  const crossedDate = cached.etDate !== etDate;
  const crossedPreMarket = etMinutes >= 7 * 60 + 30 && cached.etMinutes < 7 * 60 + 30;
  if (crossedDate || crossedPreMarket) {
    return { needed: true, dailyRollover: true };
  }
  if (now - cached.at >= CALENDAR_TTL_MS) {
    return { needed: true, dailyRollover: false };
  }
  return { needed: false, dailyRollover: false };
}

function getTauriCalendarInvoker():
  | ((cmd: string, args?: Record<string, unknown>) => Promise<RustCalendarFetchResult>)
  | null {
  const w = window as unknown as {
    __TAURI_INTERNALS__?: {
      invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<RustCalendarFetchResult>;
    };
  };
  return w.__TAURI_INTERNALS__?.invoke ?? null;
}

const NY_DATE_FORMATTER = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const NY_TIME_FORMATTER = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

function formatNyDateOffset(offsetDays: number): string {
  const d = new Date(Date.now() + offsetDays * 86_400_000);
  return NY_DATE_FORMATTER.format(d);
}

function getNowNyHHmm(): string {
  const parts = NY_TIME_FORMATTER.format(new Date()).replace(/^24:/, "00:");
  return parts.slice(0, 5);
}

function resolveDynamicBucket(dateStr: string): CalendarBucket {
  const today = formatNyDateOffset(0);
  const yesterday = formatNyDateOffset(-1);
  const tomorrow = formatNyDateOffset(1);
  const plus7 = formatNyDateOffset(7);
  const plus14 = formatNyDateOffset(14);
  if (dateStr <= yesterday) return "yesterday";
  if (dateStr === today) return "today";
  if (dateStr === tomorrow) return "tomorrow";
  if (dateStr > tomorrow && dateStr <= plus7) return "week";
  if (dateStr > plus7 && dateStr <= plus14) return "next_week";
  return "month";
}

function isEventUpcoming(ev: CalendarEventItem, nowMs: number, todayNy: string, nowNyHHmm: string): boolean {
  if (ev.eventUtc) {
    const ms = Date.parse(ev.eventUtc);
    if (Number.isFinite(ms)) return ms > nowMs;
  }
  if (ev.dateStr > todayNy) return true;
  if (ev.dateStr < todayNy) return false;
  return (ev.timeET || "23:59") >= nowNyHHmm;
}

function formatCountdownBadge(
  ev: CalendarEventItem,
  nowMs: number,
  todayNy: string,
  tomorrowNy: string,
  language: AppLanguage
): { text: string; upcoming: boolean; urgent: boolean } {
  const nowNyHHmm = getNowNyHHmm();
  const upcoming = isEventUpcoming(ev, nowMs, todayNy, nowNyHHmm);
  if (!upcoming) {
    return {
      text: language === "en" ? "Released" : "已公布",
      upcoming: false,
      urgent: false,
    };
  }
  if (ev.eventUtc) {
    const ms = Date.parse(ev.eventUtc);
    if (Number.isFinite(ms)) {
      const diffMins = Math.max(1, Math.round((ms - nowMs) / 60_000));
      if (diffMins < 60) {
        return {
          text: language === "en" ? `In ${diffMins}m` : `${diffMins} 分钟后`,
          upcoming: true,
          urgent: true,
        };
      }
      const diffHours = Math.round(diffMins / 60);
      if (diffHours < 24 && ev.dateStr === todayNy) {
        return {
          text: language === "en" ? `In ${diffHours}h` : `${diffHours} 小时后`,
          upcoming: true,
          urgent: diffHours <= 4,
        };
      }
    }
  }
  if (ev.dateStr === todayNy) {
    return { text: language === "en" ? "Today" : "今日预告", upcoming: true, urgent: true };
  }
  if (ev.dateStr === tomorrowNy) {
    return { text: language === "en" ? "Tomorrow" : "明天", upcoming: true, urgent: false };
  }
  const t0 = Date.parse(`${todayNy}T00:00:00Z`);
  const t1 = Date.parse(`${ev.dateStr}T00:00:00Z`);
  const days = Math.max(2, Math.round((t1 - t0) / 86_400_000));
  return {
    text: language === "en" ? `In ${days}d` : `${days} 天后`,
    upcoming: true,
    urgent: false,
  };
}

function normalizeLiveEvent(raw: RawLiveCalendarEvent, idx: number): CalendarEventItem | null {
  let dateStr = String(raw.dateStr ?? "").trim();
  let timeET = String(raw.timeET ?? "08:30").slice(0, 5);
  const eventUtc = typeof raw.eventUtc === "string" && raw.eventUtc.trim() ? raw.eventUtc.trim() : undefined;
  if (eventUtc) {
    const parsedMs = Date.parse(eventUtc);
    if (Number.isFinite(parsedMs)) {
      const dt = new Date(parsedMs);
      dateStr = NY_DATE_FORMATTER.format(dt);
      timeET = NY_TIME_FORMATTER.format(dt).replace(/^24:/, "00:").slice(0, 5);
    }
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return null;
  const titleZh = String(raw.titleZh ?? raw.titleEn ?? "").trim();
  const titleEn = String(raw.titleEn ?? titleZh).trim();
  if (!titleZh) return null;
  const countryRaw = String(raw.country ?? "US").toUpperCase();
  const country = (["US", "CN", "EU", "JP", "UK", "TW", "KR"].includes(countryRaw)
    ? countryRaw
    : "US") as CalendarEventItem["country"];
  const curRaw = String(raw.currency ?? "USD").toUpperCase();
  const currency = (["USD", "CNY", "EUR", "JPY", "GBP", "TWD", "KRW"].includes(curRaw)
    ? curRaw
    : "USD") as CalendarEventItem["currency"];
  const impNum = Number(raw.importance ?? 2);
  const importance: 1 | 2 | 3 = impNum >= 3 ? 3 : impNum <= 1 ? 1 : 2;
  const catRaw = String(raw.category ?? "macro");
  const category: CalendarCategory =
    catRaw === "central_bank" ||
    catRaw === "earnings" ||
    catRaw === "supply_chain" ||
    catRaw === "corporate_action" ||
    catRaw === "opex" ||
    catRaw === "market_holiday"
      ? catRaw
      : "macro";
  const outRaw = String(raw.outcome ?? "pending");
  const outcome: CalendarEventItem["outcome"] =
    outRaw === "beat" || outRaw === "miss" || outRaw === "inline" ? outRaw : "pending";
  const tickers = Array.isArray(raw.tickers)
    ? raw.tickers.map((t) => String(t).trim().toUpperCase()).filter(Boolean)
    : ["SPY"];
  const noteZh = String(raw.aiNoteZh ?? raw.aiNoteEn ?? "").trim();
  const noteEn = String(raw.aiNoteEn ?? noteZh).trim();

  return {
    id: String(raw.id ?? `live-cal-${dateStr}-${idx}`),
    bucket: resolveDynamicBucket(dateStr),
    dateStr,
    timeET,
    eventUtc,
    country,
    currency,
    importance,
    category,
    subType: typeof raw.subType === "string" ? raw.subType : undefined,
    dateShiftDays: typeof raw.dateShiftDays === "number" ? raw.dateShiftDays : undefined,
    dateShiftLabel: typeof raw.dateShiftLabel === "string" ? raw.dateShiftLabel : undefined,
    title: {
      "zh-CN": titleZh,
      "zh-TW": titleZh,
      en: titleEn,
      ja: titleEn,
    },
    actual: String(raw.actual ?? "--"),
    forecast: String(raw.forecast ?? "--"),
    previous: String(raw.previous ?? "--"),
    outcome,
    tickers: tickers.length > 0 ? tickers : ["SPY"],
    aiNote: {
      "zh-CN": noteZh || "来自外部实时财经日历源。",
      "zh-TW": noteZh || "來自外部即時財經日曆源。",
      en: noteEn || "Fetched from live external financial calendar.",
      ja: noteEn || "外部リアルタイム経済カレンダーより取得。",
    },
  };
}

const RANGE_LABELS: Record<CalendarRangeTab, Record<AppLanguage, string>> = {
  upcoming_7d: { "zh-CN": "未来 7 天预告", "zh-TW": "未來 7 天預告", en: "Next 7 Days", ja: "今後7日間" },
  today: { "zh-CN": "今日", "zh-TW": "今日", en: "Today", ja: "今日" },
  tomorrow: { "zh-CN": "明日", "zh-TW": "明日", en: "Tomorrow", ja: "明日" },
  upcoming_30d: { "zh-CN": "未来 30 天预告", "zh-TW": "未來 30 天預告", en: "Next 30 Days", ja: "今後30日間" },
  past: { "zh-CN": "已发生回顾", "zh-TW": "已發生回顧", en: "Past Releases", ja: "発表済み" },
};

const CAT_LABELS: Record<CalendarCategory | "all", Record<AppLanguage, string>> = {
  all: { "zh-CN": "全部分类", "zh-TW": "全部分類", en: "All Categories", ja: "全カテゴリ" },
  macro: { "zh-CN": "宏观数据", "zh-TW": "宏觀數據", en: "Macro", ja: "マクロ指標" },
  central_bank: { "zh-CN": "央行政策", "zh-TW": "央行政策", en: "Central Bank", ja: "中央銀行" },
  earnings: { "zh-CN": "核心财报", "zh-TW": "核心財報", en: "Earnings", ja: "決算" },
  corporate_action: { "zh-CN": "除息/拆股", "zh-TW": "除息/拆股", en: "Div / Split", ja: "配当/分割" },
  opex: { "zh-CN": "期权到期/四巫日", "zh-TW": "期權到期/四巫日", en: "OpEx / Witching", ja: "OpEx/SQ" },
  market_holiday: { "zh-CN": "休市/半日市", "zh-TW": "休市/半日市", en: "Holiday / Early", ja: "休場/短縮" },
  supply_chain: { "zh-CN": "产业链事件", "zh-TW": "產業鏈事件", en: "Supply Chain", ja: "サプライチェーン" },
};

const COUNTRY_BADGE: Record<string, string> = {
  US: "🇺🇸 US",
  CN: "🇨🇳 CN",
  EU: "🇪🇺 EU",
  JP: "🇯🇵 JP",
  UK: "🇬🇧 UK",
  TW: "🇹🇼 TW",
  KR: "🇰🇷 KR",
};

export function EventCalendarView({
  language,
  isLight,
  briefings = [],
  watchlistTickers = [],
  onClickTicker,
}: EventCalendarViewProps) {
  const [rangeTab, setRangeTab] = useState<CalendarRangeTab>("upcoming_7d");
  const [country, setCountry] = useState<string>("ALL");
  const [minImportance, setMinImportance] = useState<1 | 2 | 3>(1);
  const [category, setCategory] = useState<CalendarCategory | "all">("all");
  const [query, setQuery] = useState("");
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [showAddForm, setShowAddForm] = useState(false);
  const [draftDate, setDraftDate] = useState(() => formatNyDateOffset(0));
  const [draftTime, setDraftTime] = useState("08:30");
  const [draftTitle, setDraftTitle] = useState("");
  const [draftTickers, setDraftTickers] = useState("SPY, QQQ");
  const [draftCat, setDraftCat] = useState<CalendarCategory>("earnings");
  const [draftImp, setDraftImp] = useState<1 | 2 | 3>(3);

  const initialPersisted = useMemo(() => readPersistedCalendar(), []);
  const [liveEvents, setLiveEvents] = useState<CalendarEventItem[]>(() => initialPersisted?.events ?? []);
  const [liveSources, setLiveSources] = useState<string[]>(() => initialPersisted?.sources ?? []);
  const [liveLoading, setLiveLoading] = useState(false);
  const [liveError, setLiveError] = useState<string | null>(null);

  const watchlistKey = useMemo(
    () =>
      Array.from(new Set(watchlistTickers.map((t) => t.trim().toUpperCase()).filter(Boolean)))
        .slice(0, 30)
        .sort()
        .join(","),
    [watchlistTickers]
  );

  const loadLiveCalendar = useCallback(
    async (forceRefresh = false) => {
      const invoker = getTauriCalendarInvoker();
      if (!invoker) return;
      setLiveLoading(true);
      setLiveError(null);
      try {
        const fromDate = formatNyDateOffset(-2);
        const toDate = formatNyDateOffset(30);
        const wl = watchlistKey ? watchlistKey.split(",") : [];
        const res = await invoker("fetch_live_calendar_events", {
          fromDate,
          toDate,
          watchlist: wl,
          forceRefresh,
        });
        if (res?.ok) {
          const parsed = JSON.parse(res.events_json || "[]") as RawLiveCalendarEvent[];
          const normalized = parsed
            .map((item, idx) => normalizeLiveEvent(item, idx))
            .filter((x): x is CalendarEventItem => x !== null);
          setLiveEvents(normalized);
          const nextSources = Array.isArray(res.sources) ? res.sources : [];
          setLiveSources(nextSources);
          try {
            const { etDate, etMinutes } = getNyClockParts();
            const payload: PersistedCalendarPayload = {
              events: normalized,
              sources: nextSources,
              watchlistKey,
              etDate,
              etMinutes,
              at: Date.now(),
            };
            localStorage.setItem(LIVE_CALENDAR_CACHE_KEY, JSON.stringify(payload));
          } catch {
            // ignore quota
          }
        } else if (res?.error) {
          setLiveError(res.error);
        }
      } catch {
        setLiveError("外部财经日历连接超时，请稍后重试");
      } finally {
        setLiveLoading(false);
      }
    },
    [watchlistKey]
  );

  // 0ms 秒开：已有今日有效本地缓存时不重复拉取；跨日 / ET 07:30 盘前 / 自选变动 / 超 6h 自动静默更新
  useEffect(() => {
    const { needed, dailyRollover } = calendarNeedsAutoRefresh(readPersistedCalendar(), watchlistKey);
    if (needed) {
      void loadLiveCalendar(dailyRollover);
    }
    const timer = window.setInterval(() => {
      const check = calendarNeedsAutoRefresh(readPersistedCalendar(), watchlistKey);
      if (check.needed) {
        void loadLiveCalendar(check.dailyRollover);
      }
    }, 5 * 60 * 1000);
    return () => window.clearInterval(timer);
  }, [loadLiveCalendar, watchlistKey]);

  const [customEvents, setCustomEvents] = useState<CalendarEventItem[]>(() => {
    try {
      const raw = localStorage.getItem(CUSTOM_CALENDAR_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as CalendarEventItem[];
        if (Array.isArray(parsed)) return parsed;
      }
    } catch {
      // ignore
    }
    return [];
  });

  useEffect(() => {
    try {
      localStorage.setItem(CUSTOM_CALENDAR_KEY, JSON.stringify(customEvents));
    } catch {
      // ignore
    }
  }, [customEvents]);

  const handleAddCustomEvent = (e: React.FormEvent) => {
    e.preventDefault();
    const cleanTitle = draftTitle.trim();
    if (!cleanTitle) return;
    const syms = draftTickers
      .split(/[,，\s]+/)
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);
    const dateStr = draftDate || formatNyDateOffset(0);
    const item: CalendarEventItem = {
      id: `custom-${Date.now()}`,
      bucket: resolveDynamicBucket(dateStr),
      dateStr,
      timeET: draftTime || "09:30",
      country: "US",
      currency: "USD",
      importance: draftImp,
      category: draftCat,
      title: {
        "zh-CN": cleanTitle,
        "zh-TW": cleanTitle,
        en: cleanTitle,
        ja: cleanTitle,
      },
      actual: "--",
      forecast: "--",
      previous: "--",
      outcome: "pending",
      tickers: syms.length > 0 ? syms : ["SPY"],
      aiNote: {
        "zh-CN": "用户自定义重要日程（已本地持久化，并自动按美东日期动态归桶）。",
        "zh-TW": "用戶自訂重要日程（已本地持久化，並自動按美東日期動態歸桶）。",
        en: "User-defined custom event (persisted locally and bucketed dynamically by ET date).",
        ja: "ユーザー定義イベント（ローカル保存・米国東部時間日付で自動分類）。",
      },
    };
    setCustomEvents((prev) => [item, ...prev]);
    setDraftTitle("");
    setShowAddForm(false);
    setExpandedId(item.id);
  };

  const handleDeleteCustomEvent = (id: string) => {
    setCustomEvents((prev) => prev.filter((x) => x.id !== id));
  };

  const mergedEvents = useMemo(() => {
    // 彻底移除静态假模板：仅合并用户自建日程 + 真实外部实时日历（Finnhub 财报 + 全球宏观）+ S1 级实时核验情报
    const anchoredCustom = customEvents.map((ev) => ({
      ...ev,
      bucket: resolveDynamicBucket(ev.dateStr),
    }));
    const anchoredLive = liveEvents.map((ev) => ({
      ...ev,
      bucket: resolveDynamicBucket(ev.dateStr),
    }));
    const liveFromBriefings: CalendarEventItem[] = briefings
      .filter((b) => b.tier === "S1" && b.verified)
      .slice(0, 6)
      .map((b) => {
        const rawDt =
          typeof b.timestamp === "number" && Number.isFinite(b.timestamp) && b.timestamp > 0
            ? new Date(b.timestamp)
            : new Date();
        const dt = Number.isFinite(rawDt.getTime()) ? rawDt : new Date();
        const dateStr = new Intl.DateTimeFormat("en-CA", {
          timeZone: "America/New_York",
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
        }).format(dt);
        const timeET = new Intl.DateTimeFormat("en-US", {
          timeZone: "America/New_York",
          hour: "2-digit",
          minute: "2-digit",
          hourCycle: "h23",
        })
          .format(dt)
          .replace(/^24:/, "00:");
        const mappedCat: CalendarCategory =
          b.intelCategory === "美联储动态"
            ? "central_bank"
            : b.intelCategory === "公司财报"
              ? "earnings"
              : b.intelCategory === "重要经济数据"
                ? "macro"
                : "supply_chain";
        return {
          id: `live-br-${b.id}`,
          bucket: resolveDynamicBucket(dateStr),
          dateStr,
          timeET,
          country: "US",
          currency: "USD",
          importance: 3,
          category: mappedCat,
          title: {
            "zh-CN": `[重大催化] ${b.title}`,
            "zh-TW": `[重大催化] ${b.title}`,
            en: `[S1 Catalyst] ${b.title}`,
            ja: `[速報] ${b.title}`,
          },
          actual: "已核验",
          forecast: b.pricing_state,
          previous: "--",
          outcome: "beat",
          tickers: b.tickers.length > 0 ? b.tickers : ["SPY"],
          aiNote: {
            "zh-CN": b.summary,
            "zh-TW": b.summary,
            en: b.summary,
            ja: b.summary,
          },
        };
      });
    return [...anchoredCustom, ...anchoredLive, ...liveFromBriefings];
  }, [customEvents, liveEvents, briefings]);

  // 每 60s 驱动一次美东时钟刷新，避免渲染内直接调用 Date.now() 击穿 useMemo 并保证倒计时实时跳动
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, []);
  const todayNy = useMemo(() => {
    void nowMs;
    return formatNyDateOffset(0);
  }, [nowMs]);
  const tomorrowNy = useMemo(() => {
    void nowMs;
    return formatNyDateOffset(1);
  }, [nowMs]);
  const plus7Ny = useMemo(() => {
    void nowMs;
    return formatNyDateOffset(7);
  }, [nowMs]);
  const plus30Ny = useMemo(() => {
    void nowMs;
    return formatNyDateOffset(30);
  }, [nowMs]);
  const nowNyHHmm = useMemo(() => {
    void nowMs;
    return getNowNyHHmm();
  }, [nowMs]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = mergedEvents.filter((ev) => {
      const upcoming = isEventUpcoming(ev, nowMs, todayNy, nowNyHHmm);
      if (rangeTab === "upcoming_7d") {
        if (!upcoming || ev.dateStr > plus7Ny) return false;
      } else if (rangeTab === "upcoming_30d") {
        if (!upcoming || ev.dateStr > plus30Ny) return false;
      } else if (rangeTab === "today") {
        if (ev.dateStr !== todayNy) return false;
      } else if (rangeTab === "tomorrow") {
        if (ev.dateStr !== tomorrowNy) return false;
      } else if (rangeTab === "past") {
        if (upcoming) return false;
      }
      if (country !== "ALL" && ev.country !== country) return false;
      if (ev.importance < minImportance) return false;
      if (category !== "all" && ev.category !== category) return false;
      if (q) {
        const title = ev.title[language].toLowerCase();
        const tickerHit = ev.tickers.some((t) => t.toLowerCase().includes(q));
        if (!title.includes(q) && !tickerHit) return false;
      }
      return true;
    });
    // 未来预告按时间由近到远排列；已发生回顾按最新公布倒序排列
    list.sort((a, b) => {
      const keyA = `${a.dateStr} ${a.timeET}`;
      const keyB = `${b.dateStr} ${b.timeET}`;
      return rangeTab === "past" ? keyB.localeCompare(keyA) : keyA.localeCompare(keyB);
    });
    return list;
  }, [mergedEvents, rangeTab, country, minImportance, category, query, language, nowMs, todayNy, tomorrowNy, plus7Ny, plus30Ny, nowNyHHmm]);

  const titleText =
    language === "en"
      ? "Global Financial & Economic Calendar"
      : language === "ja"
      ? "世界経済・イベントカレンダー"
      : language === "zh-TW"
      ? "全球財經與產業鏈事件日曆"
      : "全球财经与产业链事件日历";

  const headers =
    language === "en"
      ? {
          time: "Time (ET)",
          cur: "Region / Cur",
          imp: "Imp.",
          event: "Event",
          actual: "Actual",
          forecast: "Forecast",
          prev: "Previous",
          assets: "Related Assets",
        }
      : language === "ja"
      ? {
          time: "時刻 (ET)",
          cur: "地域 / 通貨",
          imp: "重要度",
          event: "イベント",
          actual: "結果",
          forecast: "予想",
          prev: "前回",
          assets: "関連銘柄",
        }
      : {
          time: "时间 (ET)",
          cur: "地区 / 币种",
          imp: "重要性",
          event: "财经事件 / 指标",
          actual: "今值",
          forecast: "预期",
          prev: "前值",
          assets: "关联标的",
        };

  return (
    <div className="h-full flex flex-col gap-3.5 overflow-hidden">
      {/* Header + Date Bucket Bar */}
      <div className="nexus-panel rounded-xl p-4 flex flex-wrap items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-2.5">
          <CalendarDays className="w-5 h-5 text-[#00D9FF]" />
          <div>
            <h2 className="text-sm font-bold text-[#00D9FF] tracking-wider">{titleText}</h2>
            <p className="text-[11px] font-mono text-[#8295A8]">
              {liveLoading
                ? language === "en"
                  ? "Syncing live calendar feeds..."
                  : "正在同步实时外部财经与财报日历..."
                : liveError
                ? liveError
                : liveSources.length > 0
                ? `${liveSources.join(" · ")} (${liveEvents.length})`
                : language === "en"
                ? "Macro releases · Central bank · Real-time earnings"
                : "全球实时宏观 · 央行决议 · 美股真实财报"}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <div className="flex items-center gap-1 bg-[#050B14]/80 p-1 rounded-lg border border-[#00D9FF]/20">
            {(["upcoming_7d", "today", "tomorrow", "upcoming_30d", "past"] as const).map((tabKey) => (
              <button
                key={tabKey}
                onClick={() => setRangeTab(tabKey)}
                className={`px-3 py-1 rounded text-xs font-mono transition cursor-pointer ${
                  rangeTab === tabKey
                    ? "bg-[#00D9FF]/20 text-[#00D9FF] border border-[#00D9FF]/40 font-semibold"
                    : "text-[#8295A8] hover:text-[#D7E2EC]"
                }`}
              >
                {RANGE_LABELS[tabKey][language]}
              </button>
            ))}
          </div>
          <button
            type="button"
            disabled={liveLoading}
            onClick={() => void loadLiveCalendar(true)}
            className="px-2.5 py-1.5 rounded-lg border border-[#00D9FF]/30 hover:border-[#00D9FF]/60 text-[#9FB8CC] hover:text-[#00D9FF] text-xs font-mono flex items-center gap-1 cursor-pointer disabled:opacity-50"
            title={language === "en" ? "Refresh Live Calendar" : "立即刷新实时日历"}
          >
            <RefreshCw className={`w-3.5 h-3.5 ${liveLoading ? "animate-spin" : ""}`} />
            {language === "en" ? "Refresh" : "刷新"}
          </button>
          <button
            type="button"
            onClick={() => setShowAddForm((v) => !v)}
            className="px-3 py-1.5 rounded-lg bg-[#00D9FF]/20 hover:bg-[#00D9FF]/30 border border-[#00D9FF]/50 text-[#00D9FF] text-xs font-mono font-bold flex items-center gap-1 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            {language === "en" ? "Add Event" : language === "ja" ? "予定追加" : "新增日程"}
          </button>
        </div>
      </div>

      {showAddForm ? (
        <form
          onSubmit={handleAddCustomEvent}
          className="nexus-panel rounded-xl px-4 py-3 flex flex-wrap items-center gap-2 shrink-0 border border-[#00D9FF]/40"
        >
          <input
            type="date"
            value={draftDate}
            onChange={(e) => setDraftDate(e.target.value)}
            className="px-2 py-1 rounded bg-[#050B14] border border-slate-700 text-xs font-mono text-[#D7E2EC]"
          />
          <input
            type="time"
            value={draftTime}
            onChange={(e) => setDraftTime(e.target.value)}
            className="px-2 py-1 rounded bg-[#050B14] border border-slate-700 text-xs font-mono text-[#D7E2EC]"
          />
          <select
            value={draftCat}
            onChange={(e) => setDraftCat(e.target.value as CalendarCategory)}
            className="px-2 py-1 rounded bg-[#050B14] border border-slate-700 text-xs font-mono text-[#D7E2EC]"
          >
            {(["earnings", "macro", "central_bank", "corporate_action", "opex", "market_holiday", "supply_chain"] as const).map((c) => (
              <option key={c} value={c}>
                {CAT_LABELS[c][language]}
              </option>
            ))}
          </select>
          <select
            value={draftImp}
            onChange={(e) => setDraftImp(Number(e.target.value) as 1 | 2 | 3)}
            className="px-2 py-1 rounded bg-[#050B14] border border-slate-700 text-xs font-mono text-[#FFB547]"
          >
            <option value={3}>★★★</option>
            <option value={2}>★★</option>
            <option value={1}>★</option>
          </select>
          <input
            value={draftTitle}
            onChange={(e) => setDraftTitle(e.target.value)}
            placeholder={language === "en" ? "Event title (e.g. NVDA GTC Keynote)..." : "事件标题（如 NVDA GTC 发布会 / 美联储纪要）..."}
            className="flex-1 min-w-[200px] px-2.5 py-1 rounded bg-[#050B14] border border-slate-700 text-xs text-[#D7E2EC]"
          />
          <input
            value={draftTickers}
            onChange={(e) => setDraftTickers(e.target.value)}
            placeholder="NVDA, TSM"
            className="w-32 px-2 py-1 rounded bg-[#050B14] border border-slate-700 text-xs font-mono text-[#D7E2EC]"
          />
          <button
            type="submit"
            disabled={!draftTitle.trim()}
            className="px-3 py-1 rounded bg-emerald-500/20 border border-emerald-400/50 text-emerald-300 text-xs font-mono font-bold disabled:opacity-40 cursor-pointer"
          >
            {language === "en" ? "Save" : "保存"}
          </button>
        </form>
      ) : null}

      {/* Filter Bar */}
      <div className="nexus-panel rounded-xl px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 shrink-0">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-mono text-[#8295A8] flex items-center gap-1">
            <Filter className="w-3.5 h-3.5 text-[#00D9FF]" />
          </span>

          {/* Country */}
          <select
            value={country}
            onChange={(e) => setCountry(e.target.value)}
            className="px-2.5 py-1 rounded-lg bg-[#050B14] border border-slate-700 text-xs font-mono text-[#D7E2EC] outline-none"
          >
            <option value="ALL">
              {language === "en" ? "All Regions" : language === "ja" ? "全地域" : "全部地区"}
            </option>
            {["US", "CN", "EU", "UK", "JP", "KR", "TW"].map((c) => (
              <option key={c} value={c}>
                {COUNTRY_BADGE[c]}
              </option>
            ))}
          </select>

          {/* Category */}
          <select
            value={category}
            onChange={(e) => setCategory(e.target.value as CalendarCategory | "all")}
            className="px-2.5 py-1 rounded-lg bg-[#050B14] border border-slate-700 text-xs font-mono text-[#D7E2EC] outline-none"
          >
            {(["all", "macro", "central_bank", "earnings", "corporate_action", "opex", "market_holiday", "supply_chain"] as const).map((c) => (
              <option key={c} value={c}>
                {CAT_LABELS[c][language]}
              </option>
            ))}
          </select>

          {/* Importance Stars */}
          <div className="flex items-center gap-1 bg-[#050B14] border border-slate-700 rounded-lg px-2 py-1">
            {([1, 2, 3] as const).map((lvl) => (
              <button
                key={lvl}
                onClick={() => setMinImportance(lvl)}
                className={`px-1.5 py-0.5 rounded text-[11px] font-mono flex items-center gap-0.5 transition ${
                  minImportance === lvl
                    ? "bg-[#FFB547]/20 text-[#FFB547] border border-[#FFB547]/40"
                    : "text-[#8295A8] hover:text-[#D7E2EC]"
                }`}
              >
                {lvl === 1 ? "★+" : lvl === 2 ? "★★+" : "★★★"}
              </button>
            ))}
          </div>
        </div>

        {/* Search */}
        <div className="relative w-64">
          <Search className="w-3.5 h-3.5 text-[#8295A8] absolute left-2.5 top-1/2 -translate-y-1/2" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={
              language === "en"
                ? "Filter event or ticker..."
                : language === "ja"
                ? "イベント・銘柄検索..."
                : "筛选事件或股票代码..."
            }
            className="w-full pl-8 pr-3 py-1 rounded-lg bg-[#050B14] border border-slate-700 focus:border-[#00D9FF] text-xs font-mono text-[#D7E2EC] outline-none"
          />
        </div>
      </div>

      {/* Investing.com Style Table */}
      <div className="nexus-panel rounded-xl flex-1 overflow-auto">
        <table className="w-full text-left border-collapse">
          <thead
            className={`sticky top-0 z-10 text-[11px] font-mono border-b ${
              isLight
                ? "bg-slate-100/95 border-slate-200 text-slate-600"
                : "bg-[#07111F]/95 border-[#00D9FF]/20 text-[#8295A8]"
            }`}
          >
            <tr>
              <th className="py-2.5 px-3 w-8"></th>
              <th className="py-2.5 px-3 whitespace-nowrap">{headers.time}</th>
              <th className="py-2.5 px-3 whitespace-nowrap">{headers.cur}</th>
              <th className="py-2.5 px-3 whitespace-nowrap">{headers.imp}</th>
              <th className="py-2.5 px-3">{headers.event}</th>
              <th className="py-2.5 px-3 text-right whitespace-nowrap">{headers.actual}</th>
              <th className="py-2.5 px-3 text-right whitespace-nowrap">{headers.forecast}</th>
              <th className="py-2.5 px-3 text-right whitespace-nowrap">{headers.prev}</th>
              <th className="py-2.5 px-3 whitespace-nowrap">{headers.assets}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-800/40 text-xs">
            {filtered.length === 0 ? (
              <tr>
                <td colSpan={9} className="py-10 text-center text-xs font-mono text-[#8295A8]">
                  {language === "en" ? "No calendar events match the current filters." : "当前筛选条件下暂无日历事件。"}
                </td>
              </tr>
            ) : null}
            {filtered.map((ev) => {
              const isExpanded = expandedId === ev.id;
              const actualColor =
                ev.outcome === "beat"
                  ? "text-[#00E5A8] font-bold"
                  : ev.outcome === "miss"
                  ? "text-[#FF526B] font-bold"
                  : "text-[#8295A8]";
              return (
                <Fragment key={ev.id}>
                  <tr
                    onClick={() => setExpandedId(isExpanded ? null : ev.id)}
                    className={`cursor-pointer transition ${
                      isLight ? "hover:bg-sky-50/70" : "hover:bg-[#0E1E33]/80"
                    }`}
                  >
                    <td className="py-2.5 px-3 text-[#8295A8]">
                      {isExpanded ? (
                        <ChevronDown className="w-3.5 h-3.5 text-[#00D9FF]" />
                      ) : (
                        <ChevronRight className="w-3.5 h-3.5" />
                      )}
                    </td>
                    <td className="py-2.5 px-3 font-mono whitespace-nowrap">
                      {(() => {
                        const cd = formatCountdownBadge(ev, nowMs, todayNy, tomorrowNy, language);
                        return (
                          <>
                            <div className="flex items-center gap-1.5">
                              <span className="text-[#D7E2EC] font-semibold">{ev.timeET}</span>
                              <span
                                className={`px-1.5 py-0.2 rounded text-[10px] border ${
                                  !cd.upcoming
                                    ? "bg-slate-800/60 border-slate-700 text-slate-400"
                                    : cd.urgent
                                    ? "bg-amber-500/15 border-amber-400/50 text-amber-300 font-semibold"
                                    : "bg-cyan-500/12 border-cyan-400/40 text-cyan-300"
                                }`}
                              >
                                {cd.text}
                              </span>
                            </div>
                            <div className="text-[10px] text-[#8295A8]">{ev.dateStr}</div>
                          </>
                        );
                      })()}
                    </td>
                    <td className="py-2.5 px-3 font-mono whitespace-nowrap">
                      <span className="px-2 py-0.5 rounded bg-[#050B14]/70 border border-slate-700/70 text-[11px]">
                        {COUNTRY_BADGE[ev.country]} · {ev.currency}
                      </span>
                    </td>
                    <td className="py-2.5 px-3 whitespace-nowrap">
                      <div className="flex items-center gap-0.5">
                        {[1, 2, 3].map((i) => (
                          <Star
                            key={i}
                            className={`w-3.5 h-3.5 ${
                              i <= ev.importance
                                ? "text-[#FFB547] fill-[#FFB547]"
                                : "text-slate-600"
                            }`}
                          />
                        ))}
                      </div>
                    </td>
                    <td className="py-2.5 px-3 font-medium text-[#D7E2EC]">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center flex-wrap gap-1.5">
                          <span>{ev.title[language]}</span>
                          {ev.dateShiftLabel && (
                            <span
                              className={`px-1.5 py-0.5 rounded text-[10px] font-mono border font-semibold ${
                                (ev.dateShiftDays ?? 0) < 0
                                  ? "bg-emerald-500/15 border-emerald-400/45 text-emerald-300"
                                  : "bg-rose-500/15 border-rose-400/50 text-rose-300"
                              }`}
                            >
                              {ev.dateShiftLabel}
                            </span>
                          )}
                          {ev.category === "opex" && (
                            <span className="px-1.5 py-0.5 rounded text-[10px] font-mono bg-violet-500/15 border border-violet-400/45 text-violet-300">
                              {ev.subType === "quad_witching" ? "四巫日 · Gamma" : "月度 OpEx"}
                            </span>
                          )}
                          {ev.category === "corporate_action" && (
                            <span className="px-1.5 py-0.5 rounded text-[10px] font-mono bg-amber-500/15 border border-amber-400/45 text-amber-300">
                              {ev.subType === "stock_split" ? "拆股" : "除息"}
                            </span>
                          )}
                          {ev.category === "market_holiday" && (
                            <span className="px-1.5 py-0.5 rounded text-[10px] font-mono bg-slate-700/60 border border-slate-500/45 text-slate-300">
                              {ev.subType === "early_close" ? "13:00 半日市" : "美股休市"}
                            </span>
                          )}
                        </div>
                        {ev.id.startsWith("custom-") ? (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleDeleteCustomEvent(ev.id);
                            }}
                            className="p-1 rounded text-rose-400 hover:bg-rose-500/15 cursor-pointer shrink-0"
                            title={language === "en" ? "Delete custom event" : "删除自定义日程"}
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        ) : null}
                      </div>
                    </td>
                    <td className={`py-2.5 px-3 text-right font-mono tabular-nums ${actualColor}`}>
                      {ev.actual}
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums text-[#8295A8]">
                      {ev.forecast}
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums text-[#8295A8]">
                      {ev.previous}
                    </td>
                    <td
                      className="py-2.5 px-3 whitespace-nowrap"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <div className="flex flex-wrap gap-1">
                        {ev.tickers.map((tk) => (
                          <button
                            key={tk}
                            onClick={() => onClickTicker(tk)}
                            className="px-1.5 py-0.5 rounded text-[10px] font-mono bg-[#00D9FF]/12 text-[#00D9FF] border border-[#00D9FF]/30 hover:bg-[#00D9FF]/25"
                          >
                            ${tk}
                          </button>
                        ))}
                      </div>
                    </td>
                  </tr>
                  {isExpanded && (
                    <tr
                      key={`${ev.id}-detail`}
                      className={isLight ? "bg-sky-50/50" : "bg-[#071324]/90"}
                    >
                      <td colSpan={9} className="px-6 py-3">
                        <div className="flex items-start gap-2 text-xs">
                          <Sparkles className="w-4 h-4 text-[#9575FF] shrink-0 mt-0.5" />
                          <div className="space-y-1">
                            <div className="font-mono text-[11px] font-bold text-[#9575FF]">
                              {language === "en"
                                ? "FCOS AI Impact Assessment"
                                : language === "ja"
                                ? "FCOS AI 市場インパクト分析"
                                : "FCOS AI 影响评估与交易传导"}
                            </div>
                            <p className="text-[#D7E2EC] leading-relaxed">{ev.aiNote[language]}</p>
                          </div>
                        </div>
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
