import {
  fetchQtsWatchlistSymbols,
  getMarketCatalog,
  getMarketIngestJob,
  getMarketSyncConfig,
  MarketIngestJobInfo,
  startMarketIngest,
  updateMarketSyncConfig,
} from "./qtsBridge";

const CN_ALIAS_TO_TICKER: readonly [string, string][] = [
  ["苹果", "AAPL"],
  ["apple", "AAPL"],
  ["英伟达", "NVDA"],
  ["辉达", "NVDA"],
  ["nvidia", "NVDA"],
  ["台积电", "TSM"],
  ["tsmc", "TSM"],
  ["微软", "MSFT"],
  ["microsoft", "MSFT"],
  ["谷歌", "GOOGL"],
  ["google", "GOOGL"],
  ["字母表", "GOOGL"],
  ["亚马逊", "AMZN"],
  ["amazon", "AMZN"],
  ["特斯拉", "TSLA"],
  ["tesla", "TSLA"],
  ["脸书", "META"],
  ["meta", "META"],
  ["超微", "AMD"],
  ["博通", "AVGO"],
  ["美光", "MU"],
  ["阿斯麦", "ASML"],
  ["维斯特拉", "VST"],
  ["伊顿", "ETN"],
  ["维谛", "VRT"],
  ["标普500", "SPY"],
  ["标普", "SPY"],
  ["纳斯达克", "QQQ"],
  ["纳指", "QQQ"],
  ["罗素", "IWM"],
  ["半导体etf", "SMH"],
  ["半导体", "SMH"],
  ["美债", "IEF"],
  ["国债", "IEF"],
  ["长债", "TLT"],
  ["黄金", "GLD"],
  ["原油", "USO"],
  ["道琼斯", "DIA"],
];

const IGNORE_TOKENS = new Set([
  "CLI", "API", "AI", "ETF", "QTS", "FCOS", "DATA", "BARS", "SYNC", "AUTO",
  "EST", "EDT", "UTC", "ET", "MIN", "DAY", "DAYS", "YEAR", "YEARS", "YR", "YRS",
  "USD", "NYSE", "NASDAQ", "IBKR", "YAHOO", "POLYGON", "DAILY", "WEEK", "WEEKLY",
  "MONTH", "HOUR", "HOURLY", "MINUTE", "FETCH", "PULL", "LOAD", "GET", "SET",
  "SHOW", "CHECK", "VIEW", "LIST", "OPEN", "LAKE", "MARKET", "STOCK", "PRICE",
  "CHART", "KLINE", "HIST", "PAST", "LAST", "FROM", "WITH", "FOR", "THE", "AND",
  "ALL", "MAX", "NEW", "NOW", "RUN", "ADD", "DEL", "UPDATE", "DOWNLOAD", "IMPORT",
  "OF", "IN", "ON", "TO", "AT", "BY", "OR", "AS", "IS", "BE", "DO", "MY", "OUR",
  "YOUR", "THIS", "THAT", "WHAT", "HOW", "PLEASE", "PLS", "CATALOG", "STATUS",
]);

function extractSymbols(text: string): string[] {
  const low = text.toLowerCase();
  const found = new Set<string>();
  for (const [alias, sym] of CN_ALIAS_TO_TICKER) {
    if (low.includes(alias)) {
      found.add(sym);
    }
  }
  // 显式 $TICKER 优先提取
  const explicitMatches = text.match(/\$([A-Za-z]{1,5}(?:\.[A-Za-z])?)\b/g) ?? [];
  for (const m of explicitMatches) {
    const tk = m.slice(1).toUpperCase();
    if (!IGNORE_TOKENS.has(tk)) found.add(tk);
  }
  // 普通英文词仅在原文本中为全大写代码（或非常见停用词）时识别，避免把 daily/fetch/open 等误当代码
  const rawWords = text.match(/\b[A-Za-z]{2,5}\b/g) ?? [];
  for (const w of rawWords) {
    const tk = w.toUpperCase();
    if (IGNORE_TOKENS.has(tk)) continue;
    if (w === tk) {
      found.add(tk);
    }
  }
  return Array.from(found);
}

