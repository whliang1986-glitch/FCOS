import { useEffect, useRef, useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import {
  X,
  Building2,
  Tag,
  GitBranch,
  Newspaper,
  ArrowRight,
  Plus,
  Cpu,
  StickyNote,
  Zap,
  Download,
  BookmarkPlus,
  RefreshCw,
  FileText,
  ExternalLink,
  TrendingUp,
  Coins,
  BookOpen,
} from "lucide-react";
import {
  BriefingEntry,
  GraphRelationItem,
  IndustryTagItem,
  TaggedEntityItem,
  UniverseAsset,
} from "../data/fcosData";
import { AppLanguage, UIStrings, pickLang } from "../i18n/translations";
import { getEditLogs, recordEditLog } from "../utils/editHistory";
import { isEtfAsset } from "../utils/universeLinkage";
import { openSafeExternalUrl } from "../utils/urlSafety";
import {
  CompanyDossierResult,
  EtfHoldingItem,
  fetchCompanyDossier,
  fetchEtfHoldings,
  fetchQtsDarkpoolOvernight,
  fetchQtsExperiments,
  fetchUnifiedMarketQuotes,
  listMarketIngestJobs,
  MarketIngestJobInfo,
  QtsDarkpoolOvernightItem,
  QtsDarkpoolOvernightSnapshot,
  QtsExperimentPreregInfo,
  UnifiedQuoteItem,
} from "../utils/qtsBridge";

interface EntityDrawerProps {
  language?: AppLanguage;
  asset: UniverseAsset | null;
  inUniverse?: boolean;
  allTags: IndustryTagItem[];
  tagMappings: Record<string, TaggedEntityItem[]>;
  relations: GraphRelationItem[];
  briefings: BriefingEntry[];
  drawerStrings: UIStrings["drawer"];
  onClose: () => void;
  onChangeTier: (ticker: string, tier: UniverseAsset["tier"]) => void;
  onChangeStatus: (ticker: string, status: UniverseAsset["status"]) => void;
  onAddToUniverse?: (asset: UniverseAsset) => void;
  onSelectTag: (slug: string) => void;
  onOpenAddTagModal: (ticker: string) => void;
  onJumpQts?: (page: string, symbol?: string) => void;
  onToast?: (msg: string) => void;
}

type DrawerTab = "overview" | "intel" | "related" | "runs" | "notes";
type IntelFilter = "all" | "filings" | "research" | "news";

interface LocalKnowledgeDocRef {
  id: string;
  title: string;
  category?: string;
  summary?: string;
  ticker?: string;
  tickers?: string[];
  date?: string;
  updatedAt?: string;
}

function fmtNum(v: number | null | undefined, digits = 2, suffix = ""): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  return `${v.toFixed(digits)}${suffix}`;
}

function fmtMarketCap(musd: number | null | undefined): string {
  if (musd === null || musd === undefined || !Number.isFinite(musd) || musd <= 0) return "—";
  if (musd >= 1_000_000) return `$${(musd / 1_000_000).toFixed(2)}T`;
  if (musd >= 1_000) return `$${(musd / 1_000).toFixed(2)}B`;
  return `$${musd.toFixed(0)}M`;
}

function safeHttpsUrl(url?: string): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  if (/^https:\/\//i.test(trimmed)) return trimmed;
  return null;
}

function loadLocalKnowledgeDocsForTicker(ticker: string): LocalKnowledgeDocRef[] {
  try {
    const raw = localStorage.getItem("fcos_knowledge_items_v2");
    if (!raw) return [];
    const parsed = JSON.parse(raw) as LocalKnowledgeDocRef[];
    if (!Array.isArray(parsed)) return [];
    const tk = ticker.trim().toUpperCase();
    return parsed
      .filter((doc) => {
        const fromArr = Array.isArray(doc.tickers)
          ? doc.tickers.map((t) => String(t).trim().toUpperCase())
          : [];
        const fromStr =
          typeof doc.ticker === "string"
            ? doc.ticker
                .split(/[,，\s/;]+/)
                .map((t) => t.replace(/^\$/, "").trim().toUpperCase())
                .filter(Boolean)
            : [];
        if (fromArr.includes(tk) || fromStr.includes(tk)) return true;
        const text = `${doc.title || ""} ${doc.summary || ""}`.toUpperCase();
        return new RegExp(`(^|[^A-Z0-9])${tk.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^A-Z0-9]|$)`).test(text);
      })
      .slice(0, 8);
  } catch {
    return [];
  }
}

const DOSSIER_CACHE_TTL_MS = 30 * 60 * 1000;
const DOSSIER_CACHE_MAX_SIZE = 100;
const DOSSIER_UI_CACHE = new Map<string, { data: CompanyDossierResult; cachedAt: number }>();
const ETF_UI_CACHE = new Map<string, { holdings: EtfHoldingItem[]; source: string; cachedAt: number }>();

function readDossierUiCache(key: string): CompanyDossierResult | null {
  const hit = DOSSIER_UI_CACHE.get(key);
  if (!hit) return null;
  if (Date.now() - hit.cachedAt > DOSSIER_CACHE_TTL_MS) {
    DOSSIER_UI_CACHE.delete(key);
    return null;
  }
  return hit.data;
}

function writeDossierUiCache(key: string, data: CompanyDossierResult): void {
  if (!data.ok) return;
  if (DOSSIER_UI_CACHE.size >= DOSSIER_CACHE_MAX_SIZE && !DOSSIER_UI_CACHE.has(key)) {
    const oldest = DOSSIER_UI_CACHE.keys().next().value;
    if (oldest) DOSSIER_UI_CACHE.delete(oldest);
  }
  DOSSIER_UI_CACHE.set(key, { data, cachedAt: Date.now() });
}

function readEtfUiCache(key: string): { holdings: EtfHoldingItem[]; source: string } | null {
  const hit = ETF_UI_CACHE.get(key);
  if (!hit) return null;
  if (Date.now() - hit.cachedAt > DOSSIER_CACHE_TTL_MS) {
    ETF_UI_CACHE.delete(key);
    return null;
  }
  return { holdings: hit.holdings, source: hit.source };
}

function writeEtfUiCache(key: string, holdings: EtfHoldingItem[], source: string): void {
  if (ETF_UI_CACHE.size >= DOSSIER_CACHE_MAX_SIZE && !ETF_UI_CACHE.has(key)) {
    const oldest = ETF_UI_CACHE.keys().next().value;
    if (oldest) ETF_UI_CACHE.delete(oldest);
  }
  ETF_UI_CACHE.set(key, { holdings, source, cachedAt: Date.now() });
}

