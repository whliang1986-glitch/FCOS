import { BriefingEntry, GraphRelationItem, UniverseAsset } from "../data/fcosData";
import type { DailyMarketNote } from "../views/MarketIntelView";
import { getEnabledEngines, loadMultiModelConfig } from "./multiModelOrchestrator";
import {
  classifySourceCredibility,
  computeTimeDecay,
  getHalfLifeHours,
} from "./osintScoring";

export interface LiveQuoteFrame {
  symbol: string;
  exchange: string;
  currency: string;
  market_data_type: "REALTIME" | "DELAYED" | "FROZEN";
  session: "PRE_MARKET" | "REGULAR" | "AFTER_HOURS";
  bid: string;
  ask: string;
  last: string;
  prev_close: string;
  change_pct: string;
  session_volume: string;
  adv20_ratio: string;
  exchange_ts_utc: string;
  received_at_utc: string;
  stale: boolean;
}

export interface BridgeStatusInfo {
  qts_apid_online: boolean;
  qts_apid_addr: string;
  qts_proxy_url: string;
  qts_auth_url?: string;
  qts_session_token?: string;
  bridge_dir: string;
  outbox_today_count: number;
  outbox_total_count: number;
  live_quote_count: number;
  qts_auto_auth_ready: boolean;
  qts_managed_by_fcos: boolean;
  qts_token_id_hint: string;
}

export interface QtsStartResult {
  ok: boolean;
  apid_online: boolean;
  auto_auth_ready: boolean;
  token_id_hint: string;
  message: string;
}

async function tauriInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T | null> {
  try {
    const w = window as unknown as {
      __TAURI_INTERNALS__?: { invoke: (c: string, a?: Record<string, unknown>) => Promise<T> };
    };
    if (w.__TAURI_INTERNALS__?.invoke) {
      return await w.__TAURI_INTERNALS__.invoke(cmd, args);
    }
  } catch {
    // outside Tauri preview
  }
  return null;
}

const PRIVATE_BLOCKLIST_SYMBOLS = new Set<string>();
const INTERNAL_TO_QTS_SYMBOL: Record<string, string> = {
  SKHYN: "000660.KS",
};

export function normalizeQtsMarketSymbol(sym: string): string {
  const up = sym.trim().toUpperCase();
  return INTERNAL_TO_QTS_SYMBOL[up] ?? up;
}

export function isPrivateNonTradableAsset(asset: {
  ticker: string;
  asset_type?: string;
  exchange?: string;
}): boolean {
  const up = asset.ticker.trim().toUpperCase();
  const atype = String(asset.asset_type ?? "").trim().toLowerCase();
  const exch = String(asset.exchange ?? "").trim().toUpperCase();
  return (
    PRIVATE_BLOCKLIST_SYMBOLS.has(up) ||
    atype === "private_equity" ||
    exch === "PRIVATE"
  );
}

const SYMBOL_TO_SECTOR_ETFS: Record<string, string[]> = {
  NVDA: ["SMH", "SOXX", "QQQ"],
  TSM: ["SMH", "SOXX"],
  ASML: ["SMH", "SOXX"],
  AVGO: ["SMH", "SOXX", "QQQ"],
  AMD: ["SMH", "SOXX"],
  MU: ["SMH", "QQQ"],
  SKHYN: ["SMH", "QQQ"],
  "000660.KS": ["SMH", "QQQ"],
  VST: ["XLU", "GRID"],
  CEG: ["XLU", "QQQ"],
  NEE: ["XLU", "QQQ"],
  ETN: ["GRID", "XLI"],
  VRT: ["GRID", "XLI"],
  MSFT: ["QQQ", "XLK"],
  AMZN: ["QQQ", "XLY"],
  GOOGL: ["QQQ", "XLC"],
  META: ["QQQ", "XLC"],
  AAPL: ["QQQ", "XLK"],
  SPCX: ["ITA"],
  LMT: ["ITA", "XLI"],
  SPY: ["SPY"],
  QQQ: ["QQQ"],
  IWM: ["IWM"],
  TLT: ["TLT"],
  GLD: ["GLD"],
};

export function mapSymbolsToSectorEtfs(symbols: string[]): string[] {
  const out = new Set<string>();
  for (const sym of symbols) {
    const up = normalizeQtsMarketSymbol(sym);
    const mapped = SYMBOL_TO_SECTOR_ETFS[up] ?? SYMBOL_TO_SECTOR_ETFS[sym.trim().toUpperCase()];
    if (mapped) {
      mapped.forEach((e) => out.add(e));
    }
  }
  if (out.size === 0) {
    out.add("SPY");
    out.add("QQQ");
  }
  return Array.from(out);
}

export function mapFcosCategoryToQts(cat: string, title = ""): string {
  const low = title.toLowerCase();
  if (
    low.includes("war") ||
    low.includes("tariff") ||
    low.includes("export ban") ||
    low.includes("sanction") ||
    cat === "地缘与突发"
  ) {
    return "GEOPOLITICAL";
  }
  if (cat === "产业链动态" || cat === "产业链") return "SUPPLY_SHOCK";
  if (cat === "重要政策" || cat === "监管与政策") return "POLICY_STIMULUS";
  if (cat === "美联储动态" || cat === "重要经济数据" || cat === "宏观") return "RATE_DECISION";
  if (cat === "公司财报" || cat === "公司公告") return "EARNINGS_SURPRISE";
  return "SUPPLY_SHOCK";
}

function toDecimalStr(val: number, digits = 4): string {
  if (!Number.isFinite(val)) return (0).toFixed(digits);
  return val.toFixed(digits);
}

export async function getBridgeStatus(): Promise<BridgeStatusInfo> {
  const res = await tauriInvoke<BridgeStatusInfo>("bridge_get_status");
  if (res) return res;
  return {
    qts_apid_online: false,
    qts_apid_addr: "127.0.0.1:8730",
    qts_proxy_url: "./qts/index.html",
    bridge_dir: "%LOCALAPPDATA%\\FCOS-QTS-Bridge",
    outbox_today_count: 0,
    outbox_total_count: 0,
    live_quote_count: 0,
    qts_auto_auth_ready: false,
    qts_managed_by_fcos: false,
    qts_token_id_hint: "",
  };
}

export async function ensureQtsStarted(forceReissue = false): Promise<QtsStartResult> {
  _cachedProxyStatus = null;
  cachedResearchCtx = null;
  const res = await tauriInvoke<QtsStartResult>("qts_ensure_started", { forceReissue });
  if (res) return res;
  return {
    ok: false,
    apid_online: false,
    auto_auth_ready: false,
    token_id_hint: "",
    message: "当前不在桌面托管环境中，无法自动拉起本机 apid",
  };
}

export async function restartManagedQtsApid(): Promise<QtsStartResult> {
  _cachedProxyStatus = null;
  cachedResearchCtx = null;
  const res = await tauriInvoke<QtsStartResult>("qts_restart_managed");
  if (res) return res;
  return {
    ok: false,
    apid_online: false,
    auto_auth_ready: false,
    token_id_hint: "",
    message: "当前不在桌面托管环境中，无法重启本机 apid",
  };
}

export async function getWindowsAutostart(): Promise<boolean> {
  const res = await tauriInvoke<boolean>("get_windows_autostart");
  return Boolean(res);
}

export async function setWindowsAutostart(enabled: boolean): Promise<boolean> {
  const res = await tauriInvoke<boolean>("set_windows_autostart", { enabled });
  return Boolean(res);
}