function parseInterval(text: string): {
  interval: "1m" | "5m" | "15m" | "1h" | "1d";
  note?: string;
} {
  const low = text.toLowerCase();
  if (low.includes("15分钟") || low.includes("15m")) return { interval: "15m" };
  if (low.includes("5分钟") || low.includes("5m")) return { interval: "5m" };
  if (low.includes("小时线") || low.includes("1小时") || low.includes("60分钟") || low.includes("1h")) {
    return { interval: "1h" };
  }
  if (low.includes("1分钟") || low.includes("分钟线") || low.includes("1m") || low.includes("minute")) {
    return { interval: "1m" };
  }
  if (low.includes("年线") || low.includes("月线") || low.includes("周线")) {
    return {
      interval: "1d",
      note: "（周/月/年线由 DuckDB 基于复权日线实时严格防前视聚合，已自动拉取底层日线 1d）",
    };
  }
  return { interval: "1d" };
}

function parseYears(text: string): number | undefined {
  const m = text.match(/(\d{1,2})\s*年/);
  if (m) {
    const n = Number.parseInt(m[1], 10);
    if (Number.isFinite(n) && n >= 1 && n <= 40) return n;
  }
  const mEn = text.match(/(\d{1,2})\s*(?:y|yr|yrs|year|years)\b/i);
  if (mEn) {
    const n = Number.parseInt(mEn[1], 10);
    if (Number.isFinite(n) && n >= 1 && n <= 40) return n;
  }
  if (text.includes("全部历史") || text.includes("全历史") || text.toLowerCase().includes("max")) {
    return 30;
  }
  return undefined;
}

export function formatEtToBeijingHint(hhmm: string, language: string = "zh-CN"): string {
  const m = hhmm.match(/^(\d{2}):(\d{2})$/);
  if (!m) return "";
  const h = Number.parseInt(m[1], 10);
  const min = m[2];
  const dstH = (h + 12) % 24;
  const stdH = (h + 13) % 24;
  const isEn = language === "en";
  if (isEn) {
    const dstNext = h + 12 >= 24 ? "+1d " : "";
    const stdNext = h + 13 >= 24 ? "+1d " : "";
    return `DST ${dstNext}${String(dstH).padStart(2, "0")}:${min} / STD ${stdNext}${String(stdH).padStart(2, "0")}:${min} BJT`;
  }
  const dstNext = h + 12 >= 24 ? "次日 " : "当日 ";
  const stdNext = h + 13 >= 24 ? "次日 " : "当日 ";
  return `夏令时 ${dstNext}${String(dstH).padStart(2, "0")}:${min} / 冬令时 ${stdNext}${String(stdH).padStart(2, "0")}:${min} 北京时间`;
}

async function pollJobToFinish(jobId: string, maxWaitMs = 45000): Promise<MarketIngestJobInfo | null> {
  const deadline = Date.now() + maxWaitMs;
  let last: MarketIngestJobInfo | null = null;
  while (Date.now() < deadline) {
    const res = await getMarketIngestJob(jobId);
    if (!res.ok) break;
    last = res.data;
    if (last.status === "DONE" || last.status === "FAILED") {
      return last;
    }
    await new Promise((r) => setTimeout(r, 1200));
  }
  return last;
}

export interface MarketChatCommandResult {
  handled: boolean;
  reply: string;
}

/**
 * 拦截并执行自然语言历史行情指令（供悬浮 AI 终端与 AI 投研工作台共用）。
 * 绝不执行任意命令，所有操作均走受控、写审计的 QTS /v1/market/* 接口。
 */