export function EntityDrawer({
  language = "zh-CN",
  asset,
  inUniverse = true,
  allTags,
  tagMappings,
  relations,
  briefings,
  drawerStrings,
  onClose,
  onChangeTier,
  onChangeStatus,
  onAddToUniverse,
  onSelectTag,
  onOpenAddTagModal,
  onJumpQts,
  onToast,
}: EntityDrawerProps) {
  const [tab, setTab] = useState<DrawerTab>("overview");
  const [intelFilter, setIntelFilter] = useState<IntelFilter>("all");
  const [runsLoading, setRunsLoading] = useState(false);
  const [darkpoolSnap, setDarkpoolSnap] = useState<QtsDarkpoolOvernightSnapshot | null>(null);
  const [darkpoolItem, setDarkpoolItem] = useState<QtsDarkpoolOvernightItem | null>(null);
  const [qtsPreregs, setQtsPreregs] = useState<QtsExperimentPreregInfo[]>([]);
  const [qtsJobs, setQtsJobs] = useState<MarketIngestJobInfo[]>([]);
  const [liveQuote, setLiveQuote] = useState<UnifiedQuoteItem | null>(null);
  const [dossier, setDossier] = useState<CompanyDossierResult | null>(null);
  const [dossierLoading, setDossierLoading] = useState(false);
  const [etfHoldings, setEtfHoldings] = useState<EtfHoldingItem[]>([]);
  const [etfSource, setEtfSource] = useState("");
  const [noteMap, setNoteMap] = useState<Record<string, string>>(() => {
    try {
      const saved = localStorage.getItem("fcos_entity_notes_v1");
      if (saved) return JSON.parse(saved) as Record<string, string>;
    } catch {
      // ignore
    }
    return {};
  });

  useEffect(() => {
    const timer = window.setTimeout(() => {
      try {
        localStorage.setItem("fcos_entity_notes_v1", JSON.stringify(noteMap));
      } catch {
        // ignore quota error
      }
    }, 300);
    return () => window.clearTimeout(timer);
  }, [noteMap]);

  const noteText = asset ? noteMap[asset.ticker] ?? "" : "";
  const setNoteText = (val: string) => {
    if (!asset) return;
    setNoteMap((prev) => ({ ...prev, [asset.ticker]: val }));
  };

  const activeTickerRef = useRef<string>("");
  const dossierReqSeqRef = useRef<number>(0);

  const loadDossier = (tk: string, isEtf: boolean, force = false) => {
    const key = tk.toUpperCase();
    const seq = ++dossierReqSeqRef.current;
    setDossierLoading(true);
    void Promise.all([
      fetchCompanyDossier(tk, force),
      isEtf ? fetchEtfHoldings(tk, force) : Promise.resolve(null),
    ])
      .then(([dos, etfRes]) => {
        if (seq !== dossierReqSeqRef.current || activeTickerRef.current !== key) return;
        if (dos) {
          if (dos.ok) {
            writeDossierUiCache(key, dos);
            setDossier(dos);
          } else {
            setDossier((prev) => prev ?? dos);
          }
        }
        if (etfRes?.ok) {
          const top = etfRes.holdings.slice(0, 12);
          const src = `${etfRes.source} · ${etfRes.as_of}`;
          writeEtfUiCache(key, top, src);
          setEtfHoldings(top);
          setEtfSource(src);
        } else if (force) {
          setEtfHoldings([]);
          setEtfSource("");
        }
      })
      .finally(() => {
        if (seq === dossierReqSeqRef.current && activeTickerRef.current === key) {
          setDossierLoading(false);
        }
      });
  };

  useEffect(() => {
    const seq = ++dossierReqSeqRef.current;
    if (!asset) {
      activeTickerRef.current = "";
      setLiveQuote(null);
      setDossier(null);
      setEtfHoldings([]);
      setDarkpoolItem(null);
      setQtsPreregs([]);
      setQtsJobs([]);
      return;
    }
    setTab("overview");
    setIntelFilter("all");
    let alive = true;
    const key = asset.ticker.toUpperCase();
    activeTickerRef.current = key;
    const isEtf = isEtfAsset(asset);
    const cachedDos = readDossierUiCache(key);
    const cachedEtf = isEtf ? readEtfUiCache(key) : null;
    // 切换标的立即清空上一标的异步数据，杜绝串台残影
    setLiveQuote(null);
    setDarkpoolItem(null);
    setQtsPreregs([]);
    setQtsJobs([]);
    setDossier(cachedDos);
    setEtfHoldings(cachedEtf?.holdings ?? []);
    setEtfSource(cachedEtf?.source ?? "");
    setDossierLoading(!cachedDos && (!isEtf || !cachedEtf));
    void Promise.all([
      fetchUnifiedMarketQuotes([asset.ticker]),
      fetchCompanyDossier(asset.ticker, false),
      isEtf ? fetchEtfHoldings(asset.ticker, false) : Promise.resolve(null),
      fetchQtsDarkpoolOvernight([asset.ticker], false),
    ])
      .then(([batch, dos, etfRes, dpSnap]) => {
        if (!alive || seq !== dossierReqSeqRef.current || activeTickerRef.current !== key) return;
        setLiveQuote(batch?.quotes[0] ?? null);
        if (dpSnap) {
          setDarkpoolSnap(dpSnap);
          const found = dpSnap.items.find((x) => x.symbol.toUpperCase() === key) ?? null;
          setDarkpoolItem(found);
        }
        if (dos) {
          if (dos.ok) {
            writeDossierUiCache(key, dos);
            setDossier(dos);
          } else if (!cachedDos) {
            setDossier(dos);
          }
        }
        if (etfRes?.ok) {
          const top = etfRes.holdings.slice(0, 12);
          const src = `${etfRes.source} · ${etfRes.as_of}`;
          writeEtfUiCache(key, top, src);
          setEtfHoldings(top);
          setEtfSource(src);
        } else if (!cachedEtf) {
          setEtfHoldings([]);
          setEtfSource("");
        }
      })
      .finally(() => {
        if (alive && seq === dossierReqSeqRef.current) setDossierLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [asset?.ticker]);

  useEffect(() => {
    if (!asset) return;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [asset, onClose]);

  useEffect(() => {
    if (!asset || tab !== "runs") return;
    let alive = true;
    const tk = asset.ticker.toUpperCase();
    setRunsLoading(true);
    void Promise.all([fetchQtsExperiments(), listMarketIngestJobs(15)])
      .then(([exps, jobsRes]) => {
        if (!alive) return;
        setQtsPreregs(exps.filter((e) => e.universe.map((u) => u.toUpperCase()).includes(tk)));
        setQtsJobs(
          jobsRes.ok
            ? jobsRes.data.jobs.filter((j) => j.symbols.map((s) => s.toUpperCase()).includes(tk))
            : []
        );
      })
      .catch(() => {
        if (!alive) return;
        setQtsPreregs([]);
        setQtsJobs([]);
      })
      .finally(() => {
        if (alive) setRunsLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [asset?.ticker, tab]);

  const DRAWER_TABS: { id: DrawerTab; label: string }[] = [
    { id: "overview", label: drawerStrings.overview },
    { id: "intel", label: pickLang(language, "企业情报", "Company Intel", "企業インテル", "企業情報") },
    { id: "related", label: drawerStrings.related },
    { id: "runs", label: drawerStrings.runs },
    { id: "notes", label: drawerStrings.notes },
  ];

  const matchedTags = asset
    ? Object.entries(tagMappings).flatMap(([slug, list]) => {
        const hit = list.find((e) => e.ticker.toUpperCase() === asset.ticker.toUpperCase());
        if (!hit) return [];
        const tagMeta = allTags.find((t) => t.slug === slug);
        return [{ slug, tagName: tagMeta?.name ?? slug, ...hit }];
      })
    : [];

  const relatedLinks = asset
    ? relations.filter(
        (r) =>
          r.status !== "rejected" &&
          (r.source_ticker.toUpperCase() === asset.ticker.toUpperCase() ||
            r.target_ticker.toUpperCase() === asset.ticker.toUpperCase())
      )
    : [];

  const relatedBriefings = asset
    ? briefings.filter((b) => b.tickers.map((x) => x.toUpperCase()).includes(asset.ticker.toUpperCase()))
    : [];

  const localDocs = asset ? loadLocalKnowledgeDocsForTicker(asset.ticker) : [];
  const assetIsEtf = asset ? isEtfAsset(asset) : false;
  const f = dossier?.fundamentals;
  const analystNews = (dossier?.news ?? []).filter((n) => n.is_analyst_report);
  const regularNews = (dossier?.news ?? []).filter((n) => !n.is_analyst_report);
  const latestRec = dossier?.recommendations?.[0] ?? null;

  return (
    <AnimatePresence>
      {asset && (
        <div className="fixed inset-0 z-40 flex justify-end" role="dialog" aria-modal="true" aria-label={asset.ticker}>
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={onClose}
            className="fixed inset-0 bg-black/60 backdrop-blur-sm"
          />

          <motion.div
            initial={{ x: "100%" }}
            animate={{ x: 0 }}
            exit={{ x: "100%" }}
            transition={{ type: "spring", stiffness: 320, damping: 32 }}
            className="relative z-50 w-[600px] max-w-full h-full bg-[#050B14]/95 border-l border-[#00D9FF]/35 shadow-[-20px_0_60px_rgba(0,0,0,0.85)] flex flex-col"
          >
            {/* Header */}
            <div className="p-5 border-b border-[#00D9FF]/20 flex items-start justify-between bg-[#0A1625]/90">
              <div className="flex items-center gap-3">
                <div className="w-12 h-12 rounded-xl bg-[#00D9FF]/15 border border-[#00D9FF]/45 flex items-center justify-center font-mono font-bold text-[#00D9FF] text-sm shrink-0">
                  {asset.ticker}
                </div>
                <div>
                  <h2 className="text-base font-bold text-[#D7E2EC] flex items-center gap-2 flex-wrap">
                    <Building2 className="w-4 h-4 text-[#00D9FF]" />
                    {asset.issuer}
                    {!inUniverse && (
                      <span className="px-1.5 py-0.5 rounded bg-amber-500/20 border border-amber-400/50 text-amber-200 text-[10px] font-mono">
                        {pickLang(language, "临时预览（未收录资产宇宙）", "Preview (Not in Universe)")}
                      </span>
                    )}
                  </h2>
                  <div className="text-xs font-mono text-[#8295A8] mt-0.5">
                    {asset.exchange} · {asset.asset_type} · {asset.currency} · {asset.filing_regime}
                    {(f?.ipo || asset.ipo_date) && ` · IPO ${f?.ipo || asset.ipo_date}`}
                  </div>
                  {liveQuote && (
                    <div className="flex items-center gap-2 mt-1.5 font-mono text-xs">
                      <span className="font-bold text-[#D7E2EC] tabular-nums">${liveQuote.last}</span>
                      <span
                        className={`font-bold tabular-nums ${
                          liveQuote.change_pct.startsWith("-") ? "text-rose-400" : "text-emerald-400"
                        }`}
                      >
                        {liveQuote.change_pct}
                      </span>
                      <span
                        className={`px-1.5 py-0.5 rounded text-[10px] border ${
                          liveQuote.market_data_type === "REALTIME"
                            ? "bg-emerald-500/15 border-emerald-400/40 text-emerald-300"
                            : "bg-amber-500/15 border-amber-400/40 text-amber-200"
                        }`}
                      >
                        {liveQuote.market_data_type === "REALTIME"
                          ? pickLang(language, "实时 LIVE", "Realtime LIVE")
                          : liveQuote.market_data_type === "DELAYED"
                          ? pickLang(language, `免费延迟 ${liveQuote.delay_minutes}m`, `Free Delayed ${liveQuote.delay_minutes}m`)
                          : pickLang(language, "数据湖收盘", "Lake Close")}
                      </span>
                    </div>
                  )}
                </div>
              </div>
              <button
                onClick={onClose}
                className="p-1.5 rounded-lg text-[#8295A8] hover:text-[#D7E2EC] hover:bg-slate-800 transition cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Clean Quick Action Strip (已入库自动同步，仅未入库临时预览才展示收录按钮) */}
            <div className="px-5 py-2 border-b border-[#00D9FF]/15 bg-[#07111e] flex flex-wrap items-center gap-2 text-[11px] font-mono">
              {!inUniverse && onAddToUniverse && (
                <button
                  type="button"
                  onClick={() => {
                    onAddToUniverse({
                      ticker: asset.ticker.toUpperCase(),
                      issuer:
                        asset.issuer.includes("未收录") || asset.issuer.includes("Unlisted")
                          ? asset.ticker.toUpperCase()
                          : asset.issuer,
                      group: pickLang(language, "美股核心研究标的", "US Core Research"),
                      tier: "T2",
                      status: "active",
                      exchange: asset.exchange === "—" ? "NASDAQ" : asset.exchange,
                      asset_type: asset.asset_type === "unknown" ? "EQUITY" : asset.asset_type,
                      currency: "USD",
                      filing_regime: asset.filing_regime === "—" ? "10-K/8-K" : asset.filing_regime,
                    });
                    recordEditLog("资产宇宙", `从详情抽屉收录 $${asset.ticker} 至资产宇宙`);
                    onToast?.(`已收录 $${asset.ticker} 至资产宇宙（后台将自动同步自选与行情数据湖）`);
                  }}
                  className="px-2.5 py-1 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/50 text-emerald-200 flex items-center gap-1 cursor-pointer font-bold"
                >
                  <BookmarkPlus className="w-3.5 h-3.5" />
                  {pickLang(language, "+ 收录至资产宇宙", "+ Add to Universe")}
                </button>
              )}
              {onJumpQts && (
                <>
                  <button
                    type="button"
                    onClick={() => onJumpQts("optionsBook", asset.ticker)}
                    className="px-2.5 py-1 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/50 text-amber-200 flex items-center gap-1 cursor-pointer font-bold"
                    title={pickLang(language, "直达 QTS 期权引擎与 5×5 压力矩阵", "Open QTS Options Engine")}
                  >
                    <Zap className="w-3.5 h-3.5" />
                    {pickLang(language, `$${asset.ticker} 期权预案`, `$${asset.ticker} Options`)}
                  </button>
                  <button
                    type="button"
                    onClick={() => onJumpQts("intel", asset.ticker)}
                    className="px-2.5 py-1 rounded-lg bg-violet-500/15 hover:bg-violet-500/25 border border-violet-400/40 text-violet-200 flex items-center gap-1 cursor-pointer ml-auto"
                  >
                    <Download className="w-3.5 h-3.5" />
                    {pickLang(language, `QTS K线 →`, `K-Line →`)}
                  </button>
                </>
              )}
            </div>

            {/* 5-Tab Bar: 概览 | 企业情报 | 关联关系 | 运行记录 | 研究笔记 */}
            <div className="px-5 pt-2.5 border-b border-[#00D9FF]/15 flex items-center gap-1 bg-[#0A1625]/50 overflow-x-auto">
              {DRAWER_TABS.map((t) => (
                <button
                  key={t.id}
                  onClick={() => setTab(t.id)}
                  className={`px-3 py-2 text-xs font-mono border-b-2 transition shrink-0 cursor-pointer ${
                    tab === t.id
                      ? "border-[#00D9FF] text-[#00D9FF] font-bold"
                      : "border-transparent text-[#8295A8] hover:text-[#D7E2EC]"
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>

            {/* Body */}
            <div className="flex-1 overflow-y-auto p-5 space-y-4">
              {tab === "overview" && (
                <>
                  {/* Tier & Status (仅对已入库资产开放修改，防止未入库预览标的误点「停用」被静默写入宇宙) */}
                  {inUniverse ? (
                    <div className="rounded-xl bg-[#0A1625]/80 border border-[#00D9FF]/20 p-4 space-y-3">
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-mono text-[#8295A8]">
                          {pickLang(language, "研究层级 (TIER)", "Research Tier")}
                        </span>
                        <div className="flex gap-1.5">
                          {(["T1", "T2", "T3"] as const).map((t) => (
                            <button
                              key={t}
                              onClick={() => onChangeTier(asset.ticker, t)}
                              className={`px-2.5 py-1 rounded font-mono text-xs border transition cursor-pointer ${
                                asset.tier === t
                                  ? "bg-[#00D9FF]/25 border-[#00D9FF] text-[#00D9FF] font-bold"
                                  : "bg-[#050B14] border-slate-700 text-[#8295A8]"
                              }`}
                            >
                              {t}
                            </button>
                          ))}
                        </div>
                      </div>
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-mono text-[#8295A8]">
                          {pickLang(language, "生命周期状态", "Lifecycle Status")}
                        </span>
                        <div className="flex gap-1.5">
                          {(["active", "watch", "archived"] as const).map((s) => (
                            <button
                              key={s}
                              onClick={() => onChangeStatus(asset.ticker, s)}
                              className={`px-2.5 py-1 rounded font-mono text-xs border transition cursor-pointer ${
                                asset.status === s
                                  ? "bg-[#00E5A8]/20 border-[#00E5A8] text-[#00E5A8]"
                                  : "bg-[#050B14] border-slate-700 text-[#8295A8]"
                              }`}
                            >
                              {s === "active"
                                ? pickLang(language, "活跃", "Active")
                                : s === "watch"
                                ? pickLang(language, "观察", "Watch")
                                : pickLang(language, "停用", "Archived")}
                            </button>
                          ))}
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div className="rounded-xl bg-amber-500/10 border border-amber-400/35 px-4 py-2.5 text-xs font-mono text-amber-200 flex items-center justify-between gap-2">
                      <span>{pickLang(language, "当前为池外预览标的，收录入库后可设置研究层级与状态。", "Preview only — add to Universe to manage tier & status.")}</span>
                    </div>
                  )}

                  {/* Overnight (24x5) & FINRA Institutional Dark Pool Pressure Card */}
                  {darkpoolItem && (
                    <div className="rounded-xl bg-[#0A1625]/80 border border-violet-500/30 p-3.5 space-y-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-mono font-bold text-violet-300">
                          {pickLang(language, "夜盘(24×5) & FINRA 机构暗池买压", "Overnight & FINRA Dark Pool")}
                        </span>
                        <span className="text-[10px] font-mono text-[#8295A8]">
                          {darkpoolSnap?.finra_as_of_date ? `FINRA ${darkpoolSnap.finra_as_of_date}` : darkpoolSnap?.session.label_zh}
                        </span>
                      </div>
                      <div className="grid grid-cols-3 gap-2 text-xs font-mono">
                        <div className="rounded-lg bg-[#050B14]/70 border border-slate-800 p-2">
                          <div className="text-[10px] text-[#8295A8]">{pickLang(language, "暗池买压 (DPI)", "Dark Pool DPI")}</div>
                          <div className={`font-bold mt-0.5 tabular-nums ${
                            darkpoolItem.darkpool_signal === "ACCUMULATION"
                              ? "text-emerald-400"
                              : darkpoolItem.darkpool_signal === "DISTRIBUTION"
                              ? "text-rose-400"
                              : "text-[#D7E2EC]"
                          }`}>
                            {darkpoolItem.dpi_pct != null ? `${darkpoolItem.dpi_pct.toFixed(1)}%` : "—"}
                          </div>
                          <div className="text-[10px] text-[#8295A8] truncate">{darkpoolItem.darkpool_signal_zh}</div>
                        </div>
                        <div className="rounded-lg bg-[#050B14]/70 border border-slate-800 p-2">
                          <div className="text-[10px] text-[#8295A8]">{pickLang(language, "5日均 / Z-Score", "5D Avg / Z")}</div>
                          <div className="font-bold mt-0.5 text-[#D7E2EC] tabular-nums">
                            {darkpoolItem.dpi_5d_avg != null ? `${darkpoolItem.dpi_5d_avg.toFixed(1)}%` : "—"}
                          </div>
                          <div className="text-[10px] text-[#8295A8] tabular-nums">
                            {darkpoolItem.dpi_zscore != null ? `Z=${darkpoolItem.dpi_zscore >= 0 ? "+" : ""}${darkpoolItem.dpi_zscore.toFixed(2)}` : "样本累积中"}
                          </div>
                        </div>
                        <div className="rounded-lg bg-[#050B14]/70 border border-slate-800 p-2">
                          <div className="text-[10px] text-[#8295A8]">{pickLang(language, "盘外/夜盘跳空", "Ext Gap")}</div>
                          <div className={`font-bold mt-0.5 tabular-nums ${
                            (darkpoolItem.overnight_gap_pct ?? 0) >= 0 ? "text-emerald-400" : "text-rose-400"
                          }`}>
                            {darkpoolItem.overnight_gap_pct != null
                              ? `${darkpoolItem.overnight_gap_pct >= 0 ? "+" : ""}${darkpoolItem.overnight_gap_pct.toFixed(2)}%`
                              : "—"}
                          </div>
                          <div className="text-[10px] text-[#8295A8] truncate">
                            {darkpoolItem.extended_price != null ? `$${darkpoolItem.extended_price.toFixed(2)}` : darkpoolItem.extended_source}
                          </div>
                        </div>
                      </div>
                      {darkpoolItem.history_5d.length > 0 && (
                        <div className="flex items-end gap-1.5 pt-1">
                          <span className="text-[10px] font-mono text-[#8295A8] shrink-0">
                            {pickLang(language, "近5日DPI:", "5D DPI:")}
                          </span>
                          {darkpoolItem.history_5d.map((pt) => (
                            <span
                              key={pt.date}
                              className={`px-1.5 py-0.5 rounded text-[10px] font-mono border tabular-nums ${
                                pt.dpi_pct >= 50
                                  ? "bg-emerald-500/15 border-emerald-500/40 text-emerald-300"
                                  : pt.dpi_pct <= 38
                                  ? "bg-rose-500/15 border-rose-500/40 text-rose-300"
                                  : "bg-[#050B14]/70 border-slate-800 text-[#8295A8]"
                              }`}
                              title={`${pt.date}: 暗池买压 ${pt.dpi_pct.toFixed(1)}% · 场外量 ${pt.off_exchange_vol.toLocaleString()}`}
                            >
                              {pt.date.slice(5)} {pt.dpi_pct.toFixed(0)}%
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Company Financials & Dividends (or ETF Holdings Summary) */}
                  <div className="rounded-xl bg-[#0A1625]/80 border border-[#00D9FF]/20 p-4 space-y-3">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-mono font-bold text-[#00D9FF] flex items-center gap-1.5">
                        <TrendingUp className="w-3.5 h-3.5" />
                        {assetIsEtf
                          ? pickLang(language, "ETF 核心持仓与概况", "ETF Holdings & Profile")
                          : pickLang(language, "企业财务核心指标与股息", "Company Financials & Dividends")}
                      </span>
                      <button
                        type="button"
                        disabled={dossierLoading}
                        onClick={() => loadDossier(asset.ticker, assetIsEtf, true)}
                        className="text-[11px] font-mono text-[#8295A8] hover:text-[#00D9FF] flex items-center gap-1 cursor-pointer disabled:opacity-50"
                      >
                        <RefreshCw className={`w-3 h-3 ${dossierLoading ? "animate-spin" : ""}`} />
                        {dossierLoading ? pickLang(language, "拉取中...", "Loading...") : pickLang(language, "刷新", "Refresh")}
                      </button>
                    </div>

                    {assetIsEtf ? (
                      etfHoldings.length > 0 ? (
                        <div className="space-y-2">
                          <div className="text-[11px] font-mono text-[#8295A8]">
                            {pickLang(language, `实时前 ${etfHoldings.length} 大成分股（${etfSource}）`, `Top ${etfHoldings.length} Live Holdings (${etfSource})`)}
                          </div>
                          <div className="grid grid-cols-2 gap-1.5 text-xs font-mono">
                            {etfHoldings.map((h) => (
                              <div
                                key={h.symbol}
                                className="flex items-center justify-between px-2.5 py-1.5 rounded bg-[#050B14]/70 border border-slate-800"
                              >
                                <span className="font-bold text-[#00D9FF]">${h.symbol}</span>
                                <span className="text-[#D7E2EC] tabular-nums">
                                  {h.weight_pct > 0 ? `${h.weight_pct.toFixed(2)}%` : "—"}
                                </span>
                              </div>
                            ))}
                          </div>
                        </div>
                      ) : (
                        <div className="text-xs font-mono text-[#8295A8]">
                          {dossierLoading
                            ? pickLang(language, "正在拉取最新 ETF 持仓结构...", "Fetching live ETF holdings...")
                            : pickLang(language, "暂未获取到该 ETF 的公开持仓明细，可点击右上角「刷新」重试。", "No public ETF holdings loaded yet.")}
                        </div>
                      )
                    ) : (
                      <>
                        {/* Profile Meta Row */}
                        <div className="grid grid-cols-2 gap-2 text-xs font-mono">
                          <div className="rounded-lg bg-[#050B14]/70 border border-slate-800 p-2.5">
                            <div className="text-[10px] text-[#8295A8]">{pickLang(language, "总市值 / 流通股", "Market Cap / Shares")}</div>
                            <div className="text-[#D7E2EC] font-bold mt-0.5 tabular-nums">
                              {fmtMarketCap(f?.market_cap_musd)}
                              {f?.shares_outstanding_m ? ` · ${f.shares_outstanding_m.toFixed(0)}M` : ""}
                            </div>
                          </div>
                          <div className="rounded-lg bg-[#050B14]/70 border border-slate-800 p-2.5">
                            <div className="text-[10px] text-[#8295A8]">{pickLang(language, "52周区间 / Beta", "52W Range / Beta")}</div>
                            <div className="text-[#D7E2EC] font-bold mt-0.5 tabular-nums">
                              {f?.week52_low != null && f?.week52_high != null
                                ? `$${f.week52_low.toFixed(1)}–$${f.week52_high.toFixed(1)}`
                                : "—"}
                              {f?.beta != null ? ` · β ${f.beta.toFixed(2)}` : ""}
                            </div>
                          </div>
                        </div>

                        {/* Core Financials Grid */}
                        <div className="grid grid-cols-4 gap-2 text-xs font-mono">
                          {[
                            { label: "市盈率 PE", val: fmtNum(f?.pe_ttm, 1, "x") },
                            { label: "市净率 PB", val: fmtNum(f?.pb_annual, 2, "x") },
                            { label: "市销率 PS", val: fmtNum(f?.ps_ttm, 2, "x") },
                            { label: "ROE (TTM)", val: fmtNum(f?.roe_ttm, 1, "%") },
                            { label: "毛利率", val: fmtNum(f?.gross_margin_ttm, 1, "%") },
                            { label: "净利率", val: fmtNum(f?.net_margin_ttm, 1, "%") },
                            { label: "营收同比", val: fmtNum(f?.revenue_growth_yoy, 1, "%") },
                            { label: "EPS 同比", val: fmtNum(f?.eps_growth_yoy, 1, "%") },
                          ].map((cell) => (
                            <div
                              key={cell.label}
                              className="rounded-lg bg-[#050B14]/70 border border-slate-800/80 px-2.5 py-2"
                            >
                              <div className="text-[10px] text-[#8295A8] truncate">{cell.label}</div>
                              <div className="text-[#D7E2EC] font-bold mt-0.5 tabular-nums">{cell.val}</div>
                            </div>
                          ))}
                        </div>

                        {/* Dividends Strip */}
                        <div className="rounded-lg bg-[#050B14]/70 border border-emerald-500/20 p-3 space-y-2">
                          <div className="flex items-center justify-between text-[11px] font-mono">
                            <span className="text-emerald-300 font-bold flex items-center gap-1">
                              <Coins className="w-3.5 h-3.5" />
                              {pickLang(language, "股息与分红回报", "Dividends & Yield")}
                            </span>
                            {f?.industry && <span className="text-[#8295A8]">{f.industry}</span>}
                          </div>
                          {f?.dividend_yield_pct != null && f.dividend_yield_pct > 0 ? (
                            <div className="grid grid-cols-4 gap-2 text-xs font-mono">
                              <div>
                                <div className="text-[10px] text-[#8295A8]">股息率</div>
                                <div className="text-emerald-300 font-bold tabular-nums">
                                  {fmtNum(f.dividend_yield_pct, 2, "%")}
                                </div>
                              </div>
                              <div>
                                <div className="text-[10px] text-[#8295A8]">每股年股息</div>
                                <div className="text-[#D7E2EC] font-bold tabular-nums">
                                  {f.dividend_per_share_annual != null ? `$${f.dividend_per_share_annual.toFixed(2)}` : "—"}
                                </div>
                              </div>
                              <div>
                                <div className="text-[10px] text-[#8295A8]">派息率</div>
                                <div className="text-[#D7E2EC] font-bold tabular-nums">
                                  {fmtNum(f.payout_ratio_ttm, 1, "%")}
                                </div>
                              </div>
                              <div>
                                <div className="text-[10px] text-[#8295A8]">5年股息增速</div>
                                <div className="text-[#D7E2EC] font-bold tabular-nums">
                                  {fmtNum(f.dividend_growth_5y, 1, "%")}
                                </div>
                              </div>
                            </div>
                          ) : (
                            <div className="text-[11px] font-mono text-[#8295A8]">
                              {dossierLoading
                                ? pickLang(language, "正在加载股息数据...", "Loading dividend info...")
                                : !dossier?.ok && f?.market_cap_musd == null
                                ? pickLang(language, "暂未加载财务与股息数据（请检查 Finnhub 配置或点击右上角刷新）", "Fundamentals unavailable — check Finnhub key or refresh")
                                : pickLang(language, "当前暂无常规现金派息（成长型再投资标的）", "No regular cash dividend reported")}
                            </div>
                          )}
                        </div>

                        {safeHttpsUrl(f?.weburl) && (
                          <div className="flex items-center justify-between text-[11px] font-mono text-[#8295A8]">
                            <span>{f?.country ? `注册地：${f.country}` : ""}</span>
                            <a
                              href={safeHttpsUrl(f?.weburl) ?? "#"}
                              target="_blank"
                              rel="noopener noreferrer"
                              onClick={(e) => {
                                e.preventDefault();
                                openSafeExternalUrl(f?.weburl);
                              }}
                              className="text-[#00D9FF] hover:underline inline-flex items-center gap-1"
                            >
                              {pickLang(language, "企业官网", "Website")} <ExternalLink className="w-3 h-3" />
                            </a>
                          </div>
                        )}
                        {dossier?.note && (
                          <div className="text-[11px] font-mono text-amber-300/90">{dossier.note}</div>
                        )}
                      </>
                    )}
                  </div>

                  {/* Industry Tags */}
                  <div className="space-y-2.5">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-mono text-[#00D9FF] flex items-center gap-1.5">
                        <Tag className="w-3.5 h-3.5" />{" "}
                        {pickLang(language, `多维行业标签 (${matchedTags.length})`, `Industry Tags (${matchedTags.length})`)}
                      </span>
                      <button
                        onClick={() => onOpenAddTagModal(asset.ticker)}
                        className="text-xs font-mono text-[#00D9FF] flex items-center gap-1 px-2 py-1 rounded bg-[#00D9FF]/10 border border-[#00D9FF]/30 cursor-pointer"
                      >
                        <Plus className="w-3 h-3" /> {pickLang(language, "关联标签", "Link Tag")}
                      </button>
                    </div>
                    {matchedTags.length === 0 ? (
                      <div className="rounded-lg bg-[#0A1625]/50 border border-slate-800 p-3 text-xs text-[#8295A8]">
                        {pickLang(
                          language,
                          `基础分组：${asset.group}（点击「关联标签」可挂载更多细分赛道）`,
                          `Base Group: ${asset.group} (Click "Link Tag" to attach sub-sectors)`
                        )}
                      </div>
                    ) : (
                      matchedTags.map((m) => (
                        <div
                          key={m.slug}
                          onClick={() => {
                            onSelectTag(m.slug);
                            onClose();
                          }}
                          className="rounded-lg bg-[#0A1625]/70 hover:bg-[#102235] border border-[#00D9FF]/20 p-3 cursor-pointer transition"
                        >
                          <div className="flex justify-between text-xs mb-1">
                            <span className="font-semibold text-[#00D9FF]">{m.tagName}</span>
                            <span className="font-mono text-[#8295A8]">
                              {m.exposure_level.toUpperCase()} ·{" "}
                              {m.is_primary ? pickLang(language, "主营", "Primary") : pickLang(language, "延伸", "Secondary")}
                            </span>
                          </div>
                          <p className="text-xs text-[#D7E2EC]">{m.segment_note}</p>
                        </div>
                      ))
                    )}
                  </div>
                </>
              )}

              {tab === "intel" && (
                <div className="space-y-4">
                  {/* Sub-filters */}
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="flex items-center gap-1 bg-[#0A1625] p-1 rounded-lg border border-slate-800 text-[11px] font-mono">
                      {(
                        [
                          { id: "all", label: "全部情报" },
                          { id: "filings", label: `财报与公告 (${dossier?.filings.length ?? 0})` },
                          { id: "research", label: `机构研报 (${analystNews.length + localDocs.length})` },
                          { id: "news", label: `关联新闻 (${relatedBriefings.length + regularNews.length})` },
                        ] as { id: IntelFilter; label: string }[]
                      ).map((flt) => (
                        <button
                          key={flt.id}
                          type="button"
                          onClick={() => setIntelFilter(flt.id)}
                          className={`px-2 py-1 rounded transition cursor-pointer ${
                            intelFilter === flt.id
                              ? "bg-[#00D9FF]/25 text-[#00D9FF] font-bold"
                              : "text-[#8295A8] hover:text-[#D7E2EC]"
                          }`}
                        >
                          {flt.label}
                        </button>
                      ))}
                    </div>
                    <button
                      type="button"
                      disabled={dossierLoading}
                      onClick={() => loadDossier(asset.ticker, assetIsEtf, true)}
                      className="text-[11px] font-mono text-[#8295A8] hover:text-[#00D9FF] flex items-center gap-1 cursor-pointer"
                    >
                      <RefreshCw className={`w-3 h-3 ${dossierLoading ? "animate-spin" : ""}`} />
                      {pickLang(language, "刷新", "Refresh")}
                    </button>
                  </div>

                  {/* 1. Wall Street Consensus Rating Bar */}
                  {(intelFilter === "all" || intelFilter === "research") && latestRec && (() => {
                    const total =
                      latestRec.strong_buy + latestRec.buy + latestRec.hold + latestRec.sell + latestRec.strong_sell;
                    if (total <= 0) return null;
                    const pct = (n: number) => `${((n / total) * 100).toFixed(0)}%`;
                    return (
                      <div className="rounded-xl bg-[#0A1625]/80 border border-[#00D9FF]/20 p-3.5 space-y-2">
                        <div className="flex items-center justify-between text-xs font-mono">
                          <span className="text-[#00D9FF] font-bold">
                            华尔街机构一致性评级（{total} 家机构 · {latestRec.period}）
                          </span>
                        </div>
                        <div className="flex h-2.5 rounded-full overflow-hidden bg-slate-800">
                          {latestRec.strong_buy > 0 && (
                            <div style={{ width: pct(latestRec.strong_buy) }} className="bg-emerald-500" title={`强烈买入 ${latestRec.strong_buy}`} />
                          )}
                          {latestRec.buy > 0 && (
                            <div style={{ width: pct(latestRec.buy) }} className="bg-teal-400" title={`买入 ${latestRec.buy}`} />
                          )}
                          {latestRec.hold > 0 && (
                            <div style={{ width: pct(latestRec.hold) }} className="bg-amber-400" title={`持有 ${latestRec.hold}`} />
                          )}
                          {latestRec.sell > 0 && (
                            <div style={{ width: pct(latestRec.sell) }} className="bg-orange-500" title={`卖出 ${latestRec.sell}`} />
                          )}
                          {latestRec.strong_sell > 0 && (
                            <div style={{ width: pct(latestRec.strong_sell) }} className="bg-rose-500" title={`强烈卖出 ${latestRec.strong_sell}`} />
                          )}
                        </div>
                        <div className="flex flex-wrap gap-3 text-[11px] font-mono text-[#8295A8]">
                          <span className="text-emerald-400">强买 {latestRec.strong_buy}</span>
                          <span className="text-teal-300">买入 {latestRec.buy}</span>
                          <span className="text-amber-300">持有 {latestRec.hold}</span>
                          <span className="text-orange-400">卖出 {latestRec.sell}</span>
                          <span className="text-rose-400">强卖 {latestRec.strong_sell}</span>
                        </div>
                      </div>
                    );
                  })()}

                  {/* 2. Earnings & Official SEC EDGAR Filings */}
                  {(intelFilter === "all" || intelFilter === "filings") && (
                    <div className="space-y-2.5">
                      <div className="flex items-center justify-between text-xs font-mono text-[#00D9FF]">
                        <span className="flex items-center gap-1.5 font-bold">
                          <FileText className="w-3.5 h-3.5" />
                          财报业绩与 SEC 官方公告 ({dossier?.filings.length ?? 0})
                        </span>
                        {dossier?.next_earnings_date && (
                          <span className="px-2 py-0.5 rounded bg-amber-500/15 border border-amber-400/40 text-amber-200 text-[10px]">
                            下次财报：{dossier.next_earnings_date}
                          </span>
                        )}
                      </div>

                      {dossier && dossier.earnings.length > 0 && (
                        <div className="grid grid-cols-2 gap-2 text-[11px] font-mono">
                          {dossier.earnings.map((e) => (
                            <div key={e.period} className="rounded-lg bg-[#0A1625]/70 border border-slate-800 p-2.5">
                              <div className="flex justify-between text-[#8295A8]">
                                <span>季报 {e.period}</span>
                                <span
                                  className={
                                    (e.surprise_pct ?? 0) >= 0 ? "text-emerald-400 font-bold" : "text-rose-400 font-bold"
                                  }
                                >
                                  {e.surprise_pct != null
                                    ? `${e.surprise_pct >= 0 ? "+" : ""}${e.surprise_pct.toFixed(1)}%`
                                    : "—"}
                                </span>
                              </div>
                              <div className="text-[#D7E2EC] mt-1 tabular-nums">
                                EPS 实际 {e.actual != null ? `$${e.actual.toFixed(2)}` : "—"} / 预期{" "}
                                {e.estimate != null ? `$${e.estimate.toFixed(2)}` : "—"}
                              </div>
                            </div>
                          ))}
                        </div>
                      )}

                      {(dossier?.filings ?? []).length === 0 ? (
                        <div className="rounded-lg bg-[#0A1625]/60 border border-slate-800 p-3 text-xs font-mono text-[#8295A8]">
                          {dossierLoading
                            ? "正在拉取 SEC EDGAR 官方 10-K / 10-Q / 8-K 公告..."
                            : "暂未检索到该标的的 SEC 官方财报申报记录。"}
                        </div>
                      ) : (
                        (dossier?.filings ?? [])
                          .slice(0, intelFilter === "filings" ? 14 : 6)
                          .map((fl, idx) => (
                            <div
                              key={`${fl.form}-${fl.filed_date}-${idx}`}
                              className="rounded-lg bg-[#0A1625]/80 border border-slate-800 p-3 text-xs flex items-center justify-between gap-2"
                            >
                              <div className="min-w-0">
                                <div className="flex items-center flex-wrap gap-1.5 font-mono">
                                  <span
                                    className={`px-1.5 py-0.5 rounded border text-[10px] font-bold ${
                                      fl.impact_level === "HIGH"
                                        ? "bg-rose-500/20 text-rose-200 border-rose-400/50"
                                        : "bg-cyan-500/20 text-cyan-200 border-cyan-400/40"
                                    }`}
                                  >
                                    {fl.form}
                                  </span>
                                  {fl.insider_signal === "HIGH_CONVICTION_BUY" && (
                                    <span className="px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-400/50 text-[10px] font-bold">
                                      ★ 高管真买 (P-Code)
                                    </span>
                                  )}
                                  {fl.insider_signal === "OPEN_MARKET_SELL" && (
                                    <span className="px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-400/40 text-[10px]">
                                      非计划减持
                                    </span>
                                  )}
                                  {fl.insider_signal === "PLAN_10B5_1" && (
                                    <span className="px-1.5 py-0.5 rounded bg-slate-800 text-slate-400 border border-slate-700 text-[10px]">
                                      10b5-1 预设计划
                                    </span>
                                  )}
                                  {fl.form === "8-K" && fl.item_summary && (
                                    <span className="px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-200 border border-amber-400/40 text-[10px]">
                                      {fl.item_summary}
                                    </span>
                                  )}
                                  <span className="text-[#8295A8] text-[11px]">{fl.filed_date}</span>
                                  {fl.report_date && (
                                    <span className="text-[#8295A8] text-[10px]">报告期 {fl.report_date}</span>
                                  )}
                                </div>
                                <div className="text-[#D7E2EC] mt-1 truncate" title={fl.description}>{fl.description}</div>
                              </div>
                              {safeHttpsUrl(fl.url) && (
                                <a
                                  href={safeHttpsUrl(fl.url) ?? "#"}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  onClick={(e) => {
                                    e.preventDefault();
                                    openSafeExternalUrl(fl.url);
                                  }}
                                  className="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-cyan-300 text-[11px] font-mono shrink-0 inline-flex items-center gap-1"
                                >
                                  原文 <ExternalLink className="w-3 h-3" />
                                </a>
                              )}
                            </div>
                          ))
                      )}
                    </div>
                  )}

                  {/* 3. Institutional Research & Analyst Rating Actions + Local Knowledge Vault Docs */}
                  {(intelFilter === "all" || intelFilter === "research") && (
                    <div className="space-y-2.5">
                      <div className="text-xs font-mono font-bold text-[#9575FF] flex items-center gap-1.5">
                        <BookOpen className="w-3.5 h-3.5" />
                        机构研报观点、评级变动与本地研报库 ({analystNews.length + localDocs.length})
                      </div>
                      {localDocs.map((doc) => (
                        <div
                          key={doc.id}
                          className="rounded-lg bg-[#0A1625]/80 border border-[#9575FF]/35 p-3 space-y-1 text-xs"
                        >
                          <div className="flex justify-between font-mono text-[10px]">
                            <span className="text-[#9575FF] font-bold">本地知识资料库 · {doc.category || "研报"}</span>
                            <span className="text-[#8295A8]">{doc.updatedAt || doc.date || ""}</span>
                          </div>
                          <div className="font-semibold text-[#D7E2EC]">{doc.title}</div>
                          {doc.summary && <p className="text-[11px] text-[#8295A8]">{doc.summary}</p>}
                        </div>
                      ))}
                      {analystNews.slice(0, intelFilter === "research" ? 15 : 5).map((item, idx) => (
                        <div
                          key={`an-${idx}`}
                          className="rounded-lg bg-[#0A1625]/80 border border-[#9575FF]/25 p-3 space-y-1 text-xs"
                        >
                          <div className="flex items-center justify-between gap-2 font-mono text-[10px]">
                            <span className="px-1.5 py-0.5 rounded bg-[#9575FF]/20 text-[#C4B5FD] font-bold">
                              {item.institution || "华尔街机构观点"}
                            </span>
                            <span className="text-[#8295A8]">
                              {item.source} · {item.datetime}
                            </span>
                          </div>
                          <div className="font-semibold text-[#D7E2EC]">{item.headline}</div>
                          {item.summary && <p className="text-[11px] text-[#8295A8] line-clamp-2">{item.summary}</p>}
                          {safeHttpsUrl(item.url) && (
                            <a
                              href={safeHttpsUrl(item.url) ?? "#"}
                              target="_blank"
                              rel="noopener noreferrer"
                              onClick={(e) => {
                                e.preventDefault();
                                openSafeExternalUrl(item.url);
                              }}
                              className="text-[11px] font-mono text-[#00D9FF] hover:underline inline-flex items-center gap-1"
                            >
                              查看报道原文 <ExternalLink className="w-3 h-3" />
                            </a>
                          )}
                        </div>
                      ))}
                      {analystNews.length === 0 && localDocs.length === 0 && (
                        <div className="rounded-lg bg-[#0A1625]/60 border border-slate-800 p-3 text-xs font-mono text-[#8295A8]">
                          近 30 天暂无新增机构评级快讯；可将外部投行 PDF/Markdown 研报导入「知识资料库」，系统将自动按代码关联至此。
                        </div>
                      )}
                    </div>
                  )}

                  {/* 4. Agent-Collected Briefings & Company News */}
                  {(intelFilter === "all" || intelFilter === "news") && (
                    <div className="space-y-2.5">
                      <div className="text-xs font-mono font-bold text-[#00D9FF] flex items-center gap-1.5">
                        <Newspaper className="w-3.5 h-3.5" />
                        智能体关联情报与最新市场新闻 ({relatedBriefings.length + regularNews.length})
                      </div>
                      {relatedBriefings.map((b) => (
                        <div
                          key={b.id}
                          className="rounded-lg bg-[#0A1625]/80 border border-[#00D9FF]/25 p-3 space-y-1 text-xs"
                        >
                          <div className="flex justify-between font-mono text-[10px]">
                            <span className="text-[#FF526B] font-bold">
                              智能体巡检 · {b.tier} · {b.category}
                            </span>
                            <span className="text-[#00E5A8]">{b.publishedAt || b.anchor_id}</span>
                          </div>
                          <div className="font-semibold text-[#D7E2EC]">{b.title}</div>
                          {(b.summary || b.quote_text) && (
                            <p className="text-[11px] text-[#8295A8]">{b.summary || b.quote_text}</p>
                          )}
                        </div>
                      ))}
                      {regularNews.slice(0, intelFilter === "news" ? 15 : 6).map((item, idx) => (
                        <div
                          key={`nw-${idx}`}
                          className="rounded-lg bg-[#0A1625]/70 border border-slate-800 p-3 space-y-1 text-xs"
                        >
                          <div className="flex justify-between font-mono text-[10px] text-[#8295A8]">
                            <span>{item.source}</span>
                            <span>{item.datetime}</span>
                          </div>
                          <div className="font-semibold text-[#D7E2EC]">{item.headline}</div>
                          {item.summary && <p className="text-[11px] text-[#8295A8] line-clamp-2">{item.summary}</p>}
                          {safeHttpsUrl(item.url) && (
                            <a
                              href={safeHttpsUrl(item.url) ?? "#"}
                              target="_blank"
                              rel="noopener noreferrer"
                              onClick={(e) => {
                                e.preventDefault();
                                openSafeExternalUrl(item.url);
                              }}
                              className="text-[11px] font-mono text-[#00D9FF] hover:underline inline-flex items-center gap-1"
                            >
                              阅读原文 <ExternalLink className="w-3 h-3" />
                            </a>
                          )}
                        </div>
                      ))}
                      {relatedBriefings.length === 0 && regularNews.length === 0 && (
                        <div className="rounded-lg bg-[#0A1625]/60 border border-slate-800 p-3 text-xs font-mono text-[#8295A8]">
                          暂未检索到关联 ${asset.ticker} 的新闻动态，后台智能体将在下一轮自动巡检时同步补充。
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}

              {tab === "related" && (
                <div className="space-y-2.5">
                  <div className="text-xs font-mono text-[#00D9FF] flex items-center gap-1.5">
                    <GitBranch className="w-3.5 h-3.5" />{" "}
                    {pickLang(language, `SCIIE 供应链上下游关系 (${relatedLinks.length})`, `SCIIE Supply-Chain Links (${relatedLinks.length})`)}
                  </div>
                  {relatedLinks.length === 0 ? (
                    <div className="rounded-lg bg-[#0A1625]/60 border border-slate-800 p-4 text-xs font-mono text-[#8295A8]">
                      {pickLang(language, `暂未配置 $${asset.ticker} 的供应链传导边，可在 SCIIE 图谱中新增。`, `No SCIIE supply-chain links configured for $${asset.ticker}.`)}
                    </div>
                  ) : (
                    relatedLinks.map((rel) => (
                      <div key={rel.id} className="rounded-lg bg-[#0A1625]/80 border border-[#00D9FF]/20 p-3 text-xs">
                        <div className="flex justify-between font-mono mb-1">
                          <span className="text-[#D7E2EC] flex items-center gap-1.5">
                            {rel.source_ticker} <ArrowRight className="w-3 h-3 text-[#00D9FF]" /> {rel.target_ticker}
                          </span>
                          <span className="text-[#00E5A8]">[{rel.evidence_tier}] {rel.relation_type}</span>
                        </div>
                        <p className="text-[#8295A8]">{rel.mechanism}</p>
                      </div>
                    ))
                  )}
                </div>
              )}

              {tab === "runs" && (() => {
                const tk = asset.ticker.toUpperCase();
                const matchedLogs = getEditLogs()
                  .filter((l) => l.detail.toUpperCase().includes(tk))
                  .slice(0, 6);
                let matchedJournals: { id: string; date: string; author: string; prediction: string }[] = [];
                try {
                  const raw = localStorage.getItem("fcos_daily_market_journal_v1");
                  if (raw) {
                    const arr = JSON.parse(raw) as { id?: string; date?: string; author?: string; tickers?: string; prediction?: string }[];
                    if (Array.isArray(arr)) {
                      matchedJournals = arr
                        .filter((n) => String(n.tickers || "").toUpperCase().includes(tk))
                        .slice(0, 5)
                        .map((n, i) => ({
                          id: n.id || `j-${i}`,
                          date: n.date || "",
                          author: n.author || "FCOS",
                          prediction: n.prediction || "",
                        }));
                    }
                  }
                } catch {
                  // ignore
                }
                const totalCount = qtsPreregs.length + qtsJobs.length + matchedJournals.length + matchedLogs.length;
                return (
                  <div className="space-y-2.5 text-xs font-mono">
                    <div className="text-[#9575FF] flex items-center justify-between">
                      <span className="flex items-center gap-1.5">
                        <Cpu className="w-3.5 h-3.5" />{" "}
                        {pickLang(language, `关联投研与量化运行记录 (${totalCount})`, `Research & Quant Runs (${totalCount})`)}
                      </span>
                      {runsLoading && (
                        <span className="text-[10px] text-[#8295A8]">
                          {pickLang(language, "同步 QTS 中...", "Syncing QTS...")}
                        </span>
                      )}
                    </div>
                    {totalCount === 0 && !runsLoading ? (
                      <div className="rounded-lg bg-[#0A1625]/70 border border-slate-800 p-3 text-[#8295A8]">
                        {pickLang(
                          language,
                          `暂无关于 $${tk} 的实验预注册、行情入湖或复盘日志记录。`,
                          `No pre-registrations, ingest jobs, or journal entries for $${tk} yet.`
                        )}
                      </div>
                    ) : null}
                    {qtsPreregs.map((p) => (
                      <div key={p.prereg_id} className="rounded-lg bg-[#0A1625]/70 border border-[#9575FF]/30 p-3">
                        <div className="text-[#D7E2EC] flex justify-between gap-2">
                          <span>{pickLang(language, "QTS 预注册", "QTS Prereg")} · {p.strategy_id}@{p.strategy_version}</span>
                          <span className="text-[#00E5A8]">
                            {p.author_kind} · {p.param_count}{pickLang(language, "参", " params")}
                          </span>
                        </div>
                        <div className="text-[#8295A8] mt-1">{p.hypothesis}</div>
                      </div>
                    ))}
                    {qtsJobs.map((j) => (
                      <div key={j.job_id} className="rounded-lg bg-[#0A1625]/70 border border-sky-500/30 p-3">
                        <div className="text-[#D7E2EC] flex justify-between gap-2">
                          <span>{pickLang(language, "QTS 行情入湖", "QTS Ingest")} · {j.interval} ({j.provider})</span>
                          <span className={j.status === "DONE" ? "text-emerald-400" : "text-amber-300"}>{j.status}</span>
                        </div>
                        <div className="text-[#8295A8] mt-1">
                          {j.start_day} ~ {j.end_day} · {pickLang(language, `写入 ${j.bars_written} 条 · 触发 ${j.trigger}`, `${j.bars_written} bars · ${j.trigger}`)}
                        </div>
                      </div>
                    ))}
                    {matchedJournals.map((n) => (
                      <div key={n.id} className="rounded-lg bg-[#0A1625]/70 border border-cyan-500/25 p-3">
                        <div className="text-[#D7E2EC] flex justify-between gap-2">
                          <span>{pickLang(language, "每日复盘预判", "Daily Forecast")} · {n.date}</span>
                          <span className="text-[#00D9FF]">{n.author}</span>
                        </div>
                        <div className="text-[#8295A8] mt-1">{n.prediction}</div>
                      </div>
                    ))}
                    {matchedLogs.map((l) => (
                      <div key={l.id} className="rounded-lg bg-[#0A1625]/50 border border-slate-800 p-2.5">
                        <div className="text-[#8295A8] text-[11px]">
                          [{l.time}] {l.module} · {l.detail}
                        </div>
                      </div>
                    ))}
                  </div>
                );
              })()}

              {tab === "notes" && (
                <div className="space-y-3 text-xs">
                  <div className="font-mono text-[#00D9FF] flex items-center gap-1.5">
                    <StickyNote className="w-3.5 h-3.5" />{" "}
                    {pickLang(language, "个人研究笔记（与客观事实分离存储）", "Personal Research Notes (Stored Separately)")}
                  </div>
                  <textarea
                    rows={6}
                    value={noteText}
                    onChange={(e) => setNoteText(e.target.value)}
                    placeholder={pickLang(
                      language,
                      `记录对 $${asset.ticker} 的个人观察、估值锚点或待验证假设...`,
                      `Record notes, valuation anchors, or open hypotheses for $${asset.ticker}...`
                    )}
                    className="w-full rounded-lg bg-[#050B14] border border-[#00D9FF]/30 p-3 text-[#D7E2EC] focus:outline-none"
                  />
                </div>
              )}
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}