function stableHashHex(input: string): string {
  // Deterministic 64-bit FNV-1a pair (16 hex chars) for envelope deduplication
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch ^ (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return ((h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0")).slice(0, 12);
}

function normalizeSourceId(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_|_$/g, "") || "fcos_feed"
  );
}

function inferBriefingDirection(entry: BriefingEntry): -1 | 0 | 1 {
  if (entry.alpha_z_score <= -0.25) return -1;
  if (entry.alpha_z_score >= 0.25) return 1;
  const low = `${entry.title} ${entry.summary}`.toLowerCase();
  const bull = ["beat", "raises guidance", "upgrade", "surge", "record revenue", "rate cut", "利好", "上调指引", "超预期"];
  const bear = ["miss", "cuts guidance", "downgrade", "plunge", "tariff", "rate hike", "利空", "下调指引", "不及预期", "调查"];
  const b = bull.filter((k) => low.includes(k)).length;
  const s = bear.filter((k) => low.includes(k)).length;
  if (b > s && b >= 1) return 1;
  if (s > b && s >= 1) return -1;
  return 0;
}

function isStaticMockSeedBriefing(entry: BriefingEntry): boolean {
  const id = String(entry.id || "").trim().toUpperCase();
  if (id.startsWith("SEED-") || id.startsWith("MOCK-")) return true;
  // 静态演示种子默认日期为 2026-11-16 且非 LIVE- 采集条目，绝不推送进 QTS 实盘/模拟盘 Outbox
  if (!id.startsWith("LIVE-") && String(entry.publishedAt || "").startsWith("2026-11-16")) {
    return true;
  }
  return false;
}

const _sentIntelDigests = new Set<string>();

export async function publishBriefingToBridge(
  entry: BriefingEntry,
  allBriefings?: BriefingEntry[]
): Promise<boolean> {
  if (isStaticMockSeedBriefing(entry)) {
    return false;
  }
  const nowIso = new Date().toISOString();
  const pubIso = entry.timestamp ? new Date(entry.timestamp).toISOString() : nowIso;
  const qtsCat = mapFcosCategoryToQts(entry.intelCategory, entry.title);
  const direction = inferBriefingDirection(entry);
  if (direction === 0) {
    // 严禁把中性或无报价新闻默认标为 +1 做多信号
    return false;
  }
  const theme = (entry.tickers[0] ? `${entry.tickers[0]}_CHAIN` : "US_EQUITY").toUpperCase();
  const magnitude = Math.min(1, Math.max(0.25, Math.abs(entry.alpha_z_score) / 2.5));

  const seenSrc = new Set<string>();
  const primaryId = normalizeSourceId(entry.evidenceChain.sourceName);
  seenSrc.add(primaryId);
  const corroboratingSources: Array<{
    source_id: string;
    source_name: string;
    reliability: string;
    url: string;
    anchor_id: string;
    quote_text: string;
  }> = [
    {
      source_id: primaryId,
      source_name: entry.evidenceChain.sourceName,
      reliability: entry.verified ? "0.9000" : "0.7000",
      url: entry.evidenceChain.sourceUrl,
      anchor_id: entry.anchor_id,
      quote_text: entry.quote_text,
    },
  ];

  // 聚合同一主题/同方向 48h 内其他独立来源简报，满足 QTS min_sources_for_trade=2 交叉核验要求
  if (Array.isArray(allBriefings)) {
    const entryTs = entry.timestamp || Date.now();
    for (const peer of allBriefings) {
      if (peer.id === entry.id) continue;
      if (Math.abs((peer.timestamp || entryTs) - entryTs) > 48 * 3600 * 1000) continue;
      const peerCat = mapFcosCategoryToQts(peer.intelCategory, peer.title);
      const peerDir = inferBriefingDirection(peer);
      const overlap = peer.tickers.some((tk) => entry.tickers.includes(tk));
      if (peerCat === qtsCat && peerDir === direction && overlap) {
        const sid = normalizeSourceId(peer.evidenceChain.sourceName);
        if (!seenSrc.has(sid)) {
          seenSrc.add(sid);
          corroboratingSources.push({
            source_id: sid,
            source_name: peer.evidenceChain.sourceName,
            reliability: peer.verified ? "0.8800" : "0.7200",
            url: peer.evidenceChain.sourceUrl,
            anchor_id: peer.anchor_id,
            quote_text: peer.quote_text,
          });
        }
      }
    }
  }

  // 严禁伪造同 URL 的第二外部信源绕过 QTS `min_sources_for_trade = 2` 双源独立校验红线；
  // 核验元数据以独立字段透传给 QTS，corroborating_sources 严格只包含真实独立外部信源
  const cred = classifySourceCredibility(entry.evidenceChain.sourceName || entry.category, entry.evidenceChain.sourceUrl);
  const sourceGrade = entry.sourceGrade ?? cred.grade;
  const halfLifeHours = entry.halfLifeHours ?? getHalfLifeHours(entry.intelCategory, entry.secSignalTag);
  const decay = computeTimeDecay(entry.timestamp, halfLifeHours);
  // 半衰期衰减门禁：非 A 级官方源且新鲜度已跌破 20% 的过期旧闻不再外发给 QTS 干扰决策
  if (decay.freshnessPct < 20 && sourceGrade !== "A") {
    return false;
  }

  const payload = {
    item_id: entry.id,
    event_key: `${qtsCat}:${theme}:${direction > 0 ? "+1" : "-1"}`,
    tier: entry.tier,
    fcos_category: entry.intelCategory,
    qts_event_category: qtsCat,
    theme,
    direction,
    ai_verified: Boolean(entry.verified && entry.verificationMode === "ai"),
    official_primary: Boolean(entry.verified && entry.verificationMode === "official"),
    source_grade: sourceGrade,
    convergence_count: Math.max(corroboratingSources.length, entry.convergenceCount ?? 1),
    half_life_hours: halfLifeHours,
    freshness_pct: decay.freshnessPct,
    sec_signal_tag: entry.secSignalTag ?? null,
    magnitude: toDecimalStr(magnitude, 4),
    published_at_utc: pubIso,
    observed_at_utc: nowIso,
    title: entry.title,
    summary: entry.summary,
    mentioned_symbols: entry.tickers,
    mapped_etfs: mapSymbolsToSectorEtfs(entry.tickers),
    pricing_state: entry.pricing_state,
    adv20_ratio: toDecimalStr(entry.adv20_ratio, 4),
    alpha_z_score: toDecimalStr(entry.alpha_z_score, 4),
    beta_estimate_method: entry.beta_estimate_method ?? "static",
    beta_quality_status: entry.beta_quality_status ?? "ok",
    amihud_self_quantile:
      typeof entry.amihud_self_quantile === "number"
        ? toDecimalStr(entry.amihud_self_quantile, 4)
        : null,
    price_impact_proxy:
      typeof entry.price_impact_proxy === "number"
        ? toDecimalStr(entry.price_impact_proxy, 6)
        : null,
    microstructure_warning: Boolean(entry.microstructure_warning),
    regime_label: entry.regime_label ?? null,
    regime_uncertainty:
      typeof entry.regime_uncertainty === "number"
        ? toDecimalStr(entry.regime_uncertainty, 4)
        : null,
    human_verified: entry.verified,
    corroboration_count: corroboratingSources.length,
    corroborating_sources: corroboratingSources,
    geo: resolveBriefingGeo(entry),
    untrusted: true,
  };

  const digest = stableHashHex(
    `${entry.id}|${entry.verified ? "v" : "u"}|${corroboratingSources.length}|${entry.summary.slice(0, 64)}`
  );
  const dedupKey = `${entry.id}:${digest}`;
  if (_sentIntelDigests.has(dedupKey)) {
    return false;
  }
  // 优先走单一写入通道，避免同一条信号同时经 bridge_write_envelope 与 /v1/intel/signals 双写 JSONL 产生跨进程竞态
  if (corroboratingSources.length >= 2 || entry.verified) {
    const httpRes = await fetchQtsViaProxy<{ ok: boolean }>("/v1/intel/signals", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    if (httpRes.ok && httpRes.data?.ok) {
      if (_sentIntelDigests.size >= 512) _sentIntelDigests.clear();
      _sentIntelDigests.add(dedupKey);
      return true;
    }
  }
  const res = await tauriInvoke<{ ok: boolean }>("bridge_write_envelope", {
    channel: "intel_event",
    envelopeId: `fcos-intel-${entry.id}-${digest}`,
    asOfUtc: nowIso,
    payload,
  });
  if (res?.ok) {
    if (_sentIntelDigests.size >= 512) _sentIntelDigests.clear();
    _sentIntelDigests.add(dedupKey);
  }
  return Boolean(res?.ok);
}

let _lastScDigest = "";
let _scPublishSeq = 0;

export async function publishSupplyChainToBridge(relations: GraphRelationItem[]): Promise<boolean> {
  const nowIso = new Date().toISOString();
  const edges = relations
    .filter((r) => r.status === "active")
    .map((r) => {
      const isFormal = r.evidence_tier === "A" || r.evidence_tier === "B";
      const etfs = mapSymbolsToSectorEtfs([r.source_ticker, r.target_ticker]);
      const relDesc = `${r.relation_type} ${r.mechanism ?? ""}`.toLowerCase();
      const isNegativeEdge =
        relDesc.includes("竞争") ||
        relDesc.includes("替代") ||
        relDesc.includes("利空") ||
        relDesc.includes("压制") ||
        relDesc.includes("compet") ||
        relDesc.includes("substitut") ||
        relDesc.includes("headwind");
      return {
        edge_id: `rel-${r.id}`,
        theme: `${r.source_ticker.toUpperCase()}_CHAIN`,
        source_symbol: r.source_ticker.toUpperCase(),
        target_symbol: r.target_ticker.toUpperCase(),
        etf_symbol: etfs[0] ?? "QQQ",
        transmission_sign: isNegativeEdge ? -1 : 1,
        weight: r.evidence_tier === "A" ? "0.8000" : r.evidence_tier === "B" ? "0.6000" : "0.3000",
        evidence_tier: r.evidence_tier,
        evidence_source: `FCOS_SCIIE_${r.evidence_tier}_${r.id}:${r.mechanism.slice(0, 60)}`,
        research_only: !isFormal,
      };
    });

  // 按实际内容哈希 + 递增序号生成去重 ID，修复同日编辑回退原状态被去重吞掉的漏洞
  const edgesDigest = stableHashHex(JSON.stringify(edges));
  if (edgesDigest !== _lastScDigest) {
    _lastScDigest = edgesDigest;
    _scPublishSeq += 1;
  }
  const res = await tauriInvoke<{ ok: boolean }>("bridge_write_envelope", {
    channel: "supply_chain_snapshot",
    envelopeId: `fcos-sciie-${edgesDigest}-s${_scPublishSeq}`,
    asOfUtc: nowIso,
    payload: {
      graph_version: `sciie-${nowIso.slice(0, 10)}-${edgesDigest}`,
      effective_at_utc: nowIso,
      edges,
    },
  });
  return Boolean(res?.ok);
}

export async function publishDailyForecastToBridge(note: DailyMarketNote): Promise<boolean> {
  // 严格信号隔离：周末周度复盘、周日下周预演、节假日复市预演绝不向 QTS Bridge Outbox 推送交易信号
  if (note.noteKind && note.noteKind !== "daily") {
    return false;
  }
  const nowIso = new Date().toISOString();
  const cfg = loadMultiModelConfig();
  const enabled = getEnabledEngines(cfg);
  const symbols = note.tickers
    .split(/[,，\s]+/)
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);

  const payload = {
    note_id: note.id,
    trade_date_et: note.date,
    phase: note.reviewSummary ? "post_market" : "pre_market",
    author_type: note.authorType,
    author_name: note.author,
    lead_model: `${cfg.leadEngine}:${cfg.slots[cfg.leadEngine].model}`,
    participating_models: enabled.map((e) => `${e}:${cfg.slots[e].model}`),
    as_of_utc: nowIso,
    target_symbols: symbols,
    mapped_etfs: mapSymbolsToSectorEtfs(symbols),
    prediction_text: note.prediction,
    analysis_text: note.analysis,
    post_review: note.reviewSummary
      ? {
          hit_status: note.hitStatus ?? "partial",
          actual_outcome: note.actualOutcome ?? "",
          gap_summary: note.reviewSummary,
          extracted_lesson: note.lessonNote ?? "",
        }
      : null,
    untrusted: true,
  };

  const fcDigest = stableHashHex(
    `${note.id}|${note.date}|${note.tickers}|${note.prediction}|${note.analysis}|${note.reviewSummary ?? ""}|${note.hitStatus ?? ""}|${note.actualOutcome ?? ""}|${note.lessonNote ?? ""}`
  );
  const res = await tauriInvoke<{ ok: boolean }>("bridge_write_envelope", {
    channel: "market_forecast",
    envelopeId: `fcos-fc-${note.id}-${note.reviewSummary ? "post" : "pre"}-${fcDigest}`,
    asOfUtc: nowIso,
    payload,
  });
  return Boolean(res?.ok);
}

export function resolveBriefingGeo(entry: BriefingEntry): {
  lat: number;
  lon: number;
  region: string;
  region_en: string;
  basis: string;
  confidence: number;
} {
  const blob = `${entry.title} ${entry.summary} ${entry.extractedElements?.subject ?? ""}`.toLowerCase();
  const syms = entry.tickers.map((t) => t.toUpperCase());
  const TABLE: { lat: number; lon: number; region: string; region_en: string; kw: string[]; syms?: string[] }[] = [
    { lat: 24.8138, lon: 120.9675, region: "台湾新竹", region_en: "Hsinchu, Taiwan", kw: ["新竹", "台积电", "tsmc", "cowos"], syms: ["TSM"] },
    { lat: 37.3541, lon: -121.9552, region: "美国硅谷", region_en: "Silicon Valley, CA", kw: ["硅谷", "圣克拉拉", "英伟达", "苹果", "超微"], syms: ["NVDA", "AAPL", "AMD", "AVGO", "META", "GOOGL"] },
    { lat: 47.6062, lon: -122.3321, region: "美国西雅图", region_en: "Seattle, WA", kw: ["西雅图", "微软", "亚马逊"], syms: ["MSFT", "AMZN"] },
    { lat: 38.9072, lon: -77.0369, region: "美国华盛顿特区", region_en: "Washington, D.C.", kw: ["华盛顿", "美联储", "fed", "fomc", "鲍威尔", "关税", "cpi", "pce", "非农"] },
    { lat: 29.7604, lon: -95.3698, region: "美国休斯顿", region_en: "Houston, TX", kw: ["休斯顿", "核电", "电力", "原油", "能源"], syms: ["VST", "XOM", "CVX", "USO", "CEG"] },
    { lat: 51.4416, lon: 5.4697, region: "荷兰埃因霍温", region_en: "Eindhoven, NL", kw: ["埃因霍温", "asml", "阿斯麦", "euv"], syms: ["ASML"] },
    { lat: 37.2720, lon: 127.4350, region: "韩国首尔/利川", region_en: "Seoul / Icheon, KR", kw: ["首尔", "利川", "海力士", "hynix", "hbm"], syms: ["SKHYN"] },
    { lat: 33.9164, lon: -118.3526, region: "美国霍桑", region_en: "Hawthorne, CA", kw: ["霍桑", "spacex", "starlink"], syms: ["SPCX"] },
    { lat: 55.6761, lon: 12.5683, region: "丹麦哥本哈根", region_en: "Copenhagen, DK", kw: ["哥本哈根", "诺和诺德", "glp-1"], syms: ["NVO"] },
    { lat: 26.5667, lon: 56.2500, region: "霍尔木兹海峡", region_en: "Strait of Hormuz", kw: ["霍尔木兹", "中东", "航运", "波斯湾"] },
    { lat: -33.8688, lon: 151.2093, region: "澳大利亚悉尼", region_en: "Sydney, AU", kw: ["悉尼", "必和必拓"], syms: ["BHP"] },
    { lat: 35.6762, lon: 139.6503, region: "日本东京", region_en: "Tokyo, JP", kw: ["东京", "日本", "日央行", "boj"] },
    { lat: 51.5074, lon: -0.1278, region: "英国伦敦", region_en: "London, UK", kw: ["伦敦", "英国", "boe"] },
    { lat: 50.1109, lon: 8.6821, region: "德国法兰克福", region_en: "Frankfurt, DE", kw: ["法兰克福", "欧央行", "ecb"] },
    { lat: 39.9042, lon: 116.4074, region: "中国北京", region_en: "Beijing, CN", kw: ["北京", "中国", "央行"] },
  ];
  for (const row of TABLE) {
    if (row.kw.some((k) => blob.includes(k))) {
      return { lat: row.lat, lon: row.lon, region: row.region, region_en: row.region_en, basis: `FCOS 情报地标匹配（${row.region}）`, confidence: 0.9 };
    }
  }
  for (const s of syms) {
    const hit = TABLE.find((r) => r.syms?.includes(s));
    if (hit) {
      return { lat: hit.lat, lon: hit.lon, region: hit.region, region_en: hit.region_en, basis: `FCOS 关联标的 ${s} 总部坐标（${hit.region}）`, confidence: 0.82 };
    }
  }
  return { lat: 40.7069, lon: -74.0113, region: "美国纽约 · 华尔街", region_en: "New York, NY", basis: "美股主市场交易所坐标（NYSE/NASDAQ）", confidence: 0.72 };
}

let _lastWlDigest = "";
let _wlPublishSeq = 0;

export async function publishWatchlistToBridge(assets: UniverseAsset[]): Promise<boolean> {
  const nowIso = new Date().toISOString();
  // 仅屏蔽显式标注为 private_equity / PRIVATE 的非公开实体，并规范跨市场代码（如 SKHYN -> 000660.KS）
  const activeAssets = assets.filter(
    (a) => a.status !== "archived" && !isPrivateNonTradableAsset(a)
  );
  // 严格保留用户在资产宇宙中的手动排序顺序，确保重排后生成新哈希并同步至 QTS 自选列表
  const orderedKey = activeAssets
    .map((a) => `${normalizeQtsMarketSymbol(a.ticker)}:${a.tier}:${a.status}`)
    .join("|");
  const wlDigest = stableHashHex(orderedKey || "empty");
  // 带递增序号防止同日“增→删→增”回到原哈希被 Outbox 去重吞掉
  if (wlDigest !== _lastWlDigest) {
    _lastWlDigest = wlDigest;
    _wlPublishSeq += 1;
  }
  const payload = {
    as_of_utc: nowIso,
    read_only_watchlist_only: true,
    explicit_clear: activeAssets.length === 0,
    symbols: activeAssets.map((a) => ({
      symbol: normalizeQtsMarketSymbol(a.ticker),
      issuer: a.issuer,
      tier: a.tier,
      status: a.status,
      exchange: a.exchange,
      asset_type: a.asset_type,
      currency: a.currency,
      is_public: true,
    })),
  };

  const res = await tauriInvoke<{ ok: boolean }>("bridge_write_envelope", {
    channel: "watchlist_sync",
    envelopeId: `fcos-wl-${wlDigest}-s${_wlPublishSeq}`,
    asOfUtc: nowIso,
    payload,
  });
  return Boolean(res?.ok);
}

export async function getLiveQuotesSnapshot(symbols?: string[]): Promise<LiveQuoteFrame[]> {
  const res = await tauriInvoke<LiveQuoteFrame[]>("quotes_get_snapshot", {
    symbols: symbols && symbols.length > 0 ? symbols : undefined,
  });
  return res ?? [];
}

export async function upsertLiveQuotes(quotes: LiveQuoteFrame[]): Promise<number> {
  const res = await tauriInvoke<number>("quotes_upsert_batch", { quotes });
  return res ?? 0;
}

export interface QtsResearchContextSnapshot {
  online: boolean;
  marketSymbols: string[];
  supportedIntervals: string[];
  totalFactorTrials: number;
  totalExperimentTrials: number;
  preregCount: number;
  activeStrategies: string[];
  summaryText: string;
}

let _cachedProxyStatus: { at: number; status: BridgeStatusInfo } | null = null;
let _proxyStatusInFlight: Promise<BridgeStatusInfo> | null = null;

async function getCachedProxyStatus(): Promise<BridgeStatusInfo> {
  const now = Date.now();
  if (_cachedProxyStatus && now - _cachedProxyStatus.at < 10_000) {
    return _cachedProxyStatus.status;
  }
  if (_proxyStatusInFlight) return _proxyStatusInFlight;
  _proxyStatusInFlight = getBridgeStatus()
    .then((status) => {
      _cachedProxyStatus = { at: Date.now(), status };
      return status;
    })
    .finally(() => {
      _proxyStatusInFlight = null;
    });
  return _proxyStatusInFlight;
}

export async function fetchQtsDailyReport(day?: string): Promise<{
  ok: boolean;
  day?: string;
  markdown?: string;
  error?: string;
}> {
  const targetDay = (day && day.trim()) || new Date().toISOString().slice(0, 10);
  const q = `?day=${encodeURIComponent(targetDay)}`;
  const res = await fetchQtsViaProxy<{ day?: string; markdown?: string }>(`/v1/reports/daily${q}`, {
    cache: "no-store",
  });
  if (!res.ok) return { ok: false, error: res.error };
  return { ok: true, day: res.data.day, markdown: res.data.markdown };
}

export async function fetchQtsRecentOrders(limit = 200): Promise<{
  ok: boolean;
  orders: Array<Record<string, unknown>>;
  error?: string;
}> {
  const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
  const res = await fetchQtsViaProxy<{ orders?: Array<Record<string, unknown>> }>(
    `/v1/orders?limit=${safeLimit}`,
    { cache: "no-store" }
  );
  if (!res.ok) return { ok: false, orders: [], error: res.error };
  return {
    ok: true,
    orders: Array.isArray(res.data.orders) ? res.data.orders : [],
  };
}

async function fetchQtsViaProxy<T>(
  path: string,
  init?: RequestInit
): Promise<{ ok: true; data: T } | { ok: false; error: string }> {
  try {
    const status = await getCachedProxyStatus();
    if (!status.qts_apid_online) {
      return { ok: false, error: "QTS apid 离线" };
    }
    const base = status.qts_proxy_url.replace(/\/+$/, "");
    const sessionHdr: Record<string, string> = status.qts_session_token
      ? { "X-FCOS-Session": status.qts_session_token }
      : {};
    const bodyHdr: Record<string, string> =
      init?.body !== undefined ? { "Content-Type": "application/json" } : {};
    const isSlowEndpoint =
      path.startsWith("/v1/mars/") ||
      path.startsWith("/v1/v3/") ||
      path.startsWith("/v1/market/sector-rotation") ||
      path.startsWith("/v1/market/rotation-universe") ||
      path.startsWith("/v1/market/darkpool-overnight") ||
      path.startsWith("/v1/factors/auto-discover") ||
      path.startsWith("/v1/market/ingest");
    const timeoutMs = isSlowEndpoint ? 95_000 : 12_000;
    const res = await fetch(`${base}${path}`, {
      ...init,
      headers: {
        ...bodyHdr,
        ...sessionHdr,
        ...(init?.headers ?? {}),
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      if (res.status >= 500 || res.status === 401 || res.status === 403) {
        _cachedProxyStatus = null;
      }
      return { ok: false, error: `HTTP ${res.status}` };
    }
    const data = (await res.json()) as T;
    return { ok: true, data };
  } catch (err) {
    _cachedProxyStatus = null;
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export interface PaperStackStatusInfo {
  running: boolean;
  tradingd_managed: boolean;
  workerd_managed: boolean;
  guardd_managed: boolean;
  account_hint: string;
  message: string;
}

const FALLBACK_PAPER_STATUS: PaperStackStatusInfo = {
  running: false,
  tradingd_managed: false,
  workerd_managed: false,
  guardd_managed: false,
  account_hint: "",
  message: "仅在 FCOS 桌面客户端可用",
};

export async function getCloseToTrayPref(): Promise<boolean> {
  const res = await tauriInvoke<boolean>("get_close_to_tray");
  return res ?? true;
}

export async function setCloseToTrayPref(enabled: boolean): Promise<boolean> {
  const res = await tauriInvoke<boolean>("set_close_to_tray", { enabled });
  return res ?? enabled;
}

export async function getQtsPaperStackStatus(): Promise<PaperStackStatusInfo> {
  const res = await tauriInvoke<PaperStackStatusInfo>("qts_paper_stack_status");
  return res ?? FALLBACK_PAPER_STATUS;
}

export async function startQtsPaperStack(paperAccountId?: string): Promise<PaperStackStatusInfo> {
  const res = await tauriInvoke<PaperStackStatusInfo>("qts_paper_stack_start", {
    paperAccountId: paperAccountId?.trim() || null,
  });
  return res ?? FALLBACK_PAPER_STATUS;
}

export async function stopQtsPaperStack(): Promise<PaperStackStatusInfo> {
  const res = await tauriInvoke<PaperStackStatusInfo>("qts_paper_stack_stop");
  return res ?? FALLBACK_PAPER_STATUS;
}

export async function syncBridgeWatchlistToQts(): Promise<{ synced: number; ok: boolean }> {
  const res = await fetchQtsViaProxy<{ synced: number }>("/v1/bridge/sync-watchlist", {
    method: "POST",
    body: "{}",
  });
  return res.ok ? { synced: res.data.synced, ok: true } : { synced: 0, ok: false };
}

export interface MarketSyncConfigInfo {
  enabled: boolean;
  primary_time_et: string;
  premarket_check_et: string;
  catchup_on_boot: boolean;
  daily_years: number;
  minute_years: number;
  include_minute_bars: boolean;
  provider: "auto" | "ibkr" | "yahoo" | "polygon";
  auto_sync_scope: "lake_existing" | "watchlist_and_trading" | "custom";
  custom_symbols: string[];
  last_auto_sync_at: string | null;
  last_auto_sync_day_et: string | null;
  last_auto_sync_summary: string | null;
}

export interface MarketIngestJobInfo {
  job_id: string;
  symbols: string[];
  interval: string;
  start_day: string;
  end_day: string;
  provider: string;
  trigger: string;
  actor: string;
  status: "QUEUED" | "RUNNING" | "DONE" | "FAILED";
  bars_written: number;
  partitions_written: number;
  symbols_completed: string[];
  symbols_failed: Record<string, string>;
  warnings: string[];
  started_at: string;
  finished_at: string | null;
  error: string | null;
}

export interface MarketCatalogInfo {
  lake_root: string;
  datasets: {
    dataset: string;
    interval: string;
    derived_intervals: string[];
    partition_count: number;
    total_rows: number;
    start_day: string | null;
    end_day: string | null;
    symbols: string[];
  }[];
  symbols: string[];
  supported_intervals: string[];
}

export async function getMarketCatalog(): Promise<
  { ok: true; data: MarketCatalogInfo } | { ok: false; error: string }
> {
  return fetchQtsViaProxy<MarketCatalogInfo>("/v1/market/catalog");
}

export async function getMarketSyncConfig(): Promise<
  { ok: true; data: MarketSyncConfigInfo } | { ok: false; error: string }
> {
  return fetchQtsViaProxy<MarketSyncConfigInfo>("/v1/market/sync/config");
}

export async function updateMarketSyncConfig(
  patch: Partial<MarketSyncConfigInfo>
): Promise<{ ok: true; data: MarketSyncConfigInfo } | { ok: false; error: string }> {
  return fetchQtsViaProxy<MarketSyncConfigInfo>("/v1/market/sync/config", {
    method: "POST",
    body: JSON.stringify(patch),
  });
}

export async function startMarketIngest(payload: {
  symbols: string[];
  interval?: "1m" | "5m" | "15m" | "1h" | "1d";
  years?: number;
  provider?: "auto" | "ibkr" | "yahoo" | "polygon";
  trigger?: "manual" | "chat";
}): Promise<{ ok: true; data: MarketIngestJobInfo } | { ok: false; error: string }> {
  return fetchQtsViaProxy<MarketIngestJobInfo>("/v1/market/ingest", {
    method: "POST",
    body: JSON.stringify({
      symbols: payload.symbols,
      interval: payload.interval ?? "1d",
      years: payload.years,
      provider: payload.provider ?? "auto",
      trigger: payload.trigger ?? "chat",
    }),
  });
}

export async function getMarketIngestJob(
  jobId: string
): Promise<{ ok: true; data: MarketIngestJobInfo } | { ok: false; error: string }> {
  return fetchQtsViaProxy<MarketIngestJobInfo>(
    `/v1/market/ingest/jobs/${encodeURIComponent(jobId)}`
  );
}

export async function listMarketIngestJobs(
  limit = 10
): Promise<{ ok: true; data: { jobs: MarketIngestJobInfo[] } } | { ok: false; error: string }> {
  return fetchQtsViaProxy<{ jobs: MarketIngestJobInfo[] }>(
    `/v1/market/ingest/jobs?limit=${limit}`
  );
}

export async function fetchQtsWatchlistSymbols(): Promise<string[]> {
  const res = await fetchQtsViaProxy<{ items: { symbol: string }[] }>("/v1/watchlist");
  return res.ok ? res.data.items.map((x) => x.symbol) : [];
}

export interface QtsLiveTelemetry {
  online: boolean;
  mode: string;
  accountMasked?: string | null;
  accountType?: string | null;
  halted: boolean;
  haltReason: string;
  openAlerts: number | null;
  tradingdOnline?: boolean;
  guarddOnline?: boolean;
  marsRegime?: string | null;
  marsRiskScale?: number | null;
}

let _cachedMarsRegime: { at: number; regime: string | null; riskScale: number | null } = {
  at: 0,
  regime: null,
  riskScale: null,
};

export async function fetchQtsTelemetry(): Promise<QtsLiveTelemetry> {
  const now = Date.now();
  const shouldRefreshMars = now - _cachedMarsRegime.at > 60_000;
  const [stRes, alRes, pipeRes, marsRes] = await Promise.all([
    fetchQtsViaProxy<{
      mode?: string;
      halt?: { halted?: boolean; reason?: string | null } | null;
      daemons?: { apid?: boolean; tradingd?: boolean; guardd?: boolean } | null;
    }>("/v1/status"),
    fetchQtsViaProxy<{ alerts?: { resolved_at?: string | null; acked_at?: string | null }[] }>(
      "/v1/alerts?limit=50"
    ),
    fetchQtsViaProxy<{
      stage_4_execution_broker?: {
        account_type?: string | null;
        account_masked?: string | null;
      };
    }>("/v1/autopilot/pipeline"),
    shouldRefreshMars
      ? fetchQtsViaProxy<{ regime?: { dominant_regime?: string; risk_scale?: number } }>(
          "/v1/mars/snapshot"
        )
      : Promise.resolve(null),
  ]);
  if (!stRes.ok) {
    return {
      online: false,
      mode: "OFFLINE",
      accountMasked: null,
      accountType: null,
      halted: false,
      haltReason: "",
      openAlerts: null,
      tradingdOnline: false,
      guarddOnline: false,
      marsRegime: null,
      marsRiskScale: null,
    };
  }
  const broker = pipeRes.ok ? pipeRes.data.stage_4_execution_broker : undefined;
  const accountType = broker?.account_type ? String(broker.account_type).toUpperCase() : null;
  const accountMasked = broker?.account_masked ? String(broker.account_masked) : null;
  const halted = Boolean(stRes.data.halt?.halted) || stRes.data.mode === "HALT";
  const haltReason = String(stRes.data.halt?.reason ?? "");
  const rawMode = String(stRes.data.mode ?? "PAPER").toUpperCase();
  const mode = halted ? "HALT" : rawMode === "LIVE" || accountType === "LIVE" ? "LIVE" : rawMode;
  const openAlerts = alRes.ok
    ? (alRes.data.alerts ?? []).filter((a) => !a.resolved_at && !a.acked_at).length
    : null;
  const tradingdOnline = Boolean(stRes.data.daemons?.tradingd);
  const guarddOnline = Boolean(stRes.data.daemons?.guardd);
  if (marsRes && marsRes.ok) {
    _cachedMarsRegime = {
      at: Date.now(),
      regime: marsRes.data.regime?.dominant_regime ?? null,
      riskScale: marsRes.data.regime?.risk_scale ?? null,
    };
  }
  return {
    online: true,
    mode,
    accountMasked,
    accountType,
    halted,
    haltReason,
    openAlerts,
    tradingdOnline,
    guarddOnline,
    marsRegime: _cachedMarsRegime.regime,
    marsRiskScale: _cachedMarsRegime.riskScale,
  };
}

export async function addSymbolToQtsWatchlist(
  symbol: string,
  note = "",
  groupName = "FCOS同步"
): Promise<{ ok: boolean; error?: string }> {
  const rawSym = symbol.trim().toUpperCase();
  if (!rawSym) return { ok: false, error: "标的代码不能为空" };
  if (PRIVATE_BLOCKLIST_SYMBOLS.has(rawSym)) {
    return { ok: false, error: `${rawSym} 为非公开实体，禁止写入 QTS 行情自选以防撞车同名美股 ETF` };
  }
  const sym = normalizeQtsMarketSymbol(rawSym);
  const res = await fetchQtsViaProxy<Record<string, unknown>>("/v1/watchlist", {
    method: "POST",
    body: JSON.stringify({
      symbol: sym,
      group_name: groupName,
      note: note.trim() || "来自 FCOS 标的抽屉一键加入",
    }),
  });
  return res.ok ? { ok: true } : { ok: false, error: res.error };
}

export interface QtsMarketBar {
  symbol: string;
  start: string;
  end: string;
  open: string;
  high: string;
  low: string;
  close: string;
  volume: string;
  source: string;
}

export async function fetchQtsRecentBars(
  symbol: string,
  interval: "1d" | "1w" | "1M" | "1y" | "1h" | "1m" = "1d",
  limit = 5
): Promise<{ ok: true; bars: QtsMarketBar[] } | { ok: false; error: string }> {
  const sym = symbol.trim().toUpperCase();
  const end = new Date().toISOString().slice(0, 10);
  const startDt = new Date(Date.now() - (interval === "1m" ? 14 : 180) * 86_400_000)
    .toISOString()
    .slice(0, 10);
  const res = await fetchQtsViaProxy<{ bars?: QtsMarketBar[] }>(
    `/v1/market/bars?symbol=${encodeURIComponent(sym)}&interval=${encodeURIComponent(interval)}&start=${startDt}&end=${end}&limit=${limit}`
  );
  if (!res.ok) return { ok: false, error: res.error };
  return { ok: true, bars: res.data.bars ?? [] };
}

export interface QtsExperimentPreregInfo {
  prereg_id: string;
  strategy_id: string;
  strategy_version: string;
  author_kind: string;
  hypothesis: string;
  universe: string[];
  param_count: number;
  registered_at?: string;
  created_at?: string;
}

export async function fetchQtsExperiments(): Promise<QtsExperimentPreregInfo[]> {
  const res = await fetchQtsViaProxy<{ preregistrations?: QtsExperimentPreregInfo[] }>(
    "/v1/experiments"
  );
  return res.ok ? res.data.preregistrations ?? [] : [];
}

export interface QtsBridgeImpactItem {
  symbol: string;
  score: string;
  verified: boolean;
  direction: "LONG" | "SHORT" | "NEUTRAL";
}

export interface QtsBridgeImpactFeed {
  as_of_utc: string;
  envelopes_read: number;
  verified_events: number;
  formal_edges: number;
  items: QtsBridgeImpactItem[];
  read_only: boolean;
}

export async function fetchQtsImpactFeed(): Promise<QtsBridgeImpactFeed | null> {
  const res = await fetchQtsViaProxy<QtsBridgeImpactFeed>("/v1/bridge/impact-feed");
  return res.ok ? res.data : null;
}

export type ActiveQuoteTier =
  | "IBKR_REALTIME"
  | "POLYGON_REALTIME"
  | "POLYGON_DELAYED"
  | "YAHOO_FREE_DELAYED"
  | "DATALAKE_CLOSE"
  | "NONE";

export interface UnifiedQuoteItem {
  symbol: string;
  exchange: string;
  currency: string;
  market_data_type: "REALTIME" | "DELAYED" | "FROZEN";
  session: "PRE_MARKET" | "REGULAR" | "AFTER_HOURS";
  source: string;
  delayed: boolean;
  delay_minutes: number;
  eligible_for_trading: boolean;
  last: string;
  prev_close: string;
  change_pct: string;
  bid: string;
  ask: string;
  volume: string;
  exchange_ts_utc: string;
  received_at_utc: string;
  stale: boolean;
}

export interface UnifiedQuotesBatch {
  active_tier: ActiveQuoteTier;
  realtime_subscription_active: boolean;
  upgrade_hint: string;
  quotes: UnifiedQuoteItem[];
}

export async function fetchUnifiedMarketQuotes(
  symbols?: string[]
): Promise<UnifiedQuotesBatch | null> {
  const clean = (symbols ?? [])
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  const query =
    clean.length > 0 ? `?symbols=${encodeURIComponent(Array.from(new Set(clean)).slice(0, 30).join(","))}` : "";
  const res = await fetchQtsViaProxy<UnifiedQuotesBatch>(`/v1/market/quotes${query}`);
  if (!res.ok) return null;

  // 同步写入 FCOS Rust 内存零延迟共享缓存，使顶栏行情计数与各子模块 0ms 共享
  if (res.data.quotes.length > 0) {
    const frames: LiveQuoteFrame[] = res.data.quotes.map((q) => ({
      symbol: q.symbol,
      exchange: q.exchange,
      currency: q.currency,
      market_data_type: q.market_data_type,
      session: q.session,
      bid: q.bid,
      ask: q.ask,
      last: q.last,
      prev_close: q.prev_close,
      change_pct: q.change_pct,
      session_volume: q.volume,
      adv20_ratio: "1.00",
      exchange_ts_utc: q.exchange_ts_utc,
      received_at_utc: q.received_at_utc,
      stale: q.stale,
    }));
    void upsertLiveQuotes(frames);
  }
  return res.data;
}

let cachedResearchCtx: { at: number; value: QtsResearchContextSnapshot } | null = null;
let researchCtxInFlight: Promise<QtsResearchContextSnapshot> | null = null;

export async function getCachedQtsResearchContext(): Promise<QtsResearchContextSnapshot> {
  const now = Date.now();
  if (cachedResearchCtx && now - cachedResearchCtx.at < 45000) {
    return cachedResearchCtx.value;
  }
  if (researchCtxInFlight) return researchCtxInFlight;
  researchCtxInFlight = fetchQtsResearchContext()
    .then((value) => {
      cachedResearchCtx = { at: Date.now(), value };
      return value;
    })
    .finally(() => {
      researchCtxInFlight = null;
    });
  return researchCtxInFlight;
}

export interface MarsSnapshotSummary {
  as_of_utc: string;
  feature_snapshot_id: string;
  symbols_evaluated: string[];
  breadth_above_sma60: number;
  avg_pairwise_corr_20d: number;
  regime: {
    dominant_regime: string;
    risk_scale: number;
    entropy_norm: number;
    used_fallback_rule: boolean;
    probabilities: Record<string, number>;
  };
  portfolio: {
    decision_id: string;
    gross_exposure: number;
    cash_weight: number;
    target_weights: Record<string, number>;
  };
}

export interface QtsAutopilotPipelineSnapshot {
  as_of_utc: string;
  stage_1_ai_retrieval: {
    recent_signals_count: number;
    verified_signals_count: number;
    latest_signal_utc: string | null;
  };
  stage_2_strategy_mars: {
    latest_decision_id: string | null;
    dominant_regime: string | null;
    latest_decision_utc: string | null;
    workerd_last_run: string | null;
    workerd_intraday_count: number;
    workerd_last_event_at: string | null;
  };
  stage_3_risk_gate: {
    mode: string;
    halt: boolean;
    halt_reason: string | null;
    run_state: string;
    tradingd_online: boolean;
    guardd_online: boolean;
    workerd_online: boolean;
  };
  stage_4_execution_broker: {
    connected: boolean;
    account_type: string | null;
    nav_usd: string | null;
    settled_cash_usd: string | null;
    unsettled_cash_usd: string | null;
    open_orders_count: number;
    quotes_healthy: boolean;
    updated_at_utc: string | null;
  };
  stage_5_positions_settlement: {
    positions: Record<string, string>;
    total_commission_usd: number;
    total_realized_pnl_usd: number;
    latest_settlement: Record<string, unknown> | null;
  };
  stage_6_options_book_b: {
    book_b_ibkr_enabled: boolean;
    open_count: number;
    total_max_loss_usd: number;
    total_unrealized_pnl_usd: number;
    max_book_cap_usd: number;
  };
}

export interface RustAutonomousDaemonStatus {
  running: boolean;
  paper_autostart: boolean;
  last_scan_utc: string;
  total_scans: number;
  signals_pushed: number;
  injection_blocked: number;
  last_summary: string;
}

export interface PreflightDoctorCheck {
  id: string;
  title: string;
  status: "ok" | "warn" | "error";
  detail: string;
  action_hint: string | null;
}

export interface PreflightDoctorSnapshot {
  as_of_utc: string;
  overall: "READY" | "WARN" | "BLOCKED";
  ready_for_paper_autopilot: boolean;
  tws_port_open: boolean;
  shared_ibkr_quotes_count: number;
  checks: PreflightDoctorCheck[];
}

export async function fetchQtsAutopilotPipeline(): Promise<QtsAutopilotPipelineSnapshot | null> {
  const res = await fetchQtsViaProxy<QtsAutopilotPipelineSnapshot>("/v1/autopilot/pipeline");
  return res.ok ? res.data : null;
}

export async function fetchQtsPreflightDoctor(): Promise<PreflightDoctorSnapshot | null> {
  const res = await fetchQtsViaProxy<PreflightDoctorSnapshot>("/v1/preflight/doctor");
  return res.ok ? res.data : null;
}

export interface AiModelRunStatsInfo {
  total_runs: number;
  schema_ok_runs: number;
  red_team_vetoes: number;
  avg_latency_ms: number;
  last_provider: string;
  last_model: string;
  last_run_utc: string;
}

export async function probeTwsPaperPort(): Promise<boolean> {
  const res = await tauriInvoke<boolean>("probe_tws_paper_port");
  return res ?? false;
}

export async function getAiModelRunStats(): Promise<AiModelRunStatsInfo | null> {
  return await tauriInvoke<AiModelRunStatsInfo>("get_ai_model_run_stats");
}

export async function getPaperAutostart(): Promise<boolean> {
  const res = await tauriInvoke<boolean>("get_paper_autostart");
  return res ?? true;
}

export async function setPaperAutostart(enabled: boolean): Promise<boolean> {
  const res = await tauriInvoke<boolean>("set_paper_autostart", { enabled });
  return res ?? enabled;
}

export async function getAutonomousDaemonStatus(): Promise<RustAutonomousDaemonStatus | null> {
  return await tauriInvoke<RustAutonomousDaemonStatus>("get_autonomous_daemon_status");
}

export async function triggerRustIntelCycle(): Promise<RustAutonomousDaemonStatus | null> {
  return await tauriInvoke<RustAutonomousDaemonStatus>("trigger_rust_intel_cycle");
}

export async function setRustIntelScanInterval(secs: number): Promise<number | null> {
  const clamped = Math.max(60, Math.min(1800, Math.round(secs)));
  return await tauriInvoke<number>("set_intel_scan_interval_secs", { secs: clamped });
}

const sessionAutoIngestedSymbols = new Set<string>();

/** AI 核验通过的新高优标的若不在 QTS 数据湖中，静默自动补拉近 1 年日线（同会话每标仅触发一次）。 */
export async function triggerQtsDataLakeAutoIngest(symbols: string[]): Promise<string[]> {
  const cleaned = Array.from(
    new Set(
      symbols
        .map((s) => s.trim().toUpperCase())
        .filter((s) => s && !PRIVATE_BLOCKLIST_SYMBOLS.has(s))
        .map((s) => normalizeQtsMarketSymbol(s))
        .filter((s) => /^[A-Z0-9][A-Z0-9.\-^]{0,15}$/.test(s) && !sessionAutoIngestedSymbols.has(s))
    )
  ).slice(0, 4);
  if (cleaned.length === 0) return [];
  const cat = await fetchQtsViaProxy<{ symbols: string[] }>("/v1/market/catalog");
  if (!cat.ok) return [];
  const existing = new Set((cat.data.symbols ?? []).map((s) => s.toUpperCase()));
  const missing = cleaned.filter((s) => !existing.has(s));
  for (const s of cleaned) {
    if (existing.has(s)) sessionAutoIngestedSymbols.add(s);
  }
  if (missing.length === 0) return [];
  const ingested: string[] = [];
  for (const sym of missing) {
    sessionAutoIngestedSymbols.add(sym);
    const res = await fetchQtsViaProxy<{ ok?: boolean }>("/v1/market/ingest", {
      method: "POST",
      body: JSON.stringify({
        symbols: [sym],
        interval: "1d",
        years: 2,
        provider: "ibkr",
        trigger: "manual",
      }),
    });
    if (res.ok) {
      ingested.push(sym);
    } else {
      // 请求失败（如 apid 尚未就绪或短暂网络波动）时回滚，允许后续扫描周期重试
      sessionAutoIngestedSymbols.delete(sym);
    }
  }
  return ingested;
}

export interface AiFactorBlockSpec {
  kind: "RETURN" | "VOLATILITY" | "SMA_DEVIATION" | "VOLUME_RATIO" | "MOMENTUM_RANK";
  window: number;
  weight: string;
}

export interface AiFactorProposalPayload {
  factor_id: string;
  version: string;
  hypothesis: string;
  warmup_days: number;
  blocks: AiFactorBlockSpec[];
}

export interface AiFactorDiscoverResponse {
  regime_hint: string;
  intel_themes: string[];
  symbols_used: string[];
  evaluated: number;
  validated_count: number;
  rejected_count: number;
  ai_submissions_today: number;
  total_trials: number;
  summary: string;
}

/** 触发 QTS 智能体自动因子挖掘与十步防前视回测筛选（支持附带大模型生成的声明式因子提案）。 */
export async function triggerQtsAutoDiscoverFactors(params: {
  symbols?: string[];
  max_candidates?: number;
  proposals?: AiFactorProposalPayload[];
}): Promise<AiFactorDiscoverResponse | null> {
  const res = await fetchQtsViaProxy<AiFactorDiscoverResponse>("/v1/factors/auto-discover", {
    method: "POST",
    body: JSON.stringify({
      symbols: params.symbols ?? [],
      max_candidates: params.max_candidates ?? 3,
      proposals: params.proposals ?? [],
      synthetic_fallback: false,
    }),
  });
  return res.ok ? res.data : null;
}

export async function fetchQtsResearchContext(): Promise<QtsResearchContextSnapshot> {
  const [catRes, expRes, facRes, strRes, v3Res, marsRes, loopRes, screenRes, gradRes] = await Promise.all([
    fetchQtsViaProxy<{ symbols: string[]; supported_intervals: string[] }>("/v1/market/catalog"),
    fetchQtsViaProxy<{ total_trials: number; preregistrations: unknown[] }>("/v1/experiments"),
    fetchQtsViaProxy<{ total_trials: number }>("/v1/factors"),
    fetchQtsViaProxy<{ strategies: { strategy_id: string; version: string; stage: string }[] }>(
      "/v1/strategies"
    ),
    fetchQtsViaProxy<QtsV3SnapshotBrief>("/v1/v3/snapshot"),
    fetchQtsViaProxy<MarsSnapshotSummary>("/v1/mars/snapshot"),
    fetchQtsViaProxy<QtsAutonomousLoopState>("/v1/mars/autopilot/state"),
    fetchQtsViaProxy<QtsValueTrendScreenReport>("/v1/v3/value-trend-screen?top_k=5"),
    fetchQtsViaProxy<QtsGraduationReport>("/v1/v3/graduation-report"),
  ]);
  const online = catRes.ok || expRes.ok || facRes.ok || strRes.ok || v3Res.ok;
  const marketSymbols = catRes.ok ? catRes.data.symbols : [];
  const supportedIntervals = catRes.ok
    ? catRes.data.supported_intervals
    : ["1m", "5m", "15m", "1h", "1d", "1w", "1M", "1y"];
  const totalFactorTrials = facRes.ok ? facRes.data.total_trials : 0;
  const totalExperimentTrials = expRes.ok ? expRes.data.total_trials : 0;
  const preregCount = expRes.ok ? expRes.data.preregistrations.length : 0;
  const activeStrategies = strRes.ok
    ? strRes.data.strategies
        .filter((s) => s.stage === "PAPER" || s.stage === "ASSISTED_LIVE" || s.stage === "LIMITED_AUTO_LIVE")
        .map((s) => `${s.strategy_id}@${s.version}(${s.stage})`)
    : [];
  const v3Line = v3Res.ok
    ? `- QTS v3.0 主力策略内核（S1 趋势 CTA + S2 11行业轮动 + S3 欧式定义风险 VRP）：L2 风险开关=${v3Res.data.regime.level}（z_NTL ${v3Res.data.regime.z_ntl.toFixed(2)} · 均相关 ${v3Res.data.regime.rho_bar.toFixed(2)}）· 资金档位=${v3Res.data.config.tier}（$${v3Res.data.config.nav_usd.toLocaleString()}）· 硬风控=${v3Res.data.risk_gate.mode}（放行 ${v3Res.data.risk_gate.approved_count} / 拦截 ${v3Res.data.risk_gate.rejected_count}）· 事件黑窗=${v3Res.data.event_mask.macro_blackout ? "宏观禁开" : "畅通"}（接入 ${v3Res.data.calendar_event_count} 条）· 数据覆盖 ${v3Res.data.data_coverage.ready_count}/${v3Res.data.data_coverage.required_total}${v3Res.data.dataset_version_hash ? ` · 快照指纹 ${v3Res.data.dataset_version_hash}` : ""}`
    : null;
  const marsLine = marsRes.ok
    ? `- MARS V4.0 辅助量化参考：${marsRes.data.regime.dominant_regime}（风险预算 ${(marsRes.data.regime.risk_scale * 100).toFixed(0)}% · 广度 ${(marsRes.data.breadth_above_sma60 * 100).toFixed(0)}% · 组合净敞口 ${(marsRes.data.portfolio.gross_exposure * 100).toFixed(0)}%）`
    : `- MARS V4.0 辅助多 Alpha 与组合 B 短线期权引擎就绪`;
  const loopFeedbackLine = loopRes.ok
    ? `- QTS 全自动量化闭环最新反馈：${loopRes.data.autonomous_enabled ? "运行中" : "已暂停"}（累计 ${loopRes.data.cycles_completed} 轮）· 最近因子验证通过 ${loopRes.data.last_factors_validated}/${loopRes.data.last_factors_submitted} · Shadow 裁决 ${loopRes.data.last_shadow_verdict ?? "待运行"}${typeof loopRes.data.last_challenger_sharpe === "number" ? `（Challenger Sharpe ${loopRes.data.last_challenger_sharpe.toFixed(2)}）` : ""} · 组合 B 0DTE 趋势买方=${loopRes.data.book_b_0dte_lockout ? `熔断锁定(${loopRes.data.book_b_0dte_consecutive_losses ?? 0}连亏)` : `自动待命(当日盈亏 $${(loopRes.data.book_b_0dte_daily_pnl_usd ?? 0).toFixed(0)})`} · LIVE 实盘硬锁`
    : null;

  const screenLine =
    screenRes.ok && screenRes.data.candidates.length > 0
      ? `- 资产宇宙右侧价值+趋势共振优选（扫 ${screenRes.data.scanned_count} / 优选 ${screenRes.data.right_side_count}）：${screenRes.data.candidates
          .slice(0, 5)
          .map((c) => `${c.symbol}(${c.composite_score}分·60d相对SPY ${c.rs_vs_spy_60d_pct >= 0 ? "+" : ""}${c.rs_vs_spy_60d_pct}%)`)
          .join("、")}`
      : null;
  const gradLine = gradRes.ok
    ? `- 模拟盘→初期实盘毕业考状态：${gradRes.data.overall_verdict}（${gradRes.data.sleeves.map((s) => `${s.id}=${s.status}`).join(" · ")}）`
    : null;

  const summaryText = online
    ? [
        `[QTS 实时投研与防过拟合门禁上下文]`,
        ...(v3Line ? [v3Line] : []),
        ...(screenLine ? [screenLine] : []),
        ...(gradLine ? [gradLine] : []),
        `- 历史行情数据湖可用标的(${marketSymbols.length})：${marketSymbols.slice(0, 12).join(", ") || "尚未入湖（可随时按需导入）"}；支持周期：${supportedIntervals.join("/")}`,
        `- 累计试验计数：因子库 ${totalFactorTrials} 次、策略实验库 ${totalExperimentTrials} 次（已预注册假设 ${preregCount} 份）`,
        `- 当前已登记策略：${activeStrategies.slice(0, 8).join("；") || "暂无"}`,
        marsLine,
        ...(loopFeedbackLine ? [loopFeedbackLine] : []),
        `- 强制防过拟合与防策略幻觉铁律：AI 策略可调参数不得超过 3 个、禁止自由代码因子（仅限声明式积木 <= 4 个）、必须先预注册经济假设再验证、必须通过 DSR(PSR>=0.95) + CPCV(PBO<=0.20) + 安慰剂置换(p<=0.01) + Lag-1 延迟检验 + 剔除 Top 3 极值日 + OOS 单次开封锁，严禁利用训练记忆事后诸葛亮。`,
      ].join("\n")
    : `[QTS 本地引擎未联机 · 仍须严格遵守防过拟合铁律：AI 策略参数 <= 3 个、先立假设后验证、禁止记忆泄漏与事后归因]`;

  return {
    online,
    marketSymbols,
    supportedIntervals,
    totalFactorTrials,
    totalExperimentTrials,
    preregCount,
    activeStrategies,
    summaryText,
  };
}

export interface QtsAutonomousLoopState {
  autonomous_enabled: boolean;
  running?: boolean;
  live_orders_locked: boolean;
  cycles_completed: number;
  last_tick_utc: string | null;
  last_decision_id: string | null;
  last_regime: string | null;
  last_risk_scale: number | null;
  last_options_marked: number;
  last_option_alerts: number;
  last_factor_discover_utc: string | null;
  last_factors_submitted: number;
  last_factors_validated: number;
  last_intel_themes: string[];
  last_auto_ingested?: string[];
  last_shadow_run_utc: string | null;
  last_shadow_run_id: string | null;
  last_shadow_verdict: string | null;
  last_challenger_sharpe: number | null;
  last_rolling_refit_utc?: string | null;
  drifted_strategies?: string[];
  forward_sim_equity?: number;
  forward_sim_return_pct?: number;
  forward_sim_positions?: number;
  forward_sim_trades?: number;
  book_b_0dte_auto_enabled?: boolean;
  book_b_0dte_lockout?: boolean;
  book_b_0dte_lockout_reason?: string | null;
  book_b_0dte_daily_pnl_usd?: number;
  book_b_0dte_consecutive_losses?: number;
  book_b_0dte_last_action?: string | null;
  paper_execution_online?: boolean;
  v3_l2_level?: "GREEN" | "YELLOW" | "RED" | null;
  v3_z_ntl?: number | null;
  v3_risk_mode?: string | null;
  v3_approved_count?: number;
  v3_calendar_connected?: boolean;
  v3_ready_symbols?: number;
  v3_required_symbols?: number;
  last_error: string | null;
}

export interface QtsForwardSimSnapshot {
  initial_equity: number;
  equity: number;
  peak_equity: number;
  cash: number;
  cumulative_return_pct: number;
  max_drawdown_pct: number;
  trade_count: number;
  last_decision_id: string | null;
  updated_at_utc: string | null;
  positions: Record<
    string,
    {
      shares: number;
      avg_cost: number;
      last_price: number;
      market_value: number;
      unrealized_pnl: number;
      target_weight?: number;
    }
  >;
  daily_curve: { day: string; equity: number; return_pct: number }[];
  live_orders_locked: boolean;
}

export interface QtsPendingInboxItem {
  item_type: "approval" | "shadow" | "alert";
  item_id: string;
  kind: string;
  severity: "info" | "warn" | "critical";
  title: string;
  summary: string;
  created_at: string;
  can_approve: boolean;
}

export interface QtsPendingInboxSnapshot {
  total_pending: number;
  items: QtsPendingInboxItem[];
  live_orders_locked: boolean;
}

export async function setAutonomousIntelEnabled(enabled: boolean): Promise<boolean> {
  const res = await tauriInvoke<boolean>("set_autonomous_intel_enabled", { enabled });
  return res ?? enabled;
}

export interface QtsLearningFeedback {
  as_of_utc: string;
  options_summary: {
    closed_count: number;
    wins: number;
    losses: number;
    win_rate: number | null;
    net_pnl_usd: number;
    recent_closed: {
      underlying: string;
      structure: string;
      direction: string;
      realized_pnl_usd: number;
      max_loss_usd: number;
      closed_at: string | null;
      close_reason: string;
    }[];
  };
  alpha_ranking: {
    strategy_id: string;
    samples: number;
    avg_net_pnl_usd: number;
    total_net_pnl_usd: number;
  }[];
  drift_alerts: {
    strategy_id: string;
    status: string;
    rolling_rank_ic: number;
    brier_score: number;
    reliability_multiplier: number;
    note: string;
  }[];
  refitted_at_utc?: string | null;
  forward_sim: {
    equity?: number;
    cumulative_return_pct?: number;
    max_drawdown_pct?: number;
    trade_count?: number;
    strategy_source?: string;
  };
  lessons: string[];
}

export async function fetchQtsLearningFeedback(): Promise<QtsLearningFeedback | null> {
  const res = await fetchQtsViaProxy<QtsLearningFeedback>("/v1/mars/learning-feedback", {
    cache: "no-store",
  });
  return res.ok ? res.data : null;
}

export async function triggerQtsRollingRefit(): Promise<{
  ok: boolean;
  refitted_at_utc?: string;
  sample_obs?: number;
  note?: string;
  error?: string;
}> {
  const res = await fetchQtsViaProxy<{
    refitted_at_utc?: string;
    sample_obs?: number;
    note?: string;
  }>("/v1/mars/rolling-refit", {
    method: "POST",
    cache: "no-store",
  });
  if (!res.ok) return { ok: false, error: res.error };
  return {
    ok: true,
    refitted_at_utc: res.data.refitted_at_utc,
    sample_obs: res.data.sample_obs,
    note: res.data.note,
  };
}

export async function fetchQtsAutonomousLoopState(): Promise<QtsAutonomousLoopState | null> {
  const res = await fetchQtsViaProxy<QtsAutonomousLoopState>("/v1/mars/autopilot/state", {
    cache: "no-store",
  });
  return res.ok ? res.data : null;
}

export async function fetchQtsForwardSim(): Promise<QtsForwardSimSnapshot | null> {
  const res = await fetchQtsViaProxy<QtsForwardSimSnapshot>("/v1/mars/autopilot/forward-sim", {
    cache: "no-store",
  });
  return res.ok ? res.data : null;
}

export async function fetchQtsPendingInbox(): Promise<QtsPendingInboxSnapshot | null> {
  const res = await fetchQtsViaProxy<QtsPendingInboxSnapshot>("/v1/mars/autopilot/inbox", {
    cache: "no-store",
  });
  return res.ok ? res.data : null;
}

export async function resolveQtsInboxItem(params: {
  itemType: "approval" | "shadow";
  itemId: string;
  approve: boolean;
  reason?: string;
}): Promise<{ ok: boolean; status?: string; error?: string }> {
  const qs = new URLSearchParams({
    item_type: params.itemType,
    item_id: params.itemId,
    approve: params.approve ? "true" : "false",
    reason: params.reason ?? "",
  });
  const res = await fetchQtsViaProxy<{ ok?: boolean; status?: string }>(
    `/v1/mars/autopilot/inbox/resolve?${qs.toString()}`,
    { method: "POST" }
  );
  if (!res.ok) return { ok: false, error: res.error };
  return { ok: Boolean(res.data.ok ?? true), status: res.data.status };
}

export async function toggleQtsAutonomousLoop(
  enabled: boolean
): Promise<QtsAutonomousLoopState | null> {
  const res = await fetchQtsViaProxy<QtsAutonomousLoopState>(
    `/v1/mars/autopilot/toggle?enabled=${enabled ? "true" : "false"}`,
    { method: "POST" }
  );
  return res.ok ? res.data : null;
}

export interface QtsV3SnapshotBrief {
  as_of: string;
  dataset_version_hash?: string;
  live_orders_locked: boolean;
  kill_switch_active?: boolean;
  account_source?: string;
  residual_cash_weight?: number;
  calendar_bridge_connected: boolean;
  calendar_event_count: number;
  data_coverage: {
    required_total: number;
    ready_count: number;
    missing_symbols: string[];
  };
  config: {
    tier: string;
    nav_usd: number;
    budget_s1: number;
    budget_s2: number;
    budget_s3: number;
  };
  regime: {
    level: "GREEN" | "YELLOW" | "RED";
    z_ntl: number;
    rho_bar: number;
    downgrade_streak_days: number;
  };
  event_mask: {
    macro_blackout: boolean;
    blocked_symbols: string[];
  };
  risk_gate: {
    approved_count: number;
    rejected_count: number;
    mode: string;
    margin_ratio: number;
    diagnostics?: {
      daily_pnl_pct?: number;
      drawdown_from_hwm?: number;
      cum_option_loss_nav?: number;
      daily_loss_limit_pct?: number;
      drawdown_hard_limit_pct?: number;
      option_total_limit_pct?: number;
    };
  };
  strategy_summary: {
    s1_kalman_cta: { raw_count: number; approved_count: number; carrier_mode: string };
    s2_sector_crowding: { raw_count: number; approved_count: number };
    s3_options_vrp: { raw_count: number; approved_count: number; underlying: string; blocked_reason?: string | null };
  };
  approved_signals: {
    strategy: string;
    direction: number;
    target_weight: number;
    strength: number;
    max_loss_nav_pct: number;
    legs: { instrument: string; asset_class: string; ratio: number; strike?: number | null; right?: string | null }[];
  }[];
}

export async function fetchQtsV3Snapshot(tier?: "standard_paper" | "micro_live"): Promise<QtsV3SnapshotBrief | null> {
  const qs = tier ? `?tier=${tier}` : "";
  const res = await fetchQtsViaProxy<QtsV3SnapshotBrief>(`/v1/v3/snapshot${qs}`, {
    cache: "no-store",
  });
  return res.ok ? res.data : null;
}

export async function triggerQtsV3Validation(): Promise<{
  ok: boolean;
  v1Passed?: boolean;
  v3Robust?: boolean;
  v4Viable?: boolean;
  datasetHash?: string;
  symbolsCount?: number;
}> {
  const res = await fetchQtsViaProxy<{
    dataset_version_hash?: string;
    symbols_tested?: string[];
    overall_gate_summary?: { v1_passed?: boolean; v3_robust?: boolean; v4_s3_viable?: boolean };
  }>("/v1/v3/validate?base_cost_bps=10&n_perturb=8", { method: "POST" });
  if (!res.ok) return { ok: false };
  return {
    ok: true,
    v1Passed: Boolean(res.data.overall_gate_summary?.v1_passed),
    v3Robust: Boolean(res.data.overall_gate_summary?.v3_robust),
    v4Viable: Boolean(res.data.overall_gate_summary?.v4_s3_viable),
    datasetHash: res.data.dataset_version_hash,
    symbolsCount: res.data.symbols_tested?.length ?? 0,
  };
}

export async function fetchQtsSpyDailyBars(): Promise<{ date: string; close: number }[]> {
  const startDt = new Date(Date.now() - 520 * 86_400_000).toISOString().slice(0, 10);
  const res = await fetchQtsViaProxy<{ bars?: { end?: string; close?: number | string }[] }>(
    `/v1/market/bars?symbol=SPY&interval=1d&start=${startDt}&limit=520`,
    { cache: "no-store" }
  );
  if (!res.ok || !Array.isArray(res.data?.bars)) return [];
  return res.data.bars
    .map((b) => ({ date: String(b.end ?? "").slice(0, 10), close: Number(b.close) }))
    .filter((b) => b.date.length === 10 && Number.isFinite(b.close) && b.close > 0);
}

export async function saveTearSheetHtmlToDisk(
  filename: string,
  html: string
): Promise<{ ok: boolean; path?: string; error?: string }> {
  try {
    const w = window as unknown as {
      __TAURI_INTERNALS__?: { invoke: (c: string, a?: Record<string, unknown>) => Promise<string> };
    };
    if (w.__TAURI_INTERNALS__?.invoke) {
      const savedPath = await w.__TAURI_INTERNALS__.invoke("save_tearsheet_html", {
        filename,
        html,
      });
      return { ok: true, path: savedPath };
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  try {
    const blob = new Blob([html], { type: "text/html;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
    return { ok: true, path: filename };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function triggerQtsAutonomousFullCycle(): Promise<{
  ok: boolean;
  state?: QtsAutonomousLoopState;
  error?: string;
}> {
  const res = await fetchQtsViaProxy<QtsAutonomousLoopState>("/v1/mars/autopilot/full-cycle", {
    method: "POST",
  });
  if (!res.ok) return { ok: false, error: res.error };
  return { ok: true, state: res.data };
}

export interface QtsValueTrendCandidate {
  symbol: string;
  composite_score: number;
  stage: string;
  last_close: number;
  above_sma60: boolean;
  above_sma200: boolean;
  ma_aligned: boolean;
  ret_20d_pct: number;
  ret_60d_pct: number;
  rs_vs_spy_60d_pct: number;
  drawdown_60d_pct: number;
  ann_vol_60d_pct: number;
  fcos_catalyst_score: number;
  fcos_verified: boolean;
}

export interface QtsValueTrendScreenReport {
  as_of_utc: string;
  scanned_count: number;
  eligible_count: number;
  right_side_count: number;
  benchmark_ret_60d_pct: number;
  candidates: QtsValueTrendCandidate[];
  summary_zh: string;
}

export interface QtsGraduationSleeve {
  id: string;
  name: string;
  status: "PASS" | "IN_PROGRESS" | "BLOCKED";
  progress_pct: number;
  metrics: Record<string, unknown>;
  note: string;
}

export interface QtsGraduationReport {
  as_of_utc: string;
  live_orders_locked: boolean;
  overall_verdict: "READY_FOR_MICRO_LIVE" | "PAPER_PROVING" | "HOLD_REVIEW";
  overall_summary_zh: string;
  account_source: string;
  kill_switch_active: boolean;
  sleeves: QtsGraduationSleeve[];
}

export async function fetchQtsValueTrendScreen(topK = 12): Promise<QtsValueTrendScreenReport | null> {
  const res = await fetchQtsViaProxy<QtsValueTrendScreenReport>(
    `/v1/v3/value-trend-screen?top_k=${Math.max(3, Math.min(30, Math.floor(topK)))}`,
    { cache: "no-store" }
  );
  return res.ok ? res.data : null;
}

export async function fetchQtsGraduationReport(): Promise<QtsGraduationReport | null> {
  const res = await fetchQtsViaProxy<QtsGraduationReport>("/v1/v3/graduation-report", {
    cache: "no-store",
  });
  return res.ok ? res.data : null;
}

export interface WebhookConfigView {
  enabled: boolean;
  provider: "feishu" | "dingtalk" | "wecom" | "telegram" | "custom";
  telegram_chat_id: string;
  has_url: boolean;
  masked_url: string;
  notify_halt: boolean;
  notify_0dte_lockout: boolean;
  notify_daily_review: boolean;
  notify_weekly_review: boolean;
  notify_premarket_selfheal: boolean;
}

export interface WebhookConfigSaveInput {
  enabled: boolean;
  provider: string;
  webhook_url?: string | null;
  clear_url?: boolean;
  telegram_chat_id?: string;
  notify_halt: boolean;
  notify_0dte_lockout: boolean;
  notify_daily_review: boolean;
  notify_weekly_review: boolean;
  notify_premarket_selfheal: boolean;
}

export interface WebhookSendResult {
  ok: boolean;
  skipped: boolean;
  status_code: number;
  message: string;
}

const DEFAULT_WEBHOOK_VIEW: WebhookConfigView = {
  enabled: false,
  provider: "feishu",
  telegram_chat_id: "",
  has_url: false,
  masked_url: "",
  notify_halt: true,
  notify_0dte_lockout: true,
  notify_daily_review: true,
  notify_weekly_review: true,
  notify_premarket_selfheal: true,
};

export async function getWebhookConfig(): Promise<WebhookConfigView> {
  const res = await tauriInvoke<WebhookConfigView>("get_webhook_config");
  return res ?? DEFAULT_WEBHOOK_VIEW;
}

export async function saveWebhookConfig(
  input: WebhookConfigSaveInput
): Promise<{ ok: true; data: WebhookConfigView } | { ok: false; error: string }> {
  try {
    const w = window as unknown as {
      __TAURI_INTERNALS__?: {
        invoke: (c: string, a?: Record<string, unknown>) => Promise<WebhookConfigView>;
      };
    };
    if (!w.__TAURI_INTERNALS__?.invoke) {
      return { ok: false, error: "仅在 FCOS 桌面客户端可用（依赖 Windows DPAPI 加密库）" };
    }
    const data = await w.__TAURI_INTERNALS__.invoke("save_webhook_config", { input });
    return { ok: true, data };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function sendFcosWebhookAlert(
  eventKind: "halt" | "lockout_0dte" | "daily_review" | "weekly_review" | "premarket_selfheal" | "test",
  title: string,
  body: string,
  forceTest = false
): Promise<WebhookSendResult> {
  const res = await tauriInvoke<WebhookSendResult>("send_webhook_notification", {
    eventKind,
    title,
    body,
    forceTest,
  });
  return (
    res ?? {
      ok: false,
      skipped: true,
      status_code: 0,
      message: "仅在桌面端支持 Webhook 推送",
    }
  );
}

export interface TickerProfileLookupResult {
  found: boolean;
  ticker: string;
  issuer: string;
  exchange: string;
  group: string;
  asset_type: "EQUITY" | "ETF";
  source: string;
  suggestion_ticker: string;
  suggestion_issuer: string;
}

export async function lookupTickerProfile(ticker: string): Promise<TickerProfileLookupResult | null> {
  const clean = ticker.trim().toUpperCase();
  if (!clean) return null;
  const res = await tauriInvoke<TickerProfileLookupResult>("lookup_ticker_profile", { ticker: clean });
  return res ?? null;
}

export interface EtfHoldingItem {
  symbol: string;
  name: string;
  weight_pct: number;
}

export interface EtfHoldingsFetchResult {
  ok: boolean;
  etf_ticker: string;
  holdings: EtfHoldingItem[];
  source: string;
  as_of: string;
  cached: boolean;
  fetched_epoch_sec: number;
  message: string;
}

export async function fetchEtfHoldings(
  etfTicker: string,
  forceRefresh = false
): Promise<EtfHoldingsFetchResult | null> {
  const clean = etfTicker.trim().toUpperCase();
  if (!clean) return null;
  const res = await tauriInvoke<EtfHoldingsFetchResult>("fetch_etf_holdings", {
    etfTicker: clean,
    forceRefresh,
  });
  return res ?? null;
}

export interface CompanyFundamentals {
  name: string;
  country: string;
  industry: string;
  exchange: string;
  ipo: string;
  weburl: string;
  market_cap_musd: number | null;
  shares_outstanding_m: number | null;
  pe_ttm: number | null;
  pb_annual: number | null;
  ps_ttm: number | null;
  gross_margin_ttm: number | null;
  net_margin_ttm: number | null;
  roe_ttm: number | null;
  revenue_growth_yoy: number | null;
  eps_growth_yoy: number | null;
  week52_high: number | null;
  week52_low: number | null;
  beta: number | null;
  dividend_yield_pct: number | null;
  dividend_per_share_annual: number | null;
  payout_ratio_ttm: number | null;
  dividend_growth_5y: number | null;
}

export interface AnalystRecommendationPeriod {
  period: string;
  strong_buy: number;
  buy: number;
  hold: number;
  sell: number;
  strong_sell: number;
}

export interface CompanyFilingItem {
  form: string;
  filed_date: string;
  report_date: string;
  description: string;
  url: string;
  source: string;
  items?: string[];
  item_summary?: string;
  insider_signal?: string;
  insider_detail?: string;
  impact_level?: string;
}

export interface PolymarketSignal {
  id: string;
  question: string;
  category: string;
  yes_prob_pct: number;
  change_24h_pct: number;
  volume_24h_usd: number;
  liquidity_usd: number;
  url: string;
  related_tickers: string[];
  is_alert: boolean;
}

export interface GdeltPulseItem {
  ticker: string;
  query: string;
  article_count_24h: number;
  spike_level: string;
  sentiment_bias: string;
  top_headline: string;
  top_url: string;
  domains: string[];
}

export interface OsintRadarSnapshot {
  ok: boolean;
  fetched_at: string;
  polymarket: PolymarketSignal[];
  gdelt_pulses: GdeltPulseItem[];
  sources: string[];
  error: string;
}

export async function fetchOsintRadarSnapshot(
  symbols: string[] = [],
  force = false
): Promise<OsintRadarSnapshot | null> {
  const res = await tauriInvoke<OsintRadarSnapshot>("fetch_osint_radar_snapshot", {
    symbols,
    force,
  });
  return res ?? null;
}

export interface CompanyEarningsItem {
  period: string;
  actual: number | null;
  estimate: number | null;
  surprise_pct: number | null;
}

export interface CompanyNewsItem {
  headline: string;
  summary: string;
  source: string;
  url: string;
  datetime: string;
  is_analyst_report: boolean;
  institution: string;
}

export interface CompanyDossierResult {
  ok: boolean;
  ticker: string;
  fetched_at: string;
  fundamentals: CompanyFundamentals;
  recommendations: AnalystRecommendationPeriod[];
  earnings: CompanyEarningsItem[];
  next_earnings_date: string;
  filings: CompanyFilingItem[];
  news: CompanyNewsItem[];
  note: string;
}

export async function fetchCompanyDossier(
  ticker: string,
  forceRefresh = false
): Promise<CompanyDossierResult | null> {
  const clean = ticker.trim().toUpperCase();
  if (!clean) return null;
  const res = await tauriInvoke<CompanyDossierResult>("fetch_company_dossier", {
    ticker: clean,
    forceRefresh,
  });
  return res ?? null;
}

export interface QtsSectorRotationItem {
  symbol: string;
  name_zh: string;
  name_en: string;
  group: "risk_on" | "risk_off" | "cyclical";
  last: number;
  change_pct: number;
  ret_5d_pct: number;
  rvol: number;
  flow_score: number;
  flow_state: "INFLOW" | "OUTFLOW" | "NEUTRAL";
  rs_ratio: number;
  rs_momentum: number;
  quadrant: "LEADING" | "WEAKENING" | "LAGGING" | "IMPROVING";
}

export interface QtsSectorRotationSnapshot {
  as_of_utc: string;
  as_of_day: string;
  data_mode: "live_ibkr" | "live_delayed" | "lake_eod";
  data_source: string;
  benchmark: { symbol: string; last: number; change_pct: number; ret_5d_pct: number };
  risk_appetite: {
    stance: "RISK_ON" | "RISK_OFF" | "ROTATION";
    stance_zh: string;
    spread_pct: number;
    flow_spread: number;
  };
  summary: {
    top_inflow: string[];
    top_outflow: string[];
    leading: string[];
    improving: string[];
    headline_zh: string;
  };
  sectors: QtsSectorRotationItem[];
}

let _cachedSectorRot: { at: number; data: QtsSectorRotationSnapshot } | null = (() => {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem("fcos_qts_sector_rotation_v1");
    if (!raw) return null;
    const parsed = JSON.parse(raw) as QtsSectorRotationSnapshot;
    if (parsed && Array.isArray(parsed.sectors) && parsed.sectors.length > 0) {
      return { at: 0, data: parsed };
    }
  } catch {
    // ignore parse error
  }
  return null;
})();

export async function fetchQtsSectorRotation(force = false): Promise<QtsSectorRotationSnapshot | null> {
  if (!force && _cachedSectorRot && _cachedSectorRot.at > 0 && Date.now() - _cachedSectorRot.at < 20_000) {
    return _cachedSectorRot.data;
  }
  const res = await fetchQtsViaProxy<QtsSectorRotationSnapshot>("/v1/market/sector-rotation", {
    cache: "no-store",
  });
  if (!res.ok || !res.data || !Array.isArray(res.data.sectors)) {
    return _cachedSectorRot?.data ?? null;
  }
  _cachedSectorRot = { at: Date.now(), data: res.data };
  try {
    localStorage.setItem("fcos_qts_sector_rotation_v1", JSON.stringify(res.data));
  } catch {
    // ignore storage quota
  }
  return res.data;
}

export interface QtsDarkpoolOvernightItem {
  symbol: string;
  regular_price: number | null;
  extended_price: number | null;
  day_change_pct: number | null;
  overnight_gap_pct: number | null;
  gap_alert: boolean;
  extended_source: string;
  dpi_pct: number | null;
  dpi_5d_avg: number | null;
  dpi_delta_5d: number | null;
  dpi_zscore: number | null;
  short_exempt_pct: number;
  off_exchange_vol: number;
  darkpool_signal: "ACCUMULATION" | "DISTRIBUTION" | "NEUTRAL" | "NONE";
  darkpool_signal_zh: string;
  history_5d: { date: string; dpi_pct: number; off_exchange_vol: number }[];
}

export interface QtsDarkpoolOvernightSnapshot {
  as_of_utc: string;
  finra_as_of_date: string;
  session: {
    code: string;
    label_zh: string;
    label_en: string;
    et_time: string;
    is_extended: boolean;
    is_weekend: boolean;
  };
  data_sources: string[];
  realtime_overnight_active: boolean;
  market_dix: {
    dix_pct: number | null;
    dix_5d_avg: number | null;
    stance: string;
    stance_zh: string;
    history: { date: string; dix_pct: number }[];
  };
  crypto_24x7: { symbol: string; name_zh: string; last: number; change_24h_pct: number | null }[];
  alerts: { symbol: string; kind: string; summary_zh: string; dpi_pct: number | null; overnight_gap_pct: number | null }[];
  items: QtsDarkpoolOvernightItem[];
  refreshing: boolean;
}

const DARKPOOL_LS_KEY = "fcos_qts_darkpool_overnight_v1";
const _darkpoolMemCache = new Map<string, { at: number; data: QtsDarkpoolOvernightSnapshot }>();

export async function fetchQtsDarkpoolOvernight(
  symbols?: string[],
  force = false
): Promise<QtsDarkpoolOvernightSnapshot | null> {
  const norm = (symbols ?? [])
    .map((s) => s.trim().toUpperCase())
    .filter((s) => Boolean(s) && !s.startsWith("^"))
    .slice(0, 20);
  const key = norm.join(",");
  const hit = _darkpoolMemCache.get(key);
  if (!force && hit && Date.now() - hit.at < 45_000) {
    return hit.data;
  }
  const qs = new URLSearchParams();
  if (key) qs.set("symbols", key);
  if (force) qs.set("refresh", "true");
  const path = qs.toString() ? `/v1/market/darkpool-overnight?${qs.toString()}` : "/v1/market/darkpool-overnight";
  const res = await fetchQtsViaProxy<QtsDarkpoolOvernightSnapshot>(path, { cache: "no-store" });
  if (!res.ok || !res.data || !Array.isArray(res.data.items)) {
    return hit?.data ?? null;
  }
  _darkpoolMemCache.set(key, { at: Date.now(), data: res.data });
  // 全自选/默认快照写入 localStorage，供 AI 终端、盘前预判与抽屉 0ms 读取
  if (!key || norm.length >= 3) {
    try {
      localStorage.setItem(DARKPOOL_LS_KEY, JSON.stringify(res.data));
    } catch {
      // ignore quota
    }
  }
  return res.data;
}

export interface QtsKronosConfigResponse {
  config: {
    enabled: boolean;
    engine_mode: "AUTO" | "LITE_MC_CONE" | "KRONOS_MINI" | "KRONOS_SMALL";
    sample_count: number;
    horizon_bars: number;
    inject_into_mars: boolean;
    local_model_dir: string;
    hf_endpoint: string;
  };
  runtime: {
    os: string;
    arch: string;
    is_apple_silicon: boolean;
    accelerator: string;
    accelerator_label: string;
    torch_installed: boolean;
    neural_ready: boolean;
    effective_engine: string;
    setup_command: string;
  };
}

export async function fetchQtsKronosConfig(): Promise<QtsKronosConfigResponse | null> {
  const res = await fetchQtsViaProxy<QtsKronosConfigResponse>("/v1/kronos/config", { cache: "no-store" });
  return res.ok ? res.data : null;
}

export async function updateQtsKronosConfig(
  patch: Partial<QtsKronosConfigResponse["config"]>
): Promise<QtsKronosConfigResponse | null> {
  const res = await fetchQtsViaProxy<QtsKronosConfigResponse>("/v1/kronos/config", {
    method: "PUT",
    body: JSON.stringify(patch),
  });
  return res.ok ? res.data : null;
}