export async function tryExecuteMarketChatCommand(rawText: string): Promise<MarketChatCommandResult> {
  const text = rawText.trim();
  const low = text.toLowerCase();

  // 1. 查看本地历史行情库目录
  const isCatalogQuery =
    ((text.includes("行情库") || text.includes("数据湖") || text.includes("历史数据")) &&
      (text.includes("查看") ||
        text.includes("有哪些") ||
        text.includes("目录") ||
        text.includes("状态") ||
        text.includes("查一下") ||
        low.includes("catalog"))) ||
    /\b(show\s+market\s+lake|market\s+catalog|lake\s+status|check\s+data\s+lake)\b/.test(low);
  if (isCatalogQuery && !text.includes("下载") && !text.includes("拉取") && !text.includes("更新")) {
    const [catRes, cfgRes] = await Promise.all([getMarketCatalog(), getMarketSyncConfig()]);
    if (!catRes.ok) {
      return {
        handled: true,
        reply: `无法连接 QTS 历史行情库（${catRes.error}）。请先在「系统治理」确认 QTS apid (:8730) 已托管启动。`,
      };
    }
    const cat = catRes.data;
    const cfg = cfgRes.ok ? cfgRes.data : null;
    const dsLines =
      cat.datasets.length > 0
        ? cat.datasets
            .map(
              (d) =>
                `- ${d.dataset} (${d.interval}${d.derived_intervals.length ? ` → 动态派生 ${d.derived_intervals.join("/")}` : ""})：${d.symbols.length} 只标的，${d.total_rows} 根 K 线，区间 ${d.start_day ?? "—"} ~ ${d.end_day ?? "—"}`
            )
            .join("\n")
        : "- 当前数据湖暂无已落盘的历史 K 线（可直接说「下载苹果近 5 年日线」立即测试入湖）";
    const schedLine = cfg
      ? `\n每日自动更新：${cfg.enabled ? "已开启" : "已暂停"} · 主更新 ${cfg.primary_time_et} ET（${formatEtToBeijingHint(cfg.primary_time_et)}）· 盘前补漏 ${cfg.premarket_check_et} ET · 默认跨度 日线/年线 ${cfg.daily_years} 年 / 分钟线 ${cfg.minute_years} 年`
      : "";
    return {
      handled: true,
      reply: `📊 本地 Parquet + DuckDB 历史行情数据湖状态：\n标的列表（${cat.symbols.length}）：${cat.symbols.join(", ") || "空"}\n${dsLines}${schedLine}`,
    };
  }

  // 2. 调整每日自动更新时间或默认年限
  const isConfigCmd =
    (text.includes("更新时间") ||
      text.includes("自动更新") ||
      text.includes("默认") ||
      text.includes("补漏")) &&
    (text.includes("行情") ||
      text.includes("历史数据") ||
      text.includes("分钟线") ||
      text.includes("日线") ||
      text.includes("年线"));
  if (isConfigCmd && !text.includes("下载") && !text.includes("拉取")) {
    const patch: Record<string, unknown> = {};
    const timeMatch = text.match(/\b([01]?\d|2[0-3]):([0-5]\d)\b/);
    if (timeMatch) {
      const hhmm = `${timeMatch[1].padStart(2, "0")}:${timeMatch[2]}`;
      if (text.includes("盘前")) {
        patch.premarket_check_et = hhmm;
      } else {
        patch.primary_time_et = hhmm;
      }
    }
    if (text.includes("开启") || text.includes("打开") || text.includes("启用")) {
      patch.enabled = true;
    } else if (text.includes("关闭") || text.includes("暂停") || text.includes("停止")) {
      patch.enabled = false;
    }
    const yrs = parseYears(text);
    if (yrs !== undefined) {
      if (text.includes("分钟")) {
        patch.minute_years = Math.min(10, yrs);
      } else {
        patch.daily_years = Math.min(40, yrs);
      }
    }
    if (Object.keys(patch).length > 0) {
      const upd = await updateMarketSyncConfig(patch);
      if (!upd.ok) {
        return { handled: true, reply: `更新每日行情调度配置失败：${upd.error}` };
      }
      const c = upd.data;
      return {
        handled: true,
        reply: `✓ 已保存历史行情每日自动更新配置：\n- 自动更新：${c.enabled ? "已开启" : "已关闭"}（范围：${c.auto_sync_scope}）\n- 主更新窗口：${c.primary_time_et} ET（${formatEtToBeijingHint(c.primary_time_et)}）\n- 盘前补漏窗口：${c.premarket_check_et} ET · 开机自动补缺：${c.catchup_on_boot ? "开启" : "关闭"}\n- 回测默认跨度：日线/年线 ${c.daily_years} 年，分钟线 ${c.minute_years} 年`,
      };
    }
  }

  // 3. 对话式下载 / 拉取 / 补全历史行情数据
  const isDownloadIntent =
    (text.includes("下载") ||
      text.includes("拉取") ||
      text.includes("补全") ||
      text.includes("导入") ||
      text.includes("更新") ||
      low.includes("download") ||
      low.includes("fetch")) &&
    (text.includes("历史数据") ||
      text.includes("历史行情") ||
      text.includes("行情数据") ||
      text.includes("日线") ||
      text.includes("年线") ||
      text.includes("月线") ||
      text.includes("周线") ||
      text.includes("分钟线") ||
      text.includes("小时线") ||
      text.includes("k线") ||
      low.includes("k线") ||
      low.includes("bars"));

  if (!isDownloadIntent) {
    return { handled: false, reply: "" };
  }

  let symbols = extractSymbols(text);
  if (symbols.length === 0 && (text.includes("自选") || text.includes("全部"))) {
    symbols = await fetchQtsWatchlistSymbols();
    if (symbols.length === 0) {
      symbols = ["SPY", "QQQ", "AAPL", "NVDA", "TSM"];
    }
  }
  if (symbols.length === 0) {
    return {
      handled: true,
      reply:
        "已识别为历史行情下载指令，但未检测到具体标的。请说明公司名或代码，例如：「下载苹果近 5 年日线数据」或「下载 NVDA、SPY 的 5 分钟线」。",
    };
  }

  const { interval, note } = parseInterval(text);
  const years = parseYears(text);
  const provider: "ibkr" | "yahoo" | "polygon" = low.includes("polygon")
    ? "polygon"
    : low.includes("yahoo")
    ? "yahoo"
    : "ibkr";

  const started = await startMarketIngest({
    symbols,
    interval,
    years,
    provider,
    trigger: "chat",
  });
  if (!started.ok) {
    return {
      handled: true,
      reply: `启动历史行情下载失败：${started.error}（请确认 QTS apid :8730 已运行且 DPAPI 托管已就绪）。`,
    };
  }

  const finalJob = (await pollJobToFinish(started.data.job_id, 45000)) ?? started.data;
  const warnText =
    finalJob.warnings.length > 0 ? `\n⚠️ 口径提示：${finalJob.warnings.join("；")}` : "";
  const failEntries = Object.entries(finalJob.symbols_failed);
  const failText =
    failEntries.length > 0
      ? `\n❌ 失败标的：${failEntries.map(([s, e]) => `${s} (${e})`).join("；")}`
      : "";

  if (finalJob.status === "DONE") {
    return {
      handled: true,
      reply: `✅ 历史行情已写入本地 Parquet + DuckDB 数据湖（任务 ${finalJob.job_id}）：\n- 标的：${finalJob.symbols_completed.join(", ")}\n- 周期：${finalJob.interval}${note ?? ""}\n- 区间：${finalJob.start_day} ~ ${finalJob.end_day}（数据源：${finalJob.provider}）\n- 写入结果：${finalJob.bars_written} 根 K 线 / ${finalJob.partitions_written} 个日期分区（已纳入每日美东盘后自动更新清单）${warnText}${failText}`,
    };
  }
  if (finalJob.status === "RUNNING" || finalJob.status === "QUEUED") {
    return {
      handled: true,
      reply: `⏳ 后台下载任务 ${finalJob.job_id} 正在执行中（标的：${finalJob.symbols.join(", ")} · 周期 ${finalJob.interval} · 区间 ${finalJob.start_day} ~ ${finalJob.end_day}）。数据量较大时会在后台持续入湖，稍后说「查看本地行情库」即可核验进度。`,
    };
  }
  return {
    handled: true,
    reply: `❌ 历史行情下载任务 ${finalJob.job_id} 未成功：${finalJob.error ?? "未知错误"}${failText}${warnText}`,
  };
}
