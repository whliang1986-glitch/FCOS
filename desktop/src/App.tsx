import { lazy, memo, ReactNode, Suspense, useEffect, useRef, useState } from "react";

// V29: Keep-Alive 冻结隔离层 —— 页签隐藏时直接短路 React 重渲染，并用 content-visibility + contain 切断浅色模式全局 CSS 扫描开销
const KeepAliveSlot = memo(
  function KeepAliveSlot({ active, children }: { active: boolean; children: ReactNode }) {
    return (
      <div
        className={active ? "h-full" : "hidden"}
        style={active ? undefined : { contentVisibility: "hidden", contain: "strict" }}
      >
        {children}
      </div>
    );
  },
  (prev, next) => !prev.active && !next.active
);
import { motion, AnimatePresence } from "framer-motion";
import {
  Globe,
  Newspaper,
  Database,
  Radar,
  GitBranch,
  BarChart3,
  Bot,
  BookOpen,
  Shield,
  Wifi,
  WifiOff,
  Search,
  Sparkles,
  X,
  CalendarDays,
  History,
  Terminal,
  MoreHorizontal,
  Stethoscope,
  LayoutGrid,
  ArrowLeftRight,
} from "lucide-react";
import { fetchHealth, HealthStatus } from "./api/client";
import {
  BriefingEntry,
  GraphRelationItem,
  INITIAL_UNIVERSE,
  IndustryTagItem,
  TaggedEntityItem,
  UniverseAsset,
} from "./data/fcosData";
import { ContextMenu, ContextMenuItem } from "./components/ContextMenu";
import { EntityDrawer } from "./components/EntityDrawer";
import { CommandPalette } from "./components/CommandPalette";
import { GlobalAiCopilotDrawer } from "./components/GlobalAiCopilotDrawer";
import { NexusCommandView } from "./views/NexusCommandView";
import type { AiCockpitMode } from "./views/AiCockpitView";
import type { SubscriptionEngineId } from "./views/SubscriptionAgentHubView";
import { normalizeSubscriptionEngineId } from "./utils/llmDispatcher";
import {
  CliDetectResult,
  CliEngineId,
  detectCliEngines,
  findFirstReadyCliEngine,
  getCachedCliStatus,
  getEngineReadiness,
  installCliEngine,
  launchCliOAuthLogin,
  subscribeCliAuthCompleted,
  subscribeCliStatus,
} from "./utils/cliStatus";
import { ENGINE_META } from "./utils/multiModelOrchestrator";

const CommandCenterView = lazy(() =>
  import("./views/CommandCenterView").then((m) => ({ default: m.CommandCenterView }))
);
const EventCalendarView = lazy(() =>
  import("./views/EventCalendarView").then((m) => ({ default: m.EventCalendarView }))
);
const UniverseManagerView = lazy(() =>
  import("./views/UniverseManagerView").then((m) => ({ default: m.UniverseManagerView }))
);
const IndustryRadarView = lazy(() =>
  import("./views/IndustryRadarView").then((m) => ({ default: m.IndustryRadarView }))
);
const SciieTopologyView = lazy(() =>
  import("./views/SciieTopologyView").then((m) => ({ default: m.SciieTopologyView }))
);
const MarketIntelView = lazy(() =>
  import("./views/MarketIntelView").then((m) => ({ default: m.MarketIntelView }))
);
const AiCockpitView = lazy(() =>
  import("./views/AiCockpitView").then((m) => ({ default: m.AiCockpitView }))
);
const KnowledgeVaultView = lazy(() =>
  import("./views/KnowledgeVaultView").then((m) => ({ default: m.KnowledgeVaultView }))
);
const GovernanceVaultView = lazy(() =>
  import("./views/GovernanceVaultView").then((m) => ({ default: m.GovernanceVaultView }))
);
import { NyClock } from "./components/NyClock";
import {
  AppLanguage,
  FontSizeMode,
  ThemeMode,
  TRANSLATIONS,
  pickLang,
} from "./i18n/translations";
import { CustomAgent, DEFAULT_AGENTS, DEFAULT_WORKFLOWS, normalizeAgentsPipeline } from "./data/agentsData";
import { runAgentCatalystPipeline } from "./utils/agentPipelineRunner";
import { clearEditLogs, EditLogEntry, getEditLogs, recordEditLog } from "./utils/editHistory";
import { loadMultiModelConfig, saveMultiModelConfig } from "./utils/multiModelOrchestrator";
import {
  autoVerifyBriefingsWithAgent,
  effectiveIntelScanIntervalSec,
  INTEL_SCAN_PRESET_SECS,
  loadIntelScanAdaptive,
  loadIntelScanIntervalSec,
  runAgentIntelScan,
  saveIntelScanAdaptive,
  saveIntelScanIntervalSec,
} from "./utils/intelScanner";
import {
  applyWorkspaceSnapshotBundle,
  loadDiskWorkspaceSnapshot,
  mirrorWorkspaceSnapshotToDisk,
} from "./utils/workspaceSnapshot";
import { QtsWorkspaceHost } from "./components/QtsWorkspaceHost";
import { PendingDecisionsPopover } from "./components/PendingDecisionsPopover";
import { useQtsAutopilotSync } from "./hooks/useQtsAutopilotSync";
import {
  deriveAutoRelationsForNewAsset,
  deriveCoMentionRelationsFromBriefings,
  deriveSectorEtfFallbackRelations,
  detectRebalanceAnnouncements,
  isEtfAsset,
  loadOutsideOpportunities,
  OutsideUniverseOpportunity,
  partitionBriefingsByUniverse,
  pruneAutoEtfToEtfRelations,
  reconcileEtfHoldingRelations,
  saveOutsideOpportunities,
} from "./utils/universeLinkage";
import {
  ActiveQuoteTier,
  BridgeStatusInfo,
  ensureQtsStarted,
  fetchQtsRecentBars,
  fetchQtsResearchContext,
  fetchQtsTelemetry,
  fetchQtsV3Snapshot,
  fetchUnifiedMarketQuotes,
  getBridgeStatus,
  getLiveQuotesSnapshot,
  getMarketCatalog,
  getMarketSyncConfig,
  getQtsPaperStackStatus,
  lookupTickerProfile,
  fetchCompanyDossier,
  fetchEtfHoldings,
  publishBriefingToBridge,
  publishDailyForecastToBridge,
  publishSupplyChainToBridge,
  publishWatchlistToBridge,
  QtsLiveTelemetry,
  sendFcosWebhookAlert,
  setAutonomousIntelEnabled,
  setPaperAutostart,
  setRustIntelScanInterval,
  startMarketIngest,
  startQtsPaperStack,
  stopQtsPaperStack,
  syncBridgeWatchlistToQts,
  toggleQtsAutonomousLoop,
  triggerQtsDataLakeAutoIngest,
  triggerRustIntelCycle,
} from "./utils/qtsBridge";
import {
  DailySopState,
  FullAutonomousCycleReport,
  getEtClockParts,
  getMarketSessionInfo,
  getMarketSessionInfoForDate,
  loadAndAutoConsolidateJournal,
  loadAutopilotAiEnabled,
  loadDailySopState,
  loadLastFullAutonomousCycle,
  loadUiMode,
  runClosedMarketSopPipeline,
  runPostMarketSopPipeline,
  runPreMarketSopPipeline,
  runUnifiedFullAutonomousCycle,
  saveAutopilotAiEnabled,
  saveDailySopState,
  saveUiMode,
  UiMode,
} from "./utils/autopilotSop";
import {
  rehydrateAiHistoryFromDisk,
  runAutoIncrementalDrSyncIfDue,
} from "./utils/disasterRecovery";

type TabId =
  | "nexus"
  | "intelligence"
  | "calendar"
  | "universe"
  | "industry"
  | "sciie"
  | "market"
  | "research"
  | "codex"
  | "knowledge"
  | "governance";

type WorkspaceId =
  | "overview"
  | "market_intel"
  | "ai_workbench"
  | "governance";

interface WorkspaceGroup {
  id: WorkspaceId;
  code: string;
  labelZh: string;
  labelEn: string;
  labelJa: string;
  labelTw: string;
  icon: typeof Globe;
  tabs: { id: TabId; label: string; icon: typeof Globe; expertOnly?: boolean }[];
}

// V10 极简 4 核高内聚工作区（10 大功能全部融合，零功能丢失；专业模式展开全部子页）
const WORKSPACES: WorkspaceGroup[] = [
  {
    id: "overview",
    code: "01",
    labelZh: "指挥中心",
    labelEn: "Command",
    labelJa: "総合指揮",
    labelTw: "指揮中心",
    icon: Globe,
    tabs: [{ id: "nexus", label: "指挥中心", icon: Globe }],
  },
  {
    id: "market_intel",
    code: "02",
    labelZh: "情报与市场",
    labelEn: "Intel & Market",
    labelJa: "情報・市況",
    labelTw: "情報與市場",
    icon: Newspaper,
    tabs: [
      { id: "intelligence", label: "情报中心", icon: Newspaper },
      { id: "market", label: "每日行情", icon: BarChart3 },
      { id: "calendar", label: "事件日历", icon: CalendarDays },
    ],
  },
  {
    id: "ai_workbench",
    code: "03",
    labelZh: "AI 投研中心",
    labelEn: "AI Research Hub",
    labelJa: "AI 調査室",
    labelTw: "AI 投研中心",
    icon: Bot,
    tabs: [
      { id: "codex", label: "AI 投研驾驶舱", icon: Terminal },
      { id: "universe", label: "资产宇宙", icon: Database },
      { id: "sciie", label: "供应链图谱", icon: GitBranch },
      { id: "knowledge", label: "知识资料库", icon: BookOpen },
    ],
  },
  {
    id: "governance",
    code: "04",
    labelZh: "治理与托管",
    labelEn: "Governance",
    labelJa: "システム統治",
    labelTw: "治理與託管",
    icon: Shield,
    tabs: [{ id: "governance", label: "治理与托管", icon: Shield }],
  },
];

interface QtsNavGroupDef {
  id: string;
  labelZh: string;
  labelEn: string;
  labelJa: string;
  labelTw: string;
  icon: typeof Globe;
  pages: readonly string[];
  defaultPage: string;
}

// V21 顶层单行一体化：QTS 一级导航上提至统一顶栏正中（彻底消灭双横条，与 FCOS 4 核工作区对称）
const QTS_EXPERT_NAV: readonly QtsNavGroupDef[] = [
  {
    id: "overview",
    labelZh: "总览",
    labelEn: "Overview",
    labelJa: "概要",
    labelTw: "總覽",
    icon: LayoutGrid,
    pages: ["overview"],
    defaultPage: "overview",
  },
  {
    id: "intel",
    labelZh: "行情与交易池",
    labelEn: "Market & Pool",
    labelJa: "市況・取引プール",
    labelTw: "行情與交易池",
    icon: Radar,
    pages: ["intel"],
    defaultPage: "intel",
  },
  {
    id: "mars",
    labelZh: "策略与数据",
    labelEn: "Strategy & Data",
    labelJa: "戦略・データ",
    labelTw: "策略與數據",
    icon: BarChart3,
    pages: ["mars", "optionsBook", "strategies", "factors", "marketLake"],
    defaultPage: "mars",
  },
  {
    id: "orders",
    labelZh: "交易执行",
    labelEn: "Execution",
    labelJa: "取引執行",
    labelTw: "交易執行",
    icon: ArrowLeftRight,
    pages: ["orders", "positions"],
    defaultPage: "orders",
  },
  {
    id: "risk",
    labelZh: "风控与告警",
    labelEn: "Risk & Alerts",
    labelJa: "リスク管理",
    labelTw: "風控與告警",
    icon: Shield,
    pages: ["risk", "alerts", "emergency"],
    defaultPage: "risk",
  },
  {
    id: "diagnostics",
    labelZh: "审计与诊断",
    labelEn: "Audit & Diag",
    labelJa: "監査・診断",
    labelTw: "審計與診斷",
    icon: Stethoscope,
    pages: ["diagnostics", "audit"],
    defaultPage: "diagnostics",
  },
];

const QTS_SIMPLE_NAV: readonly QtsNavGroupDef[] = [
  {
    id: "overview",
    labelZh: "总览",
    labelEn: "Overview",
    labelJa: "概要",
    labelTw: "總覽",
    icon: LayoutGrid,
    pages: ["overview"],
    defaultPage: "overview",
  },
  {
    id: "intel",
    labelZh: "行情与交易池",
    labelEn: "Market & Pool",
    labelJa: "市況・取引プール",
    labelTw: "行情與交易池",
    icon: Radar,
    pages: ["intel"],
    defaultPage: "intel",
  },
  {
    id: "mars",
    labelZh: "策略与数据",
    labelEn: "Strategy & Data",
    labelJa: "戦略・データ",
    labelTw: "策略與數據",
    icon: BarChart3,
    pages: ["mars", "optionsBook", "strategies", "factors", "marketLake"],
    defaultPage: "mars",
  },
  {
    id: "orders",
    labelZh: "交易执行",
    labelEn: "Execution",
    labelJa: "取引執行",
    labelTw: "交易執行",
    icon: ArrowLeftRight,
    pages: ["orders", "positions"],
    defaultPage: "orders",
  },
  {
    id: "risk",
    labelZh: "风控与急停",
    labelEn: "Risk & HALT",
    labelJa: "リスク・停止",
    labelTw: "風控與急停",
    icon: Shield,
    pages: ["risk", "alerts", "emergency", "diagnostics", "audit"],
    defaultPage: "risk",
  },
];

function workspaceForTab(tab: TabId): WorkspaceGroup {
  const normalized: TabId = tab === "research" ? "codex" : tab;
  if (normalized === "industry") {
    return WORKSPACES.find((w) => w.id === "ai_workbench") ?? WORKSPACES[0];
  }
  return (
    WORKSPACES.find((w) => w.tabs.some((t) => t.id === normalized)) ?? WORKSPACES[0]
  );
}

const BENCHMARK_SYMBOLS = [
  { sym: "SPY", label: "SPY" },
  { sym: "QQQ", label: "QQQ" },
  { sym: "IWM", label: "IWM" },
  { sym: "TLT", label: "TLT" },
  { sym: "GLD", label: "GLD" },
  { sym: "USO", label: "USO" },
] as const;

export function App() {
  const [activeTab, setActiveTab] = useState<TabId>("nexus");
  const [mountedTabs, setMountedTabs] = useState<Set<TabId>>(() => new Set<TabId>(["nexus"]));
  const [openDoctorSeq, setOpenDoctorSeq] = useState(0);
  const [openApiConfigSeq, setOpenApiConfigSeq] = useState(0);
  useEffect(() => {
    const normalized: TabId = activeTab === "research" ? "codex" : activeTab;
    setMountedTabs((prev) => {
      if (prev.has(normalized)) return prev;
      const next = new Set(prev);
      next.add(normalized);
      return next;
    });
  }, [activeTab]);
  const [marketStripOpen, setMarketStripOpen] = useState<boolean>(
    () => localStorage.getItem("fcos_market_strip_open_v2") === "1"
  );
  const toggleMarketStrip = () => {
    setMarketStripOpen((prev) => {
      const next = !prev;
      localStorage.setItem("fcos_market_strip_open_v2", next ? "1" : "0");
      return next;
    });
  };
  const [reducedMotion, setReducedMotion] = useState(false);

  const [language, setLanguage] = useState<AppLanguage>(() => {
    const raw = localStorage.getItem("fcos_lang");
    if (raw === "zh-CN" || raw === "en" || raw === "ja" || raw === "zh-TW") return raw;
    return "zh-CN";
  });
  const [fontSize, setFontSize] = useState<FontSizeMode>(
    () => (localStorage.getItem("fcos_font_size") as FontSizeMode) || "medium"
  );
  const [themeMode, setThemeMode] = useState<ThemeMode>(
    () => (localStorage.getItem("fcos_theme") as ThemeMode) || "dark"
  );
  const [isLight, setIsLight] = useState(false);
  const [uiMode, setUiMode] = useState<UiMode>(loadUiMode);
  const [autopilotAiEnabled, setAutopilotAiEnabled] = useState<boolean>(loadAutopilotAiEnabled);
  const [fullCycleBusy, setFullCycleBusy] = useState(false);
  const [lastFullCycle, setLastFullCycle] = useState<FullAutonomousCycleReport | null>(() =>
    loadLastFullAutonomousCycle()
  );
  const [sopState, setSopState] = useState<DailySopState>(loadDailySopState);
  const [sopBusy, setSopBusy] = useState<"pre" | "post" | null>(null);
  const [outsideOpportunities, setOutsideOpportunities] = useState<OutsideUniverseOpportunity[]>(
    loadOutsideOpportunities
  );

  useEffect(() => {
    saveOutsideOpportunities(outsideOpportunities);
  }, [outsideOpportunities]);

  const [agents, setAgents] = useState<CustomAgent[]>(() => {
    try {
      const saved = localStorage.getItem("fcos_custom_agents");
      if (saved) return normalizeAgentsPipeline(JSON.parse(saved) as CustomAgent[]);
    } catch {
      // ignore parse errors
    }
    return normalizeAgentsPipeline(DEFAULT_AGENTS);
  });

  const ui = TRANSLATIONS[language];

  const [health, setHealth] = useState<HealthStatus | null>(null);
  const [aiCockpitMode, setAiCockpitMode] = useState<AiCockpitMode>("chat");
  const [benchmarkQuotes, setBenchmarkQuotes] = useState<
    { sym: string; val: string; chg: string; up: boolean | null; source: string }[]
  >(() =>
    BENCHMARK_SYMBOLS.map((b) => ({
      sym: b.sym,
      val: "—",
      chg: "待入湖",
      up: null,
      source: "pending",
    }))
  );

  // Core interactive state (Universe & Industry Tags start empty as requested, persisted in localStorage)
  const [assets, setAssets] = useState<UniverseAsset[]>(() => {
    try {
      const saved = localStorage.getItem("fcos_universe_assets_v2");
      if (saved) return JSON.parse(saved) as UniverseAsset[];
    } catch {
      // ignore
    }
    return [];
  });
  const assetsLiveRef = useRef<UniverseAsset[]>(assets);
  assetsLiveRef.current = assets;
  const [tags, setTags] = useState<IndustryTagItem[]>(() => {
    try {
      const saved = localStorage.getItem("fcos_industry_tags_v2");
      if (saved) return JSON.parse(saved) as IndustryTagItem[];
    } catch {
      // ignore
    }
    return [];
  });
  const [selectedTagSlug, setSelectedTagSlug] = useState<string>("");
  const [tagMappings, setTagMappings] = useState<Record<string, TaggedEntityItem[]>>(() => {
    try {
      const saved = localStorage.getItem("fcos_tag_mappings_v2");
      if (saved) return JSON.parse(saved) as Record<string, TaggedEntityItem[]>;
    } catch {
      // ignore
    }
    return {};
  });
  const [briefings, setBriefings] = useState<BriefingEntry[]>(() => {
    try {
      const saved = localStorage.getItem("fcos_briefings_v2");
      if (saved) {
        const parsed = JSON.parse(saved) as BriefingEntry[];
        if (Array.isArray(parsed)) return parsed;
      }
    } catch {
      // ignore
    }
    return [];
  });
  // Capture synchronously BEFORE any useEffect writes to localStorage so cold-start recovery works reliably
  const hadCoreOnBootRef = useRef<boolean>(
    Boolean(
      localStorage.getItem("fcos_universe_assets_v2") ||
        localStorage.getItem("fcos_briefings_v2")
    )
  );
  const [snapshotReady, setSnapshotReady] = useState<boolean>(() => hadCoreOnBootRef.current);

  const [autoIntelScan, setAutoIntelScan] = useState<boolean>(
    () => localStorage.getItem("fcos_auto_intel_scan_v1") !== "0"
  );
  const [scanIntervalSec, setScanIntervalSec] = useState<number>(loadIntelScanIntervalSec);
  const [scanAdaptive, setScanAdaptive] = useState<boolean>(loadIntelScanAdaptive);
  const [intelScanning, setIntelScanning] = useState(false);
  const intelScanningRef = useRef(false);

  const handleChangeScanInterval = (secs: number) => {
    const saved = saveIntelScanIntervalSec(secs);
    setScanIntervalSec(saved);
    const eff = effectiveIntelScanIntervalSec(saved, scanAdaptive);
    void setRustIntelScanInterval(eff);
    showToast(
      pickLang(
        language,
        `全市场定时扫描间隔已调整为 ${Math.round(saved / 60)} 分钟（双端即时生效）`,
        `Market scan interval set to ${Math.round(saved / 60)} min (synced live)`
      )
    );
  };

  const handleToggleScanAdaptive = () => {
    const next = !scanAdaptive;
    setScanAdaptive(next);
    saveIntelScanAdaptive(next);
    const eff = effectiveIntelScanIntervalSec(scanIntervalSec, next);
    void setRustIntelScanInterval(eff);
    showToast(
      next
        ? pickLang(language, "已开启盘中高频 / 盘后自动省流降频", "Adaptive market-hours scan enabled")
        : pickLang(language, "已切换为全天候固定频率扫描", "Fixed-interval 24x7 scan enabled")
    );
  };

  // 将有效扫描间隔实时同步至 Rust 24×7 后台守护线程（无需重启）
  useEffect(() => {
    const eff = effectiveIntelScanIntervalSec(scanIntervalSec, scanAdaptive);
    void setRustIntelScanInterval(eff);
  }, [scanIntervalSec, scanAdaptive]);

  useEffect(() => {
    if (!snapshotReady) return;
    const flush = () => {
      if ((window as unknown as { __fcosSuppressStorageFlush?: boolean }).__fcosSuppressStorageFlush) return;
      try {
        localStorage.setItem("fcos_briefings_v2", JSON.stringify(briefingsRef.current.slice(0, 120)));
      } catch {
        // ignore
      }
    };
    const t = window.setTimeout(flush, 350);
    window.addEventListener("beforeunload", flush);
    return () => {
      window.clearTimeout(t);
      window.removeEventListener("beforeunload", flush);
    };
  }, [briefings, snapshotReady]);

  const briefingsRef = useRef(briefings);
  briefingsRef.current = briefings;
  const assetsRef = useRef(assets);
  assetsRef.current = assets;
  const agentsRef = useRef(agents);
  agentsRef.current = agents;
  const wfPipelineBusyRef = useRef(false);
  const wfPipelineLastMsRef = useRef(0);

  const applyAutoVerification = async (
    targets: BriefingEntry[],
    peers: BriefingEntry[],
    silent: boolean
  ): Promise<{ verifiedCount: number; aiCount: number }> => {
    if (targets.length === 0) return { verifiedCount: 0, aiCount: 0 };
    const vRes = await autoVerifyBriefingsWithAgent(targets, peers);
    if (vRes.updated.length === 0) return { verifiedCount: 0, aiCount: 0 };

    const byId = new Map(vRes.updated.map((u) => [u.id, u]));
    setBriefings((prev) => prev.map((b) => byId.get(b.id) ?? b));

    // 自动补充 AI 从高置信情报中提炼的 SCIIE 供应链传导边 + 资产宇宙内共现传导边（自动去重）
    const coMentionRels = deriveCoMentionRelationsFromBriefings(
      vRes.updated,
      assetsRef.current,
      relations
    );
    if (vRes.newRelations.length > 0 || coMentionRels.length > 0) {
      setRelations((prev) => {
        const existingKeys = new Set(
          prev.map((r) => `${r.source_ticker.toUpperCase()}->${r.target_ticker.toUpperCase()}`)
        );
        const additions: GraphRelationItem[] = [];
        let nextId = prev.reduce((mx, r) => Math.max(mx, r.id), 0) + 1;
        const etfSet = new Set(
          assetsRef.current.filter(isEtfAsset).map((a) => a.ticker.trim().toUpperCase())
        );
        for (const nr of vRes.newRelations) {
          const srcUp = nr.source.trim().toUpperCase();
          const dstUp = nr.target.trim().toUpperCase();
          if (!srcUp || !dstUp || srcUp === dstUp) continue;
          // 铁律：绝不允许 AI 自动提议 ETF ↔ ETF 之间的伪关联边
          if (etfSet.has(srcUp) && etfSet.has(dstUp)) continue;
          const k = `${srcUp}->${dstUp}`;
          if (existingKeys.has(k)) continue;
          existingKeys.add(k);
          additions.push({
            id: nextId++,
            source_ticker: srcUp,
            target_ticker: dstUp,
            relation_type: nr.relation,
            evidence_tier: "C",
            status: "pending_review",
            mechanism: `[AI 自动提议·待复核] ${nr.mechanism}`,
          });
        }
        for (const cr of coMentionRels) {
          const k = `${cr.source_ticker.toUpperCase()}->${cr.target_ticker.toUpperCase()}`;
          if (existingKeys.has(k)) continue;
          existingKeys.add(k);
          additions.push({ id: nextId++, ...cr });
        }
        return additions.length > 0 ? [...additions, ...prev] : prev;
      });
    }

    const newlyVerified = vRes.updated.filter((u) => u.verified);
    if (newlyVerified.length > 0) {
      const mergedPeers = [...vRes.updated, ...peers];
      void Promise.all(newlyVerified.map((x) => publishBriefingToBridge(x, mergedPeers))).then(() =>
        refreshBridgeStatus()
      );
      // 仅对已在 FCOS 资产宇宙中的标的触发 QTS 数据湖自动增量，严禁把池外标的拉入数据湖
      const universeSet = new Set(assetsRef.current.map((a) => a.ticker.trim().toUpperCase()));
      const syms = Array.from(
        new Set(
          newlyVerified
            .flatMap((x) => x.tickers)
            .map((t) => t.trim().toUpperCase())
            .filter((t) => universeSet.has(t))
        )
      );
      if (syms.length > 0) {
        void triggerQtsDataLakeAutoIngest(syms);
      }
      // 第二层：侦测指数/ETF 调仓公告（纳入/剔除），立即修正图谱成分股关联并触发持仓缓存强刷
      const rebal = detectRebalanceAnnouncements(newlyVerified, assetsRef.current, relationsRef.current);
      if (rebal.toAdd.length > 0 || rebal.toRemoveIds.length > 0) {
        const rmSet = new Set(rebal.toRemoveIds);
        setRelations((prev) => {
          const kept = prev.filter((r) => !rmSet.has(r.id));
          let nextId = kept.reduce((mx, r) => Math.max(mx, r.id), 0) + 1;
          const added = rebal.toAdd.map((r) => ({ id: nextId++, ...r }));
          return [...added, ...kept];
        });
      }
      if (rebal.etfsToForceRefresh.length > 0) {
        void syncEtfHoldingsForUniverse(rebal.etfsToForceRefresh, assetsRef.current, true, true);
      }
    }

    if (!silent && vRes.autoVerifiedCount > 0) {
      showToast(
        pickLang(
          language,
          `智能体已自动核验通过 ${vRes.autoVerifiedCount} 条情报（AI 模型 ${vRes.aiVerifiedCount} 条）并直推 QTS`,
          `Auto-verified ${vRes.autoVerifiedCount} intel items (${vRes.aiVerifiedCount} via LLM) & pushed to QTS`
        )
      );
    }
    return { verifiedCount: vRes.autoVerifiedCount, aiCount: vRes.aiVerifiedCount };
  };

  const handleRunBatchAutoVerify = async () => {
    const freshPending = briefingsRef.current
      .filter((b) => !b.verified && !b.verificationReason)
      .slice(0, 12);
    const unverified =
      freshPending.length > 0
        ? freshPending
        : briefingsRef.current.filter((b) => !b.verified).slice(0, 12);
    if (unverified.length === 0) {
      showToast(pickLang(language, "当前情报已全部核验完成", "All briefings are already verified"));
      return;
    }
    const r = await applyAutoVerification(unverified, briefingsRef.current, false);
    if (r.verifiedCount === 0) {
      showToast(
        pickLang(
          language,
          "已完成自动核验审查：当前待核实条目置信度不足或尚未配置大模型，请检查治理中心模型接入",
          "Auto-verify complete: no item met >=80% confidence (check model setup in Governance)"
        )
      );
    }
  };

  const handleAutoVerifySingle = async (id: string) => {
    const target = briefingsRef.current.find((b) => b.id === id);
    if (!target) return;
    if (target.verified) {
      showToast(pickLang(language, "该情报已完成自动核验", "Briefing is already verified"));
      return;
    }
    const r = await applyAutoVerification([target], briefingsRef.current, false);
    if (r.verifiedCount === 0) {
      showToast(
        pickLang(
          language,
          "本条未命中官源/双源印证且大模型置信度不足（或尚未接入大模型），已记入观察级",
          "Item did not reach >=80% confidence or LLM is not configured; marked watch-level"
        )
      );
    }
  };

  const handleRunIntelScan = async (silent = false): Promise<{ scannedCount: number; newEntries: BriefingEntry[] }> => {
    if (intelScanningRef.current) return { scannedCount: 0, newEntries: [] };
    intelScanningRef.current = true;
    setIntelScanning(true);
    try {
      const res = await runAgentIntelScan(briefingsRef.current);
      // 每轮自动扫描同步触发 OSINT 雷达快照缓存刷新（确保角标与智能体上下文始终最新）
      window.dispatchEvent(new Event("fcos-osint-radar-refresh"));
      if (res.usedLiveNetwork && res.newEntries.length > 0) {
        // 按「资产宇宙 + T1/T2/T3 研究层级」降噪分流：屏蔽池外杂音，仅池外极高确定性 S1 送入右上角通知信箱
        const partitioned = partitionBriefingsByUniverse(res.newEntries, assetsRef.current);
        if (partitioned.outsideOpportunities.length > 0) {
          setOutsideOpportunities((prev) => {
            const seenKeys = new Set(prev.map((x) => `${x.ticker}:${x.title.trim().toLowerCase()}`));
            const freshOpps = partitioned.outsideOpportunities.filter(
              (x) => !seenKeys.has(`${x.ticker}:${x.title.trim().toLowerCase()}`)
            );
            return freshOpps.length > 0 ? [...freshOpps, ...prev].slice(0, 30) : prev;
          });
        }
        const focusedEntries = partitioned.kept;
        if (focusedEntries.length > 0) {
          setBriefings((prev) => {
            const seen = new Set(prev.map((x) => x.title.trim().toLowerCase()));
            const fresh = focusedEntries.filter((x) => !seen.has(x.title.trim().toLowerCase()));
            return fresh.length > 0 ? [...fresh, ...prev] : prev;
          });
        }
        const snapshotPeers = [...focusedEntries, ...briefingsRef.current];
        // V22/V31：采集完毕后把本轮聚焦新增 + 队列中待核验的高优存量一并推进自动核验（连模型即全自动清空积压）
        const freshIds = new Set(focusedEntries.map((x) => x.id));
        const backlog = briefingsRef.current
          .filter((b) => !b.verified && !b.verificationReason && !freshIds.has(b.id))
          .sort((a, b) => (a.tier === "S1" ? 0 : a.tier === "S2" ? 1 : 2) - (b.tier === "S1" ? 0 : b.tier === "S2" ? 1 : 2))
          .slice(0, 6);
        const verifyTargets = [...focusedEntries, ...backlog];
        const verifyRes = await applyAutoVerification(verifyTargets, snapshotPeers, true);
        // 未通过自动核验的 S1/S2 仍以观察级信号同步至桥接，确保看板不断流
        if (verifyRes.verifiedCount === 0 && focusedEntries.length > 0) {
          void Promise.all(
            focusedEntries
              .filter((x) => x.tier === "S1" || x.tier === "S2")
              .map((x) => publishBriefingToBridge(x, snapshotPeers))
          ).then(() => refreshBridgeStatus());
        }
        if (!silent) {
          const noiseHint =
            partitioned.filteredNoiseCount > 0 ? ` · 过滤池外噪音 ${partitioned.filteredNoiseCount} 条` : "";
          const oppHint =
            partitioned.outsideOpportunities.length > 0
              ? ` · 池外高确定性机会 ${partitioned.outsideOpportunities.length} 条已入右上角信箱`
              : "";
          showToast(
            pickLang(
              language,
              `智能体已聚焦采集 ${focusedEntries.length} 条资产宇宙情报（核验通过 ${verifyRes.verifiedCount} 条${noiseHint}${oppHint}）`,
              `Synced ${focusedEntries.length} universe-focused items (${verifyRes.verifiedCount} verified, ${partitioned.filteredNoiseCount} noise filtered)`
            )
          );
        }
      } else {
        // 本轮无新增时，顺手自动核验队列中尚未核验的近期高优条目（优先 S1/S2）
        const backlog = briefingsRef.current
          .filter((b) => !b.verified && !b.verificationReason)
          .sort((a, b) => (a.tier === "S1" ? 0 : a.tier === "S2" ? 1 : 2) - (b.tier === "S1" ? 0 : b.tier === "S2" ? 1 : 2))
          .slice(0, 10);
        const backlogRes =
          backlog.length > 0
            ? await applyAutoVerification(backlog, briefingsRef.current, true)
            : { verifiedCount: 0, aiCount: 0 };
        if (!silent) {
          showToast(
            backlogRes.verifiedCount > 0
              ? pickLang(
                  language,
                  `扫描 ${res.scannedCount} 条无新增，智能体顺带自动核验 ${backlogRes.verifiedCount} 条存量高优情报`,
                  `Scanned ${res.scannedCount} signals; auto-verified ${backlogRes.verifiedCount} backlog item(s)`
                )
              : pickLang(
                  language,
                  `智能体已扫描 ${res.scannedCount} 条信号，暂无重复外新增热点`,
                  `Scanned ${res.scannedCount} signals — all caught up`
                )
          );
        }
      }
      return { scannedCount: res.scannedCount, newEntries: res.newEntries };
    } finally {
      intelScanningRef.current = false;
      setIntelScanning(false);
    }
  };

  const handleRunJointInspection = async (): Promise<string> => {
    const [scanRes, liveTel, qtsCtx, brSt] = await Promise.all([
      handleRunIntelScan(true),
      fetchQtsTelemetry(),
      fetchQtsResearchContext(),
      getBridgeStatus(),
    ]);
    setQtsTelemetry(liveTel);
    setBridgeStatus(brSt);

    const latestBriefs = [...scanRes.newEntries, ...briefingsRef.current];
    const topHighPri = latestBriefs
      .filter((b) => b.tier === "S1" || b.tier === "S2")
      .slice(0, 3);
    const quoteSnap = benchmarkQuotes
      .filter((q) => q.val !== "—")
      .slice(0, 4)
      .map((q) => `${q.sym} $${q.val} (${q.chg})`)
      .join(" · ");

    const alertTxtZh = liveTel.openAlerts === null ? "不可用(guardd未启动)" : `${liveTel.openAlerts} 条`;
    const alertTxtEn = liveTel.openAlerts === null ? "Unavailable (guardd offline)" : String(liveTel.openAlerts);
    const execHintZh = liveTel.tradingdOnline ? "" : " · 执行守护待启动";
    const execHintEn = liveTel.tradingdOnline ? "" : " · tradingd offline";

    recordEditLog(
      "双端联合巡检",
      `扫描 ${scanRes.scannedCount} 条信号（新增 ${scanRes.newEntries.length} 条）· QTS ${liveTel.halted ? "HALT" : liveTel.mode} · 告警 ${alertTxtZh}`
    );
    showToast(
      pickLang(
        language,
        `双端巡检完成：扫描 ${scanRes.scannedCount} 条情报（新增 ${scanRes.newEntries.length}），QTS ${liveTel.halted ? "HALT" : liveTel.mode}`,
        `Joint inspection complete: ${scanRes.newEntries.length} new intel, QTS ${liveTel.halted ? "HALT" : liveTel.mode}`
      )
    );

    if (language === "en") {
      const lines = [
        `📋 FCOS × QTS Dual-System Inspection Report (${new Date().toTimeString().slice(0, 8)})`,
        "",
        `① FCOS Intel Sentinel`,
        `- Scanned ${scanRes.scannedCount} signals · ${scanRes.newEntries.length} new high-priority item(s) synced to Bridge Outbox (${brSt.outbox_today_count} today / ${brSt.outbox_total_count} total)`,
        ...topHighPri.map((b) => `  • [${b.tier}] ${b.title} (${b.tickers.map((t) => `$${t}`).join(", ") || "Macro"})`),
        "",
        `② QTS Quant Engine Status`,
        `- Mode: ${liveTel.halted ? `⛔ HALT (${liveTel.haltReason || "Risk Guard"})` : brSt.qts_apid_online ? `${liveTel.mode}${execHintEn}` : "Standby (Offline)"} · Open Alerts: ${alertTxtEn}`,
        `- Market Lake: ${qtsCtx.marketSymbols.length} symbol(s) · Strategies: ${qtsCtx.activeStrategies.length} · Pre-Reg: ${qtsCtx.preregCount}`,
        "",
        `③ Market Benchmarks (${quoteFeedMeta.realtimeActive ? "Realtime LIVE" : "Free Delayed 15m"})`,
        `- ${quoteSnap || "Waiting for upstream quotes"}`,
        `- Active FCOS Watchlist: ${assets.filter((a) => a.status !== "archived").length} symbol(s)`,
        "",
        `Tip: Reply with "Open NVDA chart", "@all analyze top S1 catalyst", or "Download AAPL 5y daily bars" to follow up.`,
      ];
      return lines.join("\n");
    }

    const lines = [
      `📋 FCOS × QTS 双端联合巡检简报（${new Date().toTimeString().slice(0, 8)}）`,
      "",
      `① FCOS 情报哨兵巡检`,
      `- 本轮扫描 ${scanRes.scannedCount} 条外部信号 · 新增 ${scanRes.newEntries.length} 条入库并同步至 Bridge Outbox（今日 ${brSt.outbox_today_count} / 累计 ${brSt.outbox_total_count}）`,
      ...topHighPri.map((b) => `  • [${b.tier}] ${b.title}（${b.tickers.map((t) => `$${t}`).join("、") || "宏观"}）`),
      "",
      `② QTS 量化端实时态势`,
      `- 运行模式：${liveTel.halted ? `⛔ HALT 急停（${liveTel.haltReason || "风控保护"}）` : brSt.qts_apid_online ? `${liveTel.mode}${execHintZh}` : "待联调（未启动）"} · 未确认告警：${alertTxtZh}`,
      `- 历史数据湖：${qtsCtx.marketSymbols.length} 个标的 · 策略库：${qtsCtx.activeStrategies.length} 个 · 实验预注册：${qtsCtx.preregCount} 项`,
      "",
      `③ 市场基准与自选快览（${quoteFeedMeta.realtimeActive ? "实时订阅 LIVE" : "免费延迟 15m"}）`,
      `- ${quoteSnap || "行情快照待获取"}`,
      `- FCOS 活跃自选池：${assets.filter((a) => a.status !== "archived").length} 只标的（已自动对账至 QTS FCOS同步组）`,
      "",
      `💡 可直接追问（如：「@all 深度拆解第一条 S1 催化」或「打开 NVDA K线」）。`,
    ];
    return lines.join("\n");
  };

  const handleRunIntelScanRef = useRef(handleRunIntelScan);
  handleRunIntelScanRef.current = handleRunIntelScan;

  useEffect(() => {
    if (!autoIntelScan) return;
    const effMs = effectiveIntelScanIntervalSec(scanIntervalSec, scanAdaptive) * 1000;
    const bootTimer = setTimeout(() => {
      void handleRunIntelScanRef.current(true).then((res) => {
        if (res.scannedCount > 0) {
          const clk = getEtClockParts();
          const stamp = `${clk.dateEt} ${String(clk.hour).padStart(2, "0")}:${String(clk.minute).padStart(2, "0")} ET`;
          setSopState(saveDailySopState({ preMarketScanAt: stamp }));
        }
      });
    }, 3500);
    const loopTimer = setInterval(() => {
      void handleRunIntelScanRef.current(true);
    }, effMs);
    return () => {
      clearTimeout(bootTimer);
      clearInterval(loopTimer);
    };
  }, [autoIntelScan, scanIntervalSec, scanAdaptive]);

  const toggleAutoIntelScan = () => {
    const next = !autoIntelScan;
    setAutoIntelScan(next);
    try {
      localStorage.setItem("fcos_auto_intel_scan_v1", next ? "1" : "0");
    } catch {
      // ignore quota
    }
    showToast(
      next
        ? pickLang(language, "已开启智能体后台自动情报采集与筛选同步", "Auto intel collection enabled", "AI自動情報収集を有効化しました", "已開啟智能體後台自動情報採集與篩選同步")
        : pickLang(language, "已暂停后台自动情报采集", "Auto intel collection paused", "AI自動情報収集を停止しました", "已暫停後台自動情報採集")
    );
  };
  const [relations, setRelations] = useState<GraphRelationItem[]>(() => {
    let base: GraphRelationItem[] = [];
    try {
      const saved = localStorage.getItem("fcos_relations_v2");
      if (saved) base = JSON.parse(saved) as GraphRelationItem[];
    } catch {
      // ignore
    }
    // One-time migration of legacy Obsidian graph dual-storage keys into single source of truth
    try {
      const legacyDelRaw = localStorage.getItem("fcos_deleted_graph_rels_v1");
      const legacyAddRaw = localStorage.getItem("fcos_custom_graph_rels_v1");
      if (legacyDelRaw || legacyAddRaw) {
        const delSet = new Set<number>(legacyDelRaw ? (JSON.parse(legacyDelRaw) as number[]) : []);
        const filtered = base.filter((r) => !delSet.has(r.id));
        const existingIds = new Set(filtered.map((r) => r.id));
        const extra = legacyAddRaw
          ? (JSON.parse(legacyAddRaw) as GraphRelationItem[]).filter((r) => !existingIds.has(r.id) && !delSet.has(r.id))
          : [];
        base = [...extra, ...filtered];
        localStorage.removeItem("fcos_deleted_graph_rels_v1");
        localStorage.removeItem("fcos_custom_graph_rels_v1");
      }
    } catch {
      // ignore
    }
    return base;
  });

  const relationsRef = useRef(relations);
  relationsRef.current = relations;

  useEffect(() => {
    if (!snapshotReady) return;
    const flush = () => {
      if ((window as unknown as { __fcosSuppressStorageFlush?: boolean }).__fcosSuppressStorageFlush) return;
      try {
        localStorage.setItem("fcos_universe_assets_v2", JSON.stringify(assetsRef.current));
      } catch {
        // ignore quota
      }
    };
    const t = window.setTimeout(flush, 350);
    window.addEventListener("beforeunload", flush);
    return () => {
      window.clearTimeout(t);
      window.removeEventListener("beforeunload", flush);
    };
  }, [assets, snapshotReady]);
  useEffect(() => {
    if (!snapshotReady) return;
    try {
      localStorage.setItem("fcos_industry_tags_v2", JSON.stringify(tags));
    } catch {
      // ignore quota
    }
  }, [tags, snapshotReady]);
  useEffect(() => {
    if (!snapshotReady) return;
    try {
      localStorage.setItem("fcos_tag_mappings_v2", JSON.stringify(tagMappings));
    } catch {
      // ignore quota
    }
  }, [tagMappings, snapshotReady]);
  useEffect(() => {
    if (!snapshotReady) return;
    setRelations((prev) => pruneAutoEtfToEtfRelations(prev, assets));
  }, [assets, snapshotReady]);

  useEffect(() => {
    if (!snapshotReady) return;
    const flush = () => {
      if ((window as unknown as { __fcosSuppressStorageFlush?: boolean }).__fcosSuppressStorageFlush) return;
      try {
        localStorage.setItem("fcos_relations_v2", JSON.stringify(relationsRef.current));
      } catch {
        // ignore quota
      }
    };
    const t = window.setTimeout(flush, 350);
    window.addEventListener("beforeunload", flush);
    return () => {
      window.clearTimeout(t);
      window.removeEventListener("beforeunload", flush);
    };
  }, [relations, snapshotReady]);

  // Overlays & UI Navigation History (for Step-Back without modifying saved data)
  const [drawerTicker, setDrawerTicker] = useState<string | null>(null);
  const [lastViewedTicker, setLastViewedTicker] = useState<string>("NVDA");
  const [marketStripMode, setMarketStripMode] = useState<"indices" | "follow">("indices");
  const [activeEngine, setActiveEngine] = useState<SubscriptionEngineId>(() =>
    normalizeSubscriptionEngineId(localStorage.getItem("fcos_active_sub_engine"))
  );
  const [cliStatus, setCliStatus] = useState<CliDetectResult | null>(() => getCachedCliStatus());
  const [cliBannerDismissed, setCliBannerDismissed] = useState(false);
  const [cliBannerBusy, setCliBannerBusy] = useState(false);

  // 启动时自动在后台静默探测所有本机 CLI 安装与真实登录态（agy / claude / codex）
  useEffect(() => {
    let alive = true;
    const unsub = subscribeCliStatus((next) => {
      if (alive) setCliStatus(next);
    });
    const unsubAuth = subscribeCliAuthCompleted((eng, fresh) => {
      if (!alive) return;
      setCliStatus(fresh);
      showToast(`✓ ${ENGINE_META[eng].short} 授权已完成，已自动切入后台静默托管！`);
    });
    void detectCliEngines(true)
      .then((res) => {
        if (!alive || !res) return;
        setCliStatus(res);
        const cur = normalizeSubscriptionEngineId(localStorage.getItem("fcos_active_sub_engine"));
        const curInstalled =
          (cur === "agy" && res.agy_installed) ||
          (cur === "claude" && res.claude_installed) ||
          (cur === "codex" && res.codex_installed) ||
          cur === "api";
        const readyFallback = findFirstReadyCliEngine(res);
        if (!curInstalled && readyFallback) {
          setActiveEngine(readyFallback);
          try {
            localStorage.setItem("fcos_active_sub_engine", readyFallback);
          } catch {
            // ignore
          }
          const cfg = loadMultiModelConfig();
          saveMultiModelConfig({
            ...cfg,
            leadEngine: readyFallback,
            slots: {
              ...cfg.slots,
              [readyFallback]: { ...cfg.slots[readyFallback], enabled: true },
            },
          });
        }
      })
      .catch(() => {
        // ignore probe error
      });
    return () => {
      alive = false;
      unsub();
      unsubAuth();
    };
  }, []);

  const activeEngineReadiness = getEngineReadiness(activeEngine, cliStatus);
  const readyAltCli = findFirstReadyCliEngine(cliStatus);
  const showGlobalAuthBanner =
    !cliBannerDismissed &&
    Boolean(cliStatus) &&
    activeEngine !== "api" &&
    (activeEngineReadiness.state === "not_logged_in" ||
      activeEngineReadiness.state === "not_installed");

  useEffect(() => {
    // 切换引擎后重新允许展示告警，避免遗漏未登录提醒
    setCliBannerDismissed(false);
  }, [activeEngine]);

  const handleEngineChange = (eng: SubscriptionEngineId) => {
    setActiveEngine(eng);
    localStorage.setItem("fcos_active_sub_engine", eng);
    const cfg = loadMultiModelConfig();
    if (cfg.leadEngine !== eng || !cfg.slots[eng]?.enabled) {
      saveMultiModelConfig({
        ...cfg,
        leadEngine: eng,
        slots: {
          ...cfg.slots,
          [eng]: { ...cfg.slots[eng], enabled: true },
        },
      });
    } else {
      window.dispatchEvent(new Event("fcos-module-sync"));
    }
  };

  // Remember last-visited sub-tab inside each of the 4 consolidated workspaces
  const lastSubTabRef = useRef<Record<WorkspaceId, TabId>>({
    overview: "nexus",
    market_intel: "intelligence",
    ai_workbench: "codex",
    governance: "governance",
  });

  const activeWorkspace = workspaceForTab(activeTab);

  // V14 极简二级子页条：仅在包含多子页的工作区（情报与市场 / AI 投研中心）出现，指挥中心与治理页 0 额外高度
  const renderSubTabStrip = () => {
    if (activeWorkspace.tabs.length <= 1) return null;
    return (
      <div
        className={`fcos-keep-color px-3 py-1 border-b flex items-center gap-1 overflow-x-auto shrink-0 transition-colors ${
          isLight
            ? "bg-slate-50 border-[#dce3ec]"
            : "bg-[#0e141f] border-[#1f293a]"
        }`}
      >
        {activeWorkspace.tabs
          .filter((sub) => uiMode === "expert" || !sub.expertOnly || activeTab === sub.id)
          .map((sub) => {
            const SubIcon = sub.icon;
            const subActive = activeTab === sub.id;
            const subLabel = ui.nav[sub.id] ?? sub.label;
            return (
              <button
                key={sub.id}
                type="button"
                onClick={() => navigateTab(sub.id)}
                className={`px-2.5 py-0.5 rounded-md text-[11px] flex items-center gap-1 whitespace-nowrap transition cursor-pointer ${
                  subActive
                    ? isLight
                      ? "bg-white text-sky-700 font-bold shadow-xs border border-sky-200"
                      : "bg-[#1a2436] text-[#7cc0ff] font-bold border border-[#4da6ff]/40"
                    : isLight
                    ? "text-slate-600 hover:text-slate-900 border border-transparent"
                    : "text-[#8ea1b8] hover:text-[#ebf0f6] border border-transparent"
                }`}
              >
                <SubIcon className="w-3 h-3 shrink-0" />
                <span>{subLabel}</span>
              </button>
            );
          })}
      </div>
    );
  };
  const navigateTab = (tab: TabId) => {
    const normalized: TabId = tab === "research" ? "codex" : tab;
    if (tab === "research") {
      setAiCockpitMode("agents");
    } else if (tab === "codex" && activeTab !== "codex") {
      setAiCockpitMode("chat");
    }
    const ws = workspaceForTab(normalized);
    const tabMeta = ws.tabs.find((t) => t.id === normalized);
    if (!tabMeta?.expertOnly || uiMode === "expert") {
      lastSubTabRef.current[ws.id] = normalized;
    }
    if (normalized === activeTab && !drawerTicker) return;
    setDrawerTicker(null);
    setActiveTab(normalized);
  };

  const openTickerDrawer = (tk: string) => {
    const norm = tk.trim().toUpperCase();
    if (!norm) return;
    setLastViewedTicker(norm);
    setDrawerTicker((prev) => (prev === norm ? prev : norm));
  };
  const [cmdOpen, setCmdOpen] = useState(false);
  const [aiCopilotOpen, setAiCopilotOpen] = useState(false);
  const [inspectSeq, setInspectSeq] = useState(0);
  const [telemetryMenuOpen, setTelemetryMenuOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [editLogOpen, setEditLogOpen] = useState(false);
  const editLogOpenRef = useRef(false);
  editLogOpenRef.current = editLogOpen;
  const [editLogs, setEditLogs] = useState<EditLogEntry[]>(() => getEditLogs());
  const [toast, setToast] = useState<string | null>(null);

  useEffect(() => {
    if (editLogOpen) setEditLogs(getEditLogs());
  }, [editLogOpen]);

  useEffect(() => {
    const onLogsUpdated = () => {
      if (editLogOpenRef.current) setEditLogs(getEditLogs());
    };
    window.addEventListener("fcos-edit-log-updated", onLogsUpdated);
    return () => {
      window.removeEventListener("fcos-edit-log-updated", onLogsUpdated);
    };
  }, []);
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    items: ContextMenuItem[];
  } | null>(null);

  // Add Tag Mapping Modal
  const [tagModalTicker, setTagModalTicker] = useState<string | null>(null);
  const [tagModalSlug, setTagModalSlug] = useState<string>("theme-ai-capex");
  const [tagModalNote, setTagModalNote] = useState<string>("");
  const [tagModalExposure, setTagModalExposure] = useState<"core" | "significant" | "emerging">(
    "significant"
  );

  const toastTimerRef = useRef<number | null>(null);
  const showToast = (msg: string) => {
    setToast(msg);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    const ms = msg.length > 36 ? 4500 : 2800;
    toastTimerRef.current = window.setTimeout(() => {
      setToast((cur) => (cur === msg ? null : cur));
      toastTimerRef.current = null;
    }, ms);
  };

  const openApiConfigPanel = () => {
    setAiCopilotOpen(false);
    setActiveSystem("fcos");
    setAiCockpitMode("chat");
    navigateTab("codex");
    setOpenApiConfigSeq((n) => n + 1);
  };

  useEffect(() => {
    fetchHealth().then(setHealth);
  }, []);

  const [activeSystem, setActiveSystem] = useState<"fcos" | "qts">("fcos");
  const [bridgeReady, setBridgeReady] = useState(false);
  const [bridgeSyncSeq, setBridgeSyncSeq] = useState(0);
  const [qtsNavigateSignal, setQtsNavigateSignal] = useState<{
    seq: number;
    page: string;
    symbol?: string;
  }>({
    seq: 0,
    page: "overview",
  });
  const [qtsTelemetry, setQtsTelemetry] = useState<QtsLiveTelemetry>({
    online: false,
    mode: "OFFLINE",
    halted: false,
    haltReason: "",
    openAlerts: 0,
  });
  const [followQuote, setFollowQuote] = useState<{
    ticker: string;
    last: string;
    changePct: string;
    sourceLabel: string;
    up: boolean | null;
  }>({
    ticker: "NVDA",
    last: "—",
    changePct: "—",
    sourceLabel: "未入湖 / 无实时报价",
    up: null,
  });
  const [startingApid, setStartingApid] = useState(false);
  const [bridgeStatus, setBridgeStatus] = useState<BridgeStatusInfo>({
    qts_apid_online: false,
    qts_apid_addr: "127.0.0.1:8730",
    qts_proxy_url: "http://127.0.0.1:18730/",
    bridge_dir: "%LOCALAPPDATA%\\FCOS-QTS-Bridge",
    outbox_today_count: 0,
    outbox_total_count: 0,
    live_quote_count: 0,
    qts_auto_auth_ready: false,
    qts_managed_by_fcos: false,
    qts_token_id_hint: "",
  });
  const [bridgeSyncing, setBridgeSyncing] = useState(false);

  const [qtsActivePage, setQtsActivePage] = useState<string>("overview");
  const lastQtsSubRef = useRef<Record<string, string>>({});

  const syncQtsActiveGroup = (page: string) => {
    setQtsActivePage(page);
    const groups = uiMode === "simple" ? QTS_SIMPLE_NAV : QTS_EXPERT_NAV;
    const grp = groups.find((g) => g.pages.includes(page));
    if (grp) {
      lastQtsSubRef.current[grp.id] = page;
    }
  };

  const jumpToQts = (page: string, symbol?: string) => {
    setActiveSystem("qts");
    syncQtsActiveGroup(page);
    setQtsNavigateSignal((s) => ({ seq: s.seq + 1, page, symbol }));
  };

  const refreshBridgeStatus = async (): Promise<BridgeStatusInfo> => {
    const st = await getBridgeStatus();
    setBridgeStatus((prev) => (JSON.stringify(prev) === JSON.stringify(st) ? prev : st));
    setBridgeReady((prev) => (prev ? prev : true));
    if (st.qts_apid_online) {
      const tel = await fetchQtsTelemetry();
      setQtsTelemetry((prev) => (JSON.stringify(prev) === JSON.stringify(tel) ? prev : tel));
    } else {
      const offlineTel: QtsLiveTelemetry = {
        online: false,
        mode: "OFFLINE",
        halted: false,
        haltReason: "",
        openAlerts: 0,
      };
      setQtsTelemetry((prev) => (JSON.stringify(prev) === JSON.stringify(offlineTel) ? prev : offlineTel));
    }
    return st;
  };

  const handleStartQtsApid = async (forceReissue = false) => {
    if (startingApid) return;
    setStartingApid(true);
    try {
      const res = await ensureQtsStarted(forceReissue);
      await refreshBridgeStatus();
      showToast(res.message);
    } finally {
      setStartingApid(false);
    }
  };

  useEffect(() => {
    let alive = true;
    let bootDone = false;
    const bootTimers: ReturnType<typeof setTimeout>[] = [];
    const probe = async () => {
      const st = await refreshBridgeStatus();
      if (alive && st.qts_apid_online && !bootDone) {
        bootDone = true;
        bootTimers.forEach(clearTimeout);
      }
    };
    void probe();
    // 冷启动自动回水本地磁盘持久化 AI 终端历史对话（换机恢复后立即可见）
    void rehydrateAiHistoryFromDisk(120);
    // 后台自动增量容灾调度（每 5 分钟检查一次，实际按最小 15 分钟节流，仅在用户开启并验真后静默同步）
    const drTimer = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      void runAutoIncrementalDrSyncIfDue(15 * 60 * 1000);
    }, 5 * 60 * 1000);
    // 启动初期高频探测（每 0.8~2s），一旦检测到在线即立即清理剩余定时器，绝不空跑
    for (const ms of [800, 1600, 2600, 3800, 5500, 8000]) {
      bootTimers.push(setTimeout(() => { if (!bootDone) void probe(); }, ms));
    }
    const t = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      void refreshBridgeStatus();
    }, 15000);
    return () => {
      clearInterval(drTimer);
      alive = false;
      bootTimers.forEach(clearTimeout);
      clearInterval(t);
    };
  }, []);

  const [quoteFeedMeta, setQuoteFeedMeta] = useState<{
    activeTier: ActiveQuoteTier;
    realtimeActive: boolean;
    upgradeHint: string;
    count: number;
  }>({
    activeTier: "NONE",
    realtimeActive: false,
    upgradeHint: "默认使用免费 15 分钟延迟行情，配置 Polygon 实时或连接 IBKR 后自动升级",
    count: 0,
  });

  // Unified Auto-Upgrading Quote Feed (Free Delayed 15m -> Auto-Upgrade Polygon/IBKR Realtime)
  useEffect(() => {
    let alive = true;
    const sym = lastViewedTicker.toUpperCase();
    const syncQuotes = async () => {
      if (typeof document !== "undefined" && document.hidden) return;
      try {
        // 1. Instant 0ms hydration from Rust shared memory cache for followed ticker
        const cachedFollow = await getLiveQuotesSnapshot([sym]);
        if (alive && cachedFollow.length > 0 && cachedFollow[0].last) {
          const cf = cachedFollow[0];
          const chg = cf.change_pct || "—";
          const nextFollow = {
            ticker: sym,
            last: cf.last,
            changePct: chg,
            sourceLabel:
              cf.market_data_type === "REALTIME"
                ? "实时订阅 LIVE"
                : cf.market_data_type === "DELAYED"
                ? "免费延迟 15m"
                : "数据湖收盘",
            up: chg === "—" ? null : !chg.trim().startsWith("-"),
          };
          setFollowQuote((prev) => (JSON.stringify(prev) === JSON.stringify(nextFollow) ? prev : nextFollow));
        }

        // 2. Fetch unified quotes from QTS /v1/market/quotes (auto-upgrades if subscribed)
        if (bridgeStatus.qts_apid_online) {
          const targetSyms = Array.from(
            new Set([
              ...BENCHMARK_SYMBOLS.map((b) => b.sym),
              sym,
              ...assets.slice(0, 8).map((a) => a.ticker.toUpperCase()),
            ])
          );
          const batch = await fetchUnifiedMarketQuotes(targetSyms);
          if (!alive) return;
          if (batch && batch.quotes.length > 0) {
            const bySym = new Map(batch.quotes.map((q) => [q.symbol.toUpperCase(), q]));
            const nextMeta = {
              activeTier: batch.active_tier,
              realtimeActive: batch.realtime_subscription_active,
              upgradeHint: batch.upgrade_hint,
              count: batch.quotes.length,
            };
            setQuoteFeedMeta((prev) => (JSON.stringify(prev) === JSON.stringify(nextMeta) ? prev : nextMeta));
            const nextBench = BENCHMARK_SYMBOLS.map((b) => {
              const q = bySym.get(b.sym);
              if (!q) {
                return { sym: b.sym, val: "—", chg: "待获取", up: null, source: "pending" };
              }
              const chg = q.change_pct || "—";
              return {
                sym: b.sym,
                val: q.last,
                chg,
                up: chg === "—" ? null : !chg.trim().startsWith("-"),
                source:
                  q.market_data_type === "REALTIME"
                    ? `实时 (${q.source})`
                    : q.market_data_type === "DELAYED"
                    ? `延迟 ${q.delay_minutes}m (${q.source})`
                    : `数据湖收盘`,
              };
            });
            setBenchmarkQuotes((prev) => (JSON.stringify(prev) === JSON.stringify(nextBench) ? prev : nextBench));
            const fq = bySym.get(sym);
            if (fq) {
              const chg = fq.change_pct || "—";
              const nextFollow = {
                ticker: sym,
                last: fq.last,
                changePct: chg,
                sourceLabel:
                  fq.market_data_type === "REALTIME"
                    ? "实时订阅 LIVE"
                    : fq.market_data_type === "DELAYED"
                    ? `免费延迟 ${fq.delay_minutes}m`
                    : "数据湖收盘",
                up: chg === "—" ? null : !chg.trim().startsWith("-"),
              };
              setFollowQuote((prev) => (JSON.stringify(prev) === JSON.stringify(nextFollow) ? prev : nextFollow));
              return;
            }
          }

          // 3. Fallback to local DataLake daily bar for followed ticker if upstream missed it
          const barsRes = await fetchQtsRecentBars(sym, "1d", 2);
          if (!alive) return;
          if (barsRes.ok && barsRes.bars.length > 0) {
            const latest = barsRes.bars[barsRes.bars.length - 1];
            const prev = barsRes.bars.length >= 2 ? barsRes.bars[barsRes.bars.length - 2] : null;
            const cLatest = Number(latest.close);
            const cPrev = prev ? Number(prev.close) : NaN;
            if (Number.isFinite(cLatest)) {
              const pct =
                Number.isFinite(cPrev) && cPrev > 0
                  ? `${cLatest >= cPrev ? "+" : ""}${(((cLatest - cPrev) / cPrev) * 100).toFixed(2)}%`
                  : "—";
              const nextFollow = {
                ticker: sym,
                last: cLatest.toFixed(2),
                changePct: pct,
                sourceLabel: `数据湖日线 (${latest.start.slice(0, 10)})`,
                up: pct === "—" ? null : cLatest >= cPrev,
              };
              setFollowQuote((prevQ) => (JSON.stringify(prevQ) === JSON.stringify(nextFollow) ? prevQ : nextFollow));
              return;
            }
          }
        }
      } catch {
        // ignore transient network errors
      }
    };
    const quotesNeeded = activeSystem === "fcos" && (marketStripOpen || activeTab === "market");
    if (!quotesNeeded) {
      return () => {
        alive = false;
      };
    }
    void syncQuotes();
    const timer = setInterval(() => void syncQuotes(), 30000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [lastViewedTicker, bridgeStatus.qts_apid_online, assets, activeSystem, marketStripOpen, activeTab]);

  // Debounced silent auto-sync: 严格等待冷启动磁盘快照恢复完毕后再推送，绝不把空资产池覆盖到 QTS Outbox
  const lastAutoSyncSigRef = useRef<string>("");
  useEffect(() => {
    if (!snapshotReady) return;
    const activeTickersSig = assets
      .filter((a) => a.status !== "archived")
      .map((a) => `${a.ticker}:${a.tier}:${a.status}`)
      .sort()
      .join(",");
    const relSig = relations
      .slice(0, 60)
      .map(
        (r) =>
          `${r.id}:${r.source_ticker}:${r.target_ticker}:${r.status}:${r.evidence_tier}:${(r.mechanism ?? "").slice(0, 24)}`
      )
      .join(",");
    const briefSig = briefings
      .slice(0, 20)
      .map((b) => `${b.id}:${b.tier}:${b.verified ? 1 : 0}`)
      .join(",");
    const sig = `${bridgeStatus.qts_apid_online ? "1" : "0"}|${activeTickersSig}|${relSig}|${briefSig}`;
    if (sig === lastAutoSyncSigRef.current) return;
    const timer = setTimeout(() => {
      void (async () => {
        const keyBriefs = briefingsRef.current
          .filter(
            (b) =>
              (b.id.startsWith("LIVE-") || !String(b.publishedAt || "").startsWith("2026-11-16")) &&
              (b.verified || b.tier === "S1" || b.tier === "S2")
          )
          .slice(0, 10);
        for (const b of keyBriefs) {
          await publishBriefingToBridge(b, briefingsRef.current);
        }
        await publishSupplyChainToBridge(relations);
        await publishWatchlistToBridge(assets);
        let syncedOk = true;
        if (bridgeStatus.qts_apid_online) {
          const r = await syncBridgeWatchlistToQts();
          syncedOk = r.ok;
        }
        if (syncedOk) {
          lastAutoSyncSigRef.current = sig;
        }
        await refreshBridgeStatus();
        setBridgeSyncSeq((s) => s + 1);
      })();
    }, 900);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [assets, relations, briefings, bridgeStatus.qts_apid_online, snapshotReady]);

  useEffect(() => {
    window.dispatchEvent(
      new CustomEvent("fcos-visibility-change", {
        detail: { visible: activeSystem === "fcos" },
      })
    );
  }, [activeSystem]);

  // 轻量级自动化工作流定时调度器（经 latestRef 调用避免陈旧闭包，并将触发槽位持久化防重启双发）
  const handleSyncAllToBridgeRef = useRef<(silent?: boolean) => Promise<void>>(async () => {});
  const wfLastTriggerRef = useRef<Record<string, string>>(
    (() => {
      try {
        const saved = localStorage.getItem("fcos_wf_last_trigger_v1");
        if (saved) return JSON.parse(saved) as Record<string, string>;
      } catch {
        // ignore
      }
      return {};
    })()
  );
  const autopilotAiEnabledRef = useRef(autopilotAiEnabled);
  autopilotAiEnabledRef.current = autopilotAiEnabled;

  // 开机及 QTS 联机时把本地持久化的「自动运行 / 维护暂停」状态同步给 Rust 后台与 QTS，避免重启后前后端脱节
  useEffect(() => {
    void setAutonomousIntelEnabled(autopilotAiEnabled);
    void setPaperAutostart(autopilotAiEnabled);
    if (!autopilotAiEnabled) {
      void stopQtsPaperStack();
    }
  }, [autopilotAiEnabled]);

  useEffect(() => {
    if (!bridgeStatus.qts_apid_online || !bridgeStatus.qts_auto_auth_ready) return;
    void toggleQtsAutonomousLoop(autopilotAiEnabled).then((st) => {
      if (st) setQtsLoopState(st);
    });
  }, [autopilotAiEnabled, bridgeStatus.qts_apid_online, bridgeStatus.qts_auto_auth_ready]);

  useEffect(() => {
    const checkSchedules = () => {
      if (!autopilotAiEnabledRef.current) return;
      try {
        let raw = localStorage.getItem("fcos_agent_workflows");
        if (!raw) {
          localStorage.setItem("fcos_agent_workflows", JSON.stringify(DEFAULT_WORKFLOWS));
          raw = JSON.stringify(DEFAULT_WORKFLOWS);
        }
        const list = JSON.parse(raw) as {
          id: string;
          name: string;
          enabled: boolean;
          schedule: string;
          steps?: { action: string }[];
        }[];
        if (!Array.isArray(list)) return;
        const now = new Date();
        const nyParts = new Intl.DateTimeFormat("en-US", {
          timeZone: "America/New_York",
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
          hour12: false,
        }).formatToParts(now);
        const getPart = (type: string) => nyParts.find((p) => p.type === type)?.value ?? "00";
        const nyDay = `${getPart("year")}-${getPart("month")}-${getPart("day")}`;
        const rawNyHour = getPart("hour");
        const nyHour = rawNyHour === "24" ? "00" : rawNyHour;
        const nyMin = Number(getPart("minute"));
        for (const wf of list) {
          if (!wf?.enabled) continue;
          let slotKey: string | null = null;
          if (wf.schedule === "every_15m" && nyMin % 15 < 2) {
            slotKey = `${nyDay}T${nyHour}:${Math.floor(nyMin / 15)}`;
          } else if (wf.schedule === "hourly" && nyMin >= 0 && nyMin < 5) {
            slotKey = `${nyDay}T${nyHour}`;
          } else if (
            (wf.schedule === "daily_premarket" || wf.schedule === "market_open") &&
            nyHour === "08" &&
            nyMin >= 30 &&
            nyMin < 35
          ) {
            slotKey = `${nyDay}-pre`;
          } else if (wf.schedule === "daily_close" && nyHour === "16" && nyMin >= 15 && nyMin < 20) {
            slotKey = `${nyDay}-close`;
          }
          if (!slotKey || wfLastTriggerRef.current[wf.id] === slotKey) continue;
          wfLastTriggerRef.current[wf.id] = slotKey;
          try {
            localStorage.setItem("fcos_wf_last_trigger_v1", JSON.stringify(wfLastTriggerRef.current));
          } catch {
            // ignore
          }
          const actions = (wf.steps ?? []).map((s) => s.action);
          if (actions.length === 0 || actions.includes("fetch_intel")) {
            void handleRunIntelScanRef.current(true);
          }
          const needsAgentReasoning =
            actions.includes("analyze_supply_chain") ||
            actions.includes("extract_timeline") ||
            actions.includes("match_universe") ||
            actions.includes("publish_brief");
          if (needsAgentReasoning) {
            const nowMs = Date.now();
            if (!wfPipelineBusyRef.current && nowMs - wfPipelineLastMsRef.current >= 15 * 60_000) {
              wfPipelineBusyRef.current = true;
              wfPipelineLastMsRef.current = nowMs;
              void runAgentCatalystPipeline({
                agents: agentsRef.current,
                assets: assetsRef.current,
                mode: "fast",
                focusHint: `定时工作流触发「${wf.name}」`,
              })
                .then(() => handleSyncAllToBridgeRef.current(true))
                .catch(() => handleSyncAllToBridgeRef.current(true))
                .finally(() => {
                  wfPipelineBusyRef.current = false;
                });
            } else {
              void handleSyncAllToBridgeRef.current(true);
            }
          }
          recordEditLog("工作流自动调度", `已按计划触发「${wf.name}」(${slotKey}) 并调度智能体编队研判`);
        }
      } catch {
        // ignore invalid workflow JSON
      }
    };
    const timer = window.setInterval(checkSchedules, 60_000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // S1 事件触发工作流：冷启动先登记已有 S1 ID，仅对会话内新到达的 S1 突发事件触发，防启动重放风暴
  const handledS1IdsRef = useRef<Set<string>>(
    new Set(briefings.filter((b) => b.tier === "S1" && b.id.startsWith("LIVE-")).map((b) => b.id))
  );
  useEffect(() => {
    if (!autopilotAiEnabled) return;
    const liveS1 = briefings.filter((b) => b.tier === "S1" && b.id.startsWith("LIVE-"));
    const fresh = liveS1.filter((b) => !handledS1IdsRef.current.has(b.id));
    if (fresh.length === 0) return;
    fresh.forEach((b) => handledS1IdsRef.current.add(b.id));
    try {
      const raw = localStorage.getItem("fcos_agent_workflows");
      const list = raw
        ? (JSON.parse(raw) as { id: string; name: string; enabled: boolean; schedule: string }[])
        : DEFAULT_WORKFLOWS;
      const s1Wfs = (Array.isArray(list) ? list : []).filter(
        (w) => w?.enabled && (w.schedule === "on_s1_event" || w.schedule === "s1_event")
      );
      if (s1Wfs.length > 0) {
        const topTitle = fresh[0].title.slice(0, 60);
        for (const wf of s1Wfs) {
          recordEditLog("工作流事件触发", `S1 突发事件「${topTitle}」触发「${wf.name}」`);
        }
        const nowMs = Date.now();
        if (!wfPipelineBusyRef.current && nowMs - wfPipelineLastMsRef.current >= 15 * 60_000) {
          wfPipelineBusyRef.current = true;
          wfPipelineLastMsRef.current = nowMs;
          void runAgentCatalystPipeline({
            agents: agentsRef.current,
            assets: assetsRef.current,
            mode: "fast",
            focusHint: `S1 突发事件紧急研判：${topTitle}（关联 ${(fresh[0].tickers ?? []).join(",") || "资产宇宙"}）`,
          })
            .then(() => handleSyncAllToBridgeRef.current(true))
            .catch(() => handleSyncAllToBridgeRef.current(true))
            .finally(() => {
              wfPipelineBusyRef.current = false;
            });
          showToast(`S1 突发事件已启动极速 5 节点智能体编队研判，并将结果同步至 QTS 桥接`);
        } else {
          void handleSyncAllToBridgeRef.current(true);
          showToast(`S1 突发事件已触发 ${s1Wfs.length} 个关联工作流并同步至 QTS 桥接`);
        }
      }
    } catch {
      // ignore
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [briefings]);

  // 冷启动磁盘快照兜底：加 sessionStorage 单次恢复护栏，彻底根除不含核心键时的无限 reload 风险
  useEffect(() => {
    if (hadCoreOnBootRef.current) return;
    try {
      if (sessionStorage.getItem("fcos_snapshot_restored_once") === "1") {
        setSnapshotReady(true);
        return;
      }
    } catch {
      // ignore
    }
    let reloaded = false;
    void loadDiskWorkspaceSnapshot()
      .then((res) => {
        if (res.ok && res.bundle && Object.keys(res.bundle.keys ?? {}).length > 0) {
          const count = applyWorkspaceSnapshotBundle(res.bundle);
          if (count > 0) {
            reloaded = true;
            try {
              sessionStorage.setItem("fcos_snapshot_restored_once", "1");
            } catch {
              // ignore
            }
            recordEditLog("工作区快照自动恢复", `检测到 WebView2 缓存为空，已从磁盘快照自动恢复 ${count} 项数据`);
            window.location.reload();
          }
        }
      })
      .finally(() => {
        if (!reloaded) setSnapshotReady(true);
      });
  }, []);

  // Local-First 桌面端自动原子快照镜像（等待冷启动恢复校验完毕后再启用 15 秒防抖落盘）
  useEffect(() => {
    if (!snapshotReady) return;
    const timer = window.setTimeout(() => {
      void mirrorWorkspaceSnapshotToDisk();
    }, 15_000);
    return () => window.clearTimeout(timer);
  }, [assets, tags, tagMappings, relations, briefings, snapshotReady]);

  const bridgeSyncingRef = useRef(false);
  const handleSyncAllToBridge = async (silent = false) => {
    if (bridgeSyncingRef.current) return;
    bridgeSyncingRef.current = true;
    setBridgeSyncing(true);
    try {
      let written = 0;
      const topBriefs = briefingsRef.current.slice(0, 12);
      for (const b of topBriefs) {
        if (await publishBriefingToBridge(b, briefingsRef.current)) written += 1;
      }
      if (await publishSupplyChainToBridge(relations)) written += 1;
      if (await publishWatchlistToBridge(assets)) written += 1;
      try {
        const rawNotes = localStorage.getItem("fcos_daily_market_journal_v1");
        if (rawNotes) {
          const parsedNotes = JSON.parse(rawNotes);
          if (Array.isArray(parsedNotes)) {
            const latestDaily = parsedNotes.find(
              (n) => n && (!n.noteKind || n.noteKind === "daily")
            );
            if (latestDaily && (await publishDailyForecastToBridge(latestDaily))) written += 1;
          }
        }
      } catch {
        // ignore
      }
      const wlSync = await syncBridgeWatchlistToQts();
      await refreshBridgeStatus();
      setBridgeSyncSeq((s) => s + 1);
      if (!silent) {
        const wlSuffix = wlSync.ok && wlSync.synced > 0 ? `，已同步 ${wlSync.synced} 只自选入 QTS` : "";
        recordEditLog("FCOS×QTS 桥接", `已同步 ${written} 条无前视信号信封至 Bridge Outbox${wlSuffix}`);
        showToast(`已将情报、SCIIE 图谱、每日预判与自选池同步至 QTS Bridge (${written} 条${wlSuffix})`);
      }
    } finally {
      bridgeSyncingRef.current = false;
      setBridgeSyncing(false);
    }
  };

  const toggleUiMode = () => {
    const next: UiMode = uiMode === "simple" ? "expert" : "simple";
    setUiMode(next);
    saveUiMode(next);
    showToast(
      next === "simple"
        ? pickLang(language, "已切换为「简洁模式」（折叠底层哈希、原始信封与 CLI 指令）", "Switched to Simple Mode")
        : pickLang(language, "已切换为「专家模式」（展开全部审计账本、原始信封与底层参数）", "Switched to Expert Mode")
    );
  };

  // V11 统一全自动运行总开关（日常维护暂停 / 一键恢复）：
  // 暂停时立即软停止 QTS PAPER 执行栈（不撤已挂保护性止损）+ 暂停 QTS 5 分钟巡检 + 暂停 FCOS 24×7 后台采集；
  // 恢复时一键恢复全链路自动运行（LIVE 实盘仍永久硬锁）。
  const toggleAutopilotAi = (explicitNext?: boolean) => {
    const next = typeof explicitNext === "boolean" ? explicitNext : !autopilotAiEnabled;
    if (next === autopilotAiEnabled && typeof explicitNext === "boolean") return;
    setAutopilotAiEnabled(next);
    saveAutopilotAiEnabled(next);
    setAutoIntelScan(next);
    localStorage.setItem("fcos_auto_intel_scan_v1", next ? "1" : "0");
    void setAutonomousIntelEnabled(next);
    void setPaperAutostart(next);
    if (!next) {
      // 维护暂停态：立刻软停模拟盘自动执行栈，确保改策略/参数期间不触发任何自动下单
      void stopQtsPaperStack();
    } else {
      // 恢复自动运行：若本机已配置模拟账号且执行栈未在运行，自动按策略重新拉起
      void getQtsPaperStackStatus().then((st) => {
        if (st && st.account_hint.trim().length > 0 && !st.running) {
          void startQtsPaperStack();
        }
      });
    }
    if (bridgeStatus.qts_apid_online && bridgeStatus.qts_auto_auth_ready) {
      void toggleQtsAutonomousLoop(next).then((st) => {
        if (st) setQtsLoopState(st);
      });
    }
    if (next) {
      void triggerRustIntelCycle();
      void refreshBridgeStatus();
    }
    showToast(
      next
        ? pickLang(
            language,
            "已一键恢复全自动运行：情报采集、5 分钟多因子巡检与模拟盘自动执行均已恢复（实盘硬锁保持）",
            "Autonomous mode resumed: 24x7 intel, 5m MARS autopilot & PAPER execution active (LIVE locked)"
          )
        : pickLang(
            language,
            "已进入维护暂停模式：自动巡检与模拟盘自动下单均已软停止（不撤保护性止损），可安心修改策略与设置；完成后点击即可一键恢复",
            "Maintenance Pause ON: autopilot & PAPER execution soft-stopped (protective stops kept). Click to resume."
          )
    );
  };

  const sopBusyRef = useRef<"pre" | "post" | null>(null);
  sopBusyRef.current = sopBusy;
  const relationsLatestRef = useRef(relations);
  relationsLatestRef.current = relations;
  const bridgeOnlineLatestRef = useRef(bridgeStatus.qts_apid_online);
  bridgeOnlineLatestRef.current = bridgeStatus.qts_apid_online;
  const benchmarkQuotesLatestRef = useRef(benchmarkQuotes);
  benchmarkQuotesLatestRef.current = benchmarkQuotes;
  const sopErrorCooldownUntilRef = useRef<number>(0);
  const etfSyncBusyRef = useRef<boolean>(false);

  const handleRunPreMarketSop = async () => {
    if (sopBusyRef.current !== null) return;
    sopBusyRef.current = "pre";
    setSopBusy("pre");
    try {
      const res = await runPreMarketSopPipeline({
        briefings: briefingsRef.current,
        assets: assetsRef.current,
        relations: relationsLatestRef.current,
        onRunIntelScan: async () => {
          await handleRunIntelScanRef.current(true);
        },
        onSyncBridge: async () => {
          await handleSyncAllToBridge(true);
        },
        useLlm: true,
      });
      setSopState(res.sopState);
      recordEditLog("每日值守 SOP", res.summary);
      showToast(res.summary);
      void sendFcosWebhookAlert("premarket_selfheal", "盘前自动预判简报", res.summary);
    } catch {
      sopErrorCooldownUntilRef.current = Date.now() + 20 * 60 * 1000;
    } finally {
      sopBusyRef.current = null;
      setSopBusy(null);
    }
  };

  const handleRunPostMarketSop = async () => {
    if (sopBusyRef.current !== null) return;
    sopBusyRef.current = "post";
    setSopBusy("post");
    try {
      const res = await runPostMarketSopPipeline({
        benchmarkQuotes: benchmarkQuotesLatestRef.current,
        bridgeOnline: bridgeOnlineLatestRef.current,
        useLlm: true,
      });
      setSopState(res.sopState);
      recordEditLog("每日值守 SOP", res.summary);
      showToast(res.summary);
      void sendFcosWebhookAlert("daily_review", "盘后自动复盘战报", res.summary);
    } catch {
      sopErrorCooldownUntilRef.current = Date.now() + 20 * 60 * 1000;
    } finally {
      sopBusyRef.current = null;
      setSopBusy(null);
    }
  };

  const handleRunPreMarketSopRef = useRef(handleRunPreMarketSop);
  handleRunPreMarketSopRef.current = handleRunPreMarketSop;
  const handleRunPostMarketSopRef = useRef(handleRunPostMarketSop);
  handleRunPostMarketSopRef.current = handleRunPostMarketSop;

  const fullCycleBusyRef = useRef(false);
  const handleRunFullAutonomousCycle = async (
    trigger: "boot" | "manual" | "scheduled" = "manual"
  ) => {
    if (fullCycleBusyRef.current) return;
    fullCycleBusyRef.current = true;
    setFullCycleBusy(true);
    try {
      const hotTickerSet = new Set<string>();
      for (const b of briefingsRef.current.slice(0, 12)) {
        for (const tk of b.tickers ?? []) {
          const clean = tk.trim().toUpperCase();
          if (clean) hotTickerSet.add(clean);
        }
      }
      const report = await runUnifiedFullAutonomousCycle({
        trigger,
        qtsOnline: bridgeStatus.qts_apid_online && bridgeStatus.qts_auto_auth_ready,
        hotTickers: Array.from(hotTickerSet).slice(0, 12),
        agents,
        assets,
        onRunIntelScan: async () => {
          await handleRunIntelScanRef.current(true);
        },
        onSyncBridge: async () => {
          await handleSyncAllToBridgeRef.current(true);
        },
      });
      setLastFullCycle(report);
      if (report.qtsLoopState) {
        setQtsLoopState(report.qtsLoopState);
      }
      recordEditLog("全自动闭环", report.summary);
      if (trigger === "manual") {
        showToast(report.summary);
      }
    } finally {
      fullCycleBusyRef.current = false;
      setFullCycleBusy(false);
    }
  };
  // 统一 FCOS × QTS 后台全自动态势同步 + 待拍板收件箱 Hook
  const {
    qtsLoopState,
    setQtsLoopState,
    pendingInbox,
    resolvingId: inboxResolvingId,
    handleResolveInboxItem,
  } = useQtsAutopilotSync({
    autopilotAiEnabled,
    qtsOnline: bridgeStatus.qts_apid_online && bridgeStatus.qts_auto_auth_ready,
    onToast: showToast,
  });

  const handleRunFullAutonomousCycleRef = useRef(handleRunFullAutonomousCycle);
  handleRunFullAutonomousCycleRef.current = handleRunFullAutonomousCycle;

  // 开机即自动跑完一轮完整 FCOS→QTS 闭环（不再死等 08:30 ET 窗口；若 2 小时内已跑过则静默跳过，随后每 4 小时自动巡航）
  const bootFullCycleDoneRef = useRef(false);
  useEffect(() => {
    if (
      !autopilotAiEnabled ||
      !bridgeStatus.qts_apid_online ||
      !bridgeStatus.qts_auto_auth_ready
    ) {
      return;
    }
    const maybeRun = (kind: "boot" | "scheduled") => {
      const prev = loadLastFullAutonomousCycle();
      const lastMs = prev?.ranAtUtc ? Date.parse(prev.ranAtUtc) : 0;
      const minGapMs = kind === "boot" ? 2 * 60 * 60 * 1000 : 4 * 60 * 60 * 1000;
      if (Number.isFinite(lastMs) && lastMs > 0 && Date.now() - lastMs < minGapMs) {
        return;
      }
      void handleRunFullAutonomousCycleRef.current(kind);
    };
    let bootTimer: ReturnType<typeof setTimeout> | null = null;
    if (!bootFullCycleDoneRef.current) {
      bootFullCycleDoneRef.current = true;
      bootTimer = setTimeout(() => maybeRun("boot"), 18_000);
    }
    // 依赖 4 小时时间戳节流（不再因窗口最小化到托盘而停摆后台全自动闭环）
    const periodicTimer = setInterval(() => {
      maybeRun("scheduled");
    }, 30 * 60 * 1000);
    return () => {
      if (bootTimer) clearTimeout(bootTimer);
      clearInterval(periodicTimer);
    };
  }, [autopilotAiEnabled, bridgeStatus.qts_apid_online, bridgeStatus.qts_auto_auth_ready]);

  // 零摩擦行情数据湖预热：当本地 QTS 在线且数据湖为空时，严格按 FCOS 资产宇宙与用户配置的数据源通道（如仅 IBKR）后台静默同步
  const prewarmCheckedRef = useRef(false);
  const prewarmInFlightRef = useRef(false);
  useEffect(() => {
    if (
      !bridgeStatus.qts_apid_online ||
      !bridgeStatus.qts_auto_auth_ready ||
      prewarmCheckedRef.current ||
      prewarmInFlightRef.current
    )
      return;
    prewarmInFlightRef.current = true;
    void (async () => {
      try {
        const cat = await getMarketCatalog();
        if (!cat.ok) return;
        prewarmCheckedRef.current = true;
        const universeSyms = Array.from(
          new Set(assetsRef.current.map((a) => a.ticker.trim().toUpperCase()).filter(Boolean))
        );
        if (cat.data.symbols.length === 0 && universeSyms.length > 0) {
          const syncCfg = await getMarketSyncConfig().catch(() => null);
          const rawProv = syncCfg && syncCfg.ok ? syncCfg.data.provider : "ibkr";
          const provider: "ibkr" | "auto" | "yahoo" | "polygon" =
            rawProv === "auto" || rawProv === "yahoo" || rawProv === "polygon" ? rawProv : "ibkr";
          const job = await startMarketIngest({
            symbols: universeSyms.slice(0, 60),
            interval: "1d",
            years: 5,
            provider,
            trigger: "manual",
          });
          if (job.ok) {
            recordEditLog("数据湖自动预热", `检测到空数据湖，已按资产宇宙 (${universeSyms.length} 只) 与 ${provider} 通道入湖 5 年日线 (${job.data.job_id})`);
            showToast(
              pickLang(
                language,
                `检测到本地数据湖为空，已按资产宇宙 (${universeSyms.length} 只) 后台入湖 5 年日线`,
                `Empty DataLake detected: syncing ${universeSyms.length} Asset Universe symbols (5Y daily)`
              )
            );
          }
        }
      } finally {
        prewarmInFlightRef.current = false;
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bridgeStatus.qts_apid_online, bridgeStatus.qts_auto_auth_ready]);

  handleSyncAllToBridgeRef.current = handleSyncAllToBridge;

  // 混合智能值守管家：按美股真实交易日历分场景全自动运行
  // - 常规交易日：08:30-09:45 ET 盘前预判 + >=16:20 ET 盘后复盘
  // - 提前收盘半日（黑五/平安夜/独立日前夕）：08:30-09:45 ET 盘前预判 + >=13:15 ET 盘后复盘
  // - 周六休市：>=10:00 ET 自动运行周度深度复盘、经验蒸馏与 QTS v3.0 V1-V4 体检（零信号推送）
  // - 周日休市：>=14:00 ET 自动生成下周宏观黑窗与交易预演（零信号推送）
  // - 美股法定节假日：自动静默跳过盘前/盘后，>=14:00 ET 生成一份节假日复市预演（零信号推送）
  const autopilotRunningRef = useRef(false);
  const lastSopJsonRef = useRef("");
  const premarketSelfHealDayRef = useRef("");
  const catchupReviewDoneRef = useRef<Set<string>>(new Set());
  const prevHaltedRef = useRef(false);
  const prev0dteLockoutRef = useRef(false);

  // 全自动启动清理：自动将同日重复碎片（catalyst-* / wf-note-*）无损归并为当日唯一主档的「盘中动态修正」
  useEffect(() => {
    if (!snapshotReady) return;
    loadAndAutoConsolidateJournal();
  }, [snapshotReady]);

  // 异常边沿实时告警（Webhook 加密通道：仅在从未触发 -> 触发跃迁时推送，防刷屏）
  useEffect(() => {
    const haltedNow = Boolean(qtsTelemetry.halted);
    if (haltedNow && !prevHaltedRef.current) {
      void sendFcosWebhookAlert(
        "halt",
        "紧急风控告警：QTS 全局急停（SAFE HALT）已触发",
        `状态：${qtsTelemetry.mode} · 原因：${qtsTelemetry.haltReason || "账本或风控门禁触发急停"}。所有自动发单已拦截，请登录桌面端复核。`
      );
    }
    prevHaltedRef.current = haltedNow;
  }, [qtsTelemetry.halted, qtsTelemetry.mode, qtsTelemetry.haltReason]);

  useEffect(() => {
    const lockedNow = Boolean(qtsLoopState?.book_b_0dte_lockout);
    if (lockedNow && !prev0dteLockoutRef.current) {
      void sendFcosWebhookAlert(
        "lockout_0dte",
        "0DTE 期权买方当日防上头熔断锁已激活",
        `${qtsLoopState?.book_b_0dte_lockout_reason || "触发连亏或日亏熔断上限"} · 当日 0DTE 盈亏：$${(qtsLoopState?.book_b_0dte_daily_pnl_usd ?? 0).toFixed(0)} · 连亏：${qtsLoopState?.book_b_0dte_consecutive_losses ?? 0} 笔（次日美东自动复位）。`
      );
    }
    prev0dteLockoutRef.current = lockedNow;
  }, [
    qtsLoopState?.book_b_0dte_lockout,
    qtsLoopState?.book_b_0dte_lockout_reason,
    qtsLoopState?.book_b_0dte_daily_pnl_usd,
    qtsLoopState?.book_b_0dte_consecutive_losses,
  ]);

  useEffect(() => {
    if (!autopilotAiEnabled) return;
    const tick = () => {
      if (autopilotRunningRef.current || sopBusyRef.current !== null) return;
      if (Date.now() < sopErrorCooldownUntilRef.current) return;
      const session = getMarketSessionInfo();
      const cur = loadDailySopState();
      const serialized = JSON.stringify(cur);
      if (serialized !== lastSopJsonRef.current) {
        lastSopJsonRef.current = serialized;
        setSopState(cur);
      }
      const mins = session.hour * 60 + session.minute;
      if (session.kind === "trading_day" || session.kind === "early_close") {
        // 08:45–09:05 ET 开盘前自愈体检：核验 QTS 在线、FCOS 资产宇宙数据齐备度与桥接状态（不再强拉旧 20 只保底 ETF）
        if (mins >= 8 * 60 + 45 && mins <= 9 * 60 + 5 && premarketSelfHealDayRef.current !== session.dateEt) {
          premarketSelfHealDayRef.current = session.dateEt;
          void (async () => {
            try {
              const st = await ensureQtsStarted();
              await handleSyncAllToBridgeRef.current(true);
              const v3 = st.apid_online ? await fetchQtsV3Snapshot() : null;
              let prewarmNote = "";
              const missingSyms = v3?.data_coverage?.missing_symbols ?? [];
              if (st.apid_online && missingSyms.length > 0) {
                const syncCfg = await getMarketSyncConfig().catch(() => null);
                const rawProv = syncCfg && syncCfg.ok ? syncCfg.data.provider : "ibkr";
                const provider: "ibkr" | "auto" | "yahoo" | "polygon" =
                  rawProv === "auto" || rawProv === "yahoo" || rawProv === "polygon" ? rawProv : "ibkr";
                const job = await startMarketIngest({
                  symbols: missingSyms.slice(0, 60),
                  interval: "1d",
                  years: 5,
                  provider,
                  trigger: "manual",
                });
                prewarmNote = job.ok ? ` · 已按 ${provider} 通道补齐 ${missingSyms.length} 只缺失宇宙标的` : "";
              }
              const summary = !st.apid_online
                ? `盘前自愈警告（${session.dateEt} 08:45 ET）：QTS 量化引擎未就绪（${st.message}），请检查桌面端状态。`
                : v3?.kill_switch_active
                ? `盘前自愈警告（${session.dateEt} 08:45 ET）：全局 Kill Switch 急停处于激活状态，当日将阻断自动开仓。`
                : `盘前自愈通过（${session.dateEt} 08:45 ET）：QTS 在线 · v3 L2=${v3?.regime.level ?? "待同步"} · 资产宇宙覆盖 ${v3?.data_coverage.ready_count ?? 0}/${v3?.data_coverage.required_total ?? assetsRef.current.length}${prewarmNote}`;
              recordEditLog("盘前自愈体检", summary);
              void sendFcosWebhookAlert("premarket_selfheal", "08:45 ET 盘前自愈体检", summary);
            } catch {
              // ignore transient self-heal errors
            }
          })();
        }
        if (mins >= 8 * 60 + 30 && mins <= 9 * 60 + 45 && !cur.preMarketForecastAt) {
          autopilotRunningRef.current = true;
          void handleRunPreMarketSopRef.current().finally(() => {
            autopilotRunningRef.current = false;
          });
        } else if (mins >= session.postMarketStartMins && !cur.postMarketReviewAt) {
          autopilotRunningRef.current = true;
          void handleRunPostMarketSopRef.current().finally(() => {
            autopilotRunningRef.current = false;
          });
        } else {
          // 次日自动补复盘：仅回溯最近 7 自然日（约 5 个交易日）内的合法交易日遗漏记录，跳过周末/节假日且不带入过时闭包
          const consolidated = loadAndAutoConsolidateJournal();
          const todayMs = Date.parse(`${session.dateEt}T12:00:00Z`);
          const missed = consolidated.find((n) => {
            if (n.noteKind && n.noteKind !== "daily") return false;
            if (!n.date || n.date >= session.dateEt) return false;
            if (n.hitStatus || n.reviewSummary) return false;
            if (catchupReviewDoneRef.current.has(n.date)) return false;
            const noteMs = Date.parse(`${n.date}T12:00:00Z`);
            if (!Number.isFinite(noteMs) || !Number.isFinite(todayMs)) return false;
            const daysAgo = (todayMs - noteMs) / 86_400_000;
            if (daysAgo <= 0 || daysAgo > 7) return false;
            if (getMarketSessionInfoForDate(n.date).isMarketClosed) return false;
            return true;
          });
          if (missed) {
            catchupReviewDoneRef.current.add(missed.date);
            autopilotRunningRef.current = true;
            void runPostMarketSopPipeline({
              benchmarkQuotes: benchmarkQuotesLatestRef.current,
              bridgeOnline: bridgeOnlineLatestRef.current,
              useLlm: true,
              targetDateEt: missed.date,
            })
              .then((res) => {
                recordEditLog("盘后自动补复盘", res.summary);
              })
              .catch(() => {
                sopErrorCooldownUntilRef.current = Date.now() + 20 * 60 * 1000;
              })
              .finally(() => {
                autopilotRunningRef.current = false;
              });
          }
        }
      } else if (session.kind === "saturday_review" && mins >= 10 * 60 && !cur.weekendReviewAt) {
        autopilotRunningRef.current = true;
        void runClosedMarketSopPipeline({
          mode: "saturday_review",
          briefings: briefingsRef.current,
          assets: assetsRef.current,
          useLlm: true,
        })
          .then((res) => {
            setSopState(res.sopState);
            recordEditLog("周六周度复盘与体检", res.summary);
            void sendFcosWebhookAlert("weekly_review", "周六周度复盘与策略体检", res.summary);
          })
          .finally(() => {
            autopilotRunningRef.current = false;
          });
      } else if (session.kind === "sunday_prep" && mins >= 14 * 60 && !cur.weekAheadPrepAt) {
        autopilotRunningRef.current = true;
        void runClosedMarketSopPipeline({
          mode: "sunday_prep",
          briefings: briefingsRef.current,
          assets: assetsRef.current,
          useLlm: true,
        })
          .then((res) => {
            setSopState(res.sopState);
            recordEditLog("周日下周交易预演", res.summary);
          })
          .finally(() => {
            autopilotRunningRef.current = false;
          });
      } else if (session.kind === "holiday" && mins >= 14 * 60 && !cur.holidayBriefAt) {
        autopilotRunningRef.current = true;
        void runClosedMarketSopPipeline({
          mode: "holiday",
          briefings: briefingsRef.current,
          assets: assetsRef.current,
          useLlm: true,
        })
          .then((res) => {
            setSopState(res.sopState);
            recordEditLog("节假日复市预演", res.summary);
          })
          .finally(() => {
            autopilotRunningRef.current = false;
          });
      }
    };
    tick();
    const timer = window.setInterval(tick, 60_000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autopilotAiEnabled]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "s") {
        e.preventDefault();
        setAiCopilotOpen(true);
        setInspectSeq((n) => n + 1);
      } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setCmdOpen((o) => !o);
      } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === "j") {
        e.preventDefault();
        setAiCopilotOpen((o) => !o);
      } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key === "1") {
        e.preventDefault();
        setActiveSystem("fcos");
      } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key === "2") {
        e.preventDefault();
        setActiveSystem("qts");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    localStorage.setItem("fcos_lang", language);
  }, [language]);

  useEffect(() => {
    localStorage.setItem("fcos_font_size", fontSize);
    const px = fontSize === "small" ? "14px" : fontSize === "large" ? "18px" : "16px";
    document.documentElement.style.fontSize = px;
  }, [fontSize]);

  useEffect(() => {
    if (!snapshotReady) return;
    try {
      localStorage.setItem("fcos_custom_agents", JSON.stringify(agents));
    } catch {
      // ignore storage quota errors
    }
  }, [agents, snapshotReady]);

  useEffect(() => {
    localStorage.setItem("fcos_theme", themeMode);
    const applyTheme = () => {
      const prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
      const light = themeMode === "light" || (themeMode === "system" && !prefersDark);
      setIsLight(light);
      document.documentElement.classList.toggle("theme-light", light);
      document.documentElement.classList.toggle("dark", !light);
    };
    applyTheme();
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    mq.addEventListener("change", applyTheme);
    return () => mq.removeEventListener("change", applyTheme);
  }, [themeMode]);

  const normalizedDrawerTicker = drawerTicker ? drawerTicker.trim().toUpperCase() : null;
  const drawerInUniverse = normalizedDrawerTicker
    ? assets.some((a) => a.ticker.toUpperCase() === normalizedDrawerTicker)
    : false;
  const drawerAsset =
    (normalizedDrawerTicker
      ? assets.find((a) => a.ticker.toUpperCase() === normalizedDrawerTicker) ??
        INITIAL_UNIVERSE.find((a) => a.ticker.toUpperCase() === normalizedDrawerTicker) ?? {
          ticker: normalizedDrawerTicker,
          issuer: pickLang(language, `${normalizedDrawerTicker}（未收录标的）`, `${normalizedDrawerTicker} (Unlisted)`),
          group: pickLang(language, "外部预览", "External Preview"),
          tier: "T3" as const,
          status: "watch" as const,
          exchange: "—",
          asset_type: "unknown",
          currency: "USD",
          filing_regime: "—",
        }
      : null);

  const handleOpenContextMenu = (e: React.MouseEvent, items: ContextMenuItem[]) => {
    setContextMenu({ x: e.clientX, y: e.clientY, items });
  };

  const handleChangeTier = (ticker: string, tier: UniverseAsset["tier"]) => {
    setAssets((prev) => {
      if (prev.some((a) => a.ticker === ticker)) {
        return prev.map((a) => (a.ticker === ticker ? { ...a, tier } : a));
      }
      const ref = INITIAL_UNIVERSE.find((u) => u.ticker === ticker);
      const created: UniverseAsset = ref
        ? { ...ref, tier }
        : {
            ticker,
            issuer: `${ticker} Corp.`,
            group: pickLang(language, "研究资产", "Research Asset"),
            tier,
            status: "active",
            exchange: "NASDAQ",
            asset_type: "equity",
            currency: "USD",
            filing_regime: "US_SEC",
          };
      return [created, ...prev];
    });
    showToast(pickLang(language, `已将 ${ticker} 研究层级调整为 ${tier}`, `Updated ${ticker} research tier to ${tier}`));
  };

  const handleChangeStatus = (ticker: string, status: UniverseAsset["status"]) => {
    setAssets((prev) => {
      if (prev.some((a) => a.ticker === ticker)) {
        return prev.map((a) => (a.ticker === ticker ? { ...a, status } : a));
      }
      const ref = INITIAL_UNIVERSE.find((u) => u.ticker === ticker);
      const created: UniverseAsset = ref
        ? { ...ref, status }
        : {
            ticker,
            issuer: `${ticker} Corp.`,
            group: pickLang(language, "研究资产", "Research Asset"),
            tier: "T2",
            status,
            exchange: "NASDAQ",
            asset_type: "equity",
            currency: "USD",
            filing_regime: "US_SEC",
          };
      return [created, ...prev];
    });
    showToast(pickLang(language, `已更新 ${ticker} 状态为 ${status.toUpperCase()}`, `Updated ${ticker} status to ${status.toUpperCase()}`));
  };

  const syncEtfHoldingsForUniverse = async (
    etfTickers: string[],
    universeSnapshot: UniverseAsset[],
    forceRefresh = false,
    silent = false
  ) => {
    const targets = Array.from(new Set(etfTickers.map((t) => t.trim().toUpperCase()).filter(Boolean)));
    if (targets.length === 0) return;
    if (etfSyncBusyRef.current) {
      if (!silent) showToast("ETF 持仓同步已在后台执行中，请稍候...");
      return;
    }
    etfSyncBusyRef.current = true;
    try {
      let totalAdded = 0;
      let totalRemoved = 0;
      // 使用同步快照计算增删计数（彻底消除 React 18 批处理下 updater 延迟导致计数为 0 的误报）
      let workingRelations = relationsLatestRef.current;

      for (const etf of targets) {
        const etfAsset = universeSnapshot.find((a) => a.ticker.trim().toUpperCase() === etf);
        const res = await fetchEtfHoldings(etf, forceRefresh);
        if (res?.ok && res.holdings.length > 0) {
          const rec = reconcileEtfHoldingRelations(
            etf,
            res.holdings,
            universeSnapshot,
            workingRelations,
            res.as_of,
            res.source
          );
          if (rec.toAdd.length > 0 || rec.toRemoveIds.length > 0) {
            totalAdded += rec.toAdd.length;
            totalRemoved += rec.toRemoveIds.length;
            const rmSet = new Set(rec.toRemoveIds);
            const kept = workingRelations.filter((r) => !rmSet.has(r.id));
            let nextId = kept.reduce((mx, r) => Math.max(mx, r.id), 0) + 1;
            const additions = rec.toAdd.map((r) => ({ id: nextId++, ...r }));
            workingRelations = [...additions, ...kept];
          }
        } else if (etfAsset) {
          // 第三层弱关联兜底：接口暂不可用时按动态行业分组生成 C 级候选
          const fallback = deriveSectorEtfFallbackRelations(etfAsset, universeSnapshot, workingRelations);
          if (fallback.length > 0) {
            totalAdded += fallback.length;
            let nextId = workingRelations.reduce((mx, r) => Math.max(mx, r.id), 0) + 1;
            const additions = fallback.map((r) => ({ id: nextId++, ...r }));
            workingRelations = [...additions, ...workingRelations];
          }
        }
      }

      if (totalAdded > 0 || totalRemoved > 0) {
        relationsLatestRef.current = workingRelations;
        setRelations(workingRelations);
      }

      if (!silent) {
        if (totalAdded > 0 || totalRemoved > 0) {
          showToast(
            `ETF 动态持仓同步完成：新增 ${totalAdded} 条成分股关联${totalRemoved > 0 ? `，剔除 ${totalRemoved} 条已调出旧关联` : ""}`
          );
        } else {
          showToast(`已核验 ${targets.join(", ")} 最新持仓，当前资产宇宙成分股关联均已是最新状态`);
        }
      }
    } finally {
      etfSyncBusyRef.current = false;
    }
  };

  // 后台错峰预热核心标的详情（按集合排序生成稳定键，拖拽调序绝不重跑；仅后台预热前 24 只 T1/优先正股，其余点开即查并持久化缓存）
  const dossierWarmKey = [...assets]
    .filter((a) => !isEtfAsset(a))
    .map((a) => `${a.tier}:${a.ticker.trim().toUpperCase()}`)
    .sort()
    .join(",");
  useEffect(() => {
    const tierOrder: Record<string, number> = { T1: 0, T2: 1, T3: 2 };
    const tickers = [...assetsRef.current]
      .filter((a) => !isEtfAsset(a))
      .sort((a, b) => (tierOrder[a.tier] ?? 9) - (tierOrder[b.tier] ?? 9))
      .map((a) => a.ticker.trim().toUpperCase())
      .filter(Boolean)
      .slice(0, 24);
    if (tickers.length === 0) return;
    let cancelled = false;
    const warmOnce = async () => {
      for (const tk of tickers) {
        if (cancelled) return;
        await fetchCompanyDossier(tk, false).catch(() => null);
        if (cancelled) return;
        await new Promise((r) => window.setTimeout(r, 1200));
      }
    };
    const startTimer = window.setTimeout(() => {
      void warmOnce();
    }, 6000);
    const repeatTimer = window.setInterval(() => {
      if (!document.hidden) void warmOnce();
    }, 2 * 60 * 60 * 1000);
    return () => {
      cancelled = true;
      window.clearTimeout(startTimer);
      window.clearInterval(repeatTimer);
    };
  }, [dossierWarmKey]);

  const handleAddAssetsBatch = (incoming: UniverseAsset[], silentToast = false) => {
    const base = assetsLiveRef.current;
    const existingSet = new Set(base.map((a) => a.ticker.trim().toUpperCase()));
    const freshList: UniverseAsset[] = [];
    for (const raw of incoming) {
      const cleanTicker = raw.ticker.trim().toUpperCase();
      if (!cleanTicker || existingSet.has(cleanTicker)) continue;
      existingSet.add(cleanTicker);
      freshList.push({ ...raw, ticker: cleanTicker });
    }
    if (freshList.length === 0) {
      if (!silentToast && incoming.length === 1) {
        const dup = incoming[0].ticker.trim().toUpperCase();
        showToast(`代码 ${dup} 已存在`);
      }
      return;
    }

    const nextAssets = [...freshList, ...base];
    assetsLiveRef.current = nextAssets;
    setAssets((prev) => {
      const prevSet = new Set(prev.map((a) => a.ticker.trim().toUpperCase()));
      const toPrepend = freshList.filter((a) => !prevSet.has(a.ticker));
      return toPrepend.length > 0 ? [...toPrepend, ...prev] : prev;
    });

    // 自动同步至供应链图谱：逐个针对增长后的宇宙建立初始 AI 关联边（含同批标的内联动）
    const accumulatedAssets = [...base];
    const allAutoLinks: ReturnType<typeof deriveAutoRelationsForNewAsset> = [];
    let workingRelations = [...relations];
    for (const item of freshList) {
      const links = deriveAutoRelationsForNewAsset(item, accumulatedAssets, workingRelations);
      if (links.length > 0) {
        allAutoLinks.push(...links);
        let tempId = workingRelations.reduce((mx, r) => Math.max(mx, r.id), 0) + 1;
        workingRelations = [...links.map((al) => ({ id: tempId++, ...al })), ...workingRelations];
      }
      accumulatedAssets.unshift(item);
    }
    if (allAutoLinks.length > 0) {
      setRelations((prev) => {
        let nextId = prev.reduce((mx, r) => Math.max(mx, r.id), 0) + 1;
        const freshRels = allAutoLinks.map((al) => ({ id: nextId++, ...al }));
        return [...freshRels, ...prev];
      });
    }

    // 动态 ETF 成分股联动（一次批处理，零硬编码）
    const hasNewEquity = freshList.some((a) => !isEtfAsset(a));
    const newEtfs = freshList.filter(isEtfAsset).map((a) => a.ticker);
    const etfsToCheck = Array.from(
      new Set([
        ...newEtfs,
        ...(hasNewEquity ? nextAssets.filter(isEtfAsset).map((a) => a.ticker.trim().toUpperCase()) : []),
      ])
    );
    if (etfsToCheck.length > 0) {
      void syncEtfHoldingsForUniverse(etfsToCheck, nextAssets, false, true);
    }

    const addedSet = new Set(freshList.map((a) => a.ticker));
    const addedTickers = freshList.map((a) => a.ticker);
    setOutsideOpportunities((prev) => prev.filter((o) => !addedSet.has(o.ticker.toUpperCase())));

    // 异步静默一次性同步至 QTS Watchlist 并触发批量 5 年日线入湖
    void (async () => {
      try {
        await publishWatchlistToBridge(nextAssets);
        await syncBridgeWatchlistToQts();
        if (bridgeStatus.qts_apid_online) {
          await startMarketIngest({
            symbols: addedTickers,
            interval: "1d",
            years: 5,
            provider: "ibkr",
            trigger: "manual",
          });
        }
      } catch {
        // offline QTS will catch up on next boot
      }
    })();

    if (freshList.length === 1) {
      const only = freshList[0];
      recordEditLog(
        "资产宇宙",
        `新增资产 $${only.ticker} (${only.issuer})${allAutoLinks.length > 0 ? ` · 自动建立 ${allAutoLinks.length} 条供应链关联` : ""}`
      );
      if (!silentToast) {
        showToast(
          `已入库 $${only.ticker}${allAutoLinks.length > 0 ? `，自动同步供应链图谱(${allAutoLinks.length}条关联)与 QTS 数据湖` : "，已同步至图谱与 QTS 数据湖"}`
        );
      }
    } else if (!silentToast) {
      recordEditLog(
        "资产宇宙",
        `批量新增 ${freshList.length} 只资产：${addedTickers.join(", ")}${allAutoLinks.length > 0 ? ` · 自动建立 ${allAutoLinks.length} 条供应链关联` : ""}`
      );
      showToast(`已批量入库 ${freshList.length} 只标的并同步图谱与 QTS 数据湖`);
    }
  };

  const handleAddAsset = (asset: UniverseAsset) => {
    handleAddAssetsBatch([asset], false);
  };

  const handleAcceptOutsideOpportunity = async (
    opp: OutsideUniverseOpportunity,
    tier: "T1" | "T2" | "T3"
  ) => {
    const tk = opp.ticker.trim().toUpperCase();
    const prof = await lookupTickerProfile(tk);
    handleAddAsset({
      ticker: tk,
      issuer: prof?.found && prof.issuer ? prof.issuer : `${tk} Corp.`,
      group: prof?.found && prof.group ? prof.group : "池外高确定性机会纳库",
      tier,
      status: "active",
      exchange: prof?.found && prof.exchange ? prof.exchange : "NASDAQ",
      asset_type: prof?.found ? prof.asset_type : "EQUITY",
      currency: "USD",
      filing_regime: prof?.asset_type === "ETF" ? "ETF" : "10-K/8-K",
    });
    setOutsideOpportunities((prev) => prev.filter((x) => x.id !== opp.id));
  };

  const handleDeleteAsset = (ticker: string) => {
    const sym = ticker.trim().toUpperCase();
    setAssets((prev) => prev.filter((a) => a.ticker.toUpperCase() !== sym));
    setTagMappings((prev) => {
      let changed = false;
      const next: Record<string, TaggedEntityItem[]> = {};
      for (const [slug, list] of Object.entries(prev)) {
        const filtered = list.filter((x) => x.ticker.toUpperCase() !== sym);
        if (filtered.length !== list.length) changed = true;
        next[slug] = filtered;
      }
      return changed ? next : prev;
    });
    if (drawerTicker && drawerTicker.toUpperCase() === sym) {
      setDrawerTicker(null);
    }
    recordEditLog("资产宇宙", `删除资产 $${sym}`);
    showToast(`已从资产宇宙删除 $${sym}`);
  };

  const handleReorderAssets = (nextAssets: UniverseAsset[]) => {
    setAssets(nextAssets);
  };

  const handleClearAssets = () => {
    setAssets([]);
    setTagMappings({});
    setDrawerTicker(null);
    recordEditLog("资产宇宙", "清空全部研究资产并同步清理标签映射");
    showToast("已清空资产宇宙");
  };

  const handleAddTag = (tag: IndustryTagItem, initialTickers?: string[]) => {
    setTags((prev) => [tag, ...prev]);
    setSelectedTagSlug(tag.slug);
    if (initialTickers && initialTickers.length > 0) {
      const mapped: TaggedEntityItem[] = initialTickers.map((tk) => {
        const ref = assets.find((a) => a.ticker === tk) ?? INITIAL_UNIVERSE.find((a) => a.ticker === tk);
        return {
          ticker: tk,
          issuer: ref?.issuer ?? `${tk} Corp.`,
          tier: ref?.tier ?? "T1",
          is_primary: true,
          exposure_level: "core",
          segment_note: "智能体或手动关联核心行业标的",
          evidence_tier: "A",
        };
      });
      setTagMappings((prev) => ({ ...prev, [tag.slug]: mapped }));
    }
    showToast(`已新增行业/主题标签「${tag.name}」`);
  };

  const handleDeleteTag = (slug: string) => {
    const target = tags.find((t) => t.slug === slug);
    setTags((prev) => prev.filter((t) => t.slug !== slug));
    setTagMappings((prev) => {
      const copy = { ...prev };
      delete copy[slug];
      return copy;
    });
    if (target) recordEditLog("多维行业", `删除标签「${target.name}」`);
    showToast(`已删除标签「${target?.name ?? slug}」`);
  };

  const handleOpenAddTagModal = (presetTicker?: string) => {
    setTagModalTicker(presetTicker ?? assets[0]?.ticker ?? "NVDA");
    const validSlug =
      tags.find((t) => t.slug === selectedTagSlug)?.slug ?? tags[0]?.slug ?? "core-focus";
    setTagModalSlug(validSlug);
    setTagModalNote("");
  };

  const handleConfirmAddTag = (e: React.FormEvent) => {
    e.preventDefault();
    if (!tagModalTicker) return;
    const ticker = tagModalTicker.trim().toUpperCase();
    const targetSlug = tagModalSlug || "core-focus";
    if (!tags.some((t) => t.slug === targetSlug)) {
      setTags((prev) => [
        {
          slug: targetSlug,
          name: "核心关注主题",
          tag_type: "theme",
          parent_slug: null,
          description: "由关联标签弹窗自动初始化创建的焦点分类",
        },
        ...prev,
      ]);
      setSelectedTagSlug(targetSlug);
    }
    const asset = assets.find((a) => a.ticker === ticker) ?? INITIAL_UNIVERSE.find((u) => u.ticker === ticker);
    const newEntry: TaggedEntityItem = {
      ticker,
      issuer: asset?.issuer ?? ticker,
      tier: asset?.tier ?? "T2",
      is_primary: false,
      exposure_level: tagModalExposure,
      segment_note: tagModalNote.trim() || "人工补充跨行业业务分部关联",
      evidence_tier: "A",
    };
    setTagMappings((prev) => {
      const existing = (prev[targetSlug] ?? []).filter((x) => x.ticker !== ticker);
      return { ...prev, [targetSlug]: [newEntry, ...existing] };
    });
    showToast(`已将 $${ticker} 关联至标签「${tags.find((t) => t.slug === targetSlug)?.name ?? "核心关注主题"}」`);
    setTagModalTicker(null);
  };

  const handleRemoveTagMapping = (slug: string, ticker: string) => {
    setTagMappings((prev) => ({
      ...prev,
      [slug]: (prev[slug] ?? []).filter((x) => x.ticker !== ticker),
    }));
    showToast(`已从当前标签移除 $${ticker}`);
  };

  const handleReviewRelation = (id: number, decision: "active" | "rejected") => {
    setRelations((prev) =>
      prev.map((r) =>
        r.id === id
          ? { ...r, status: decision, evidence_tier: decision === "active" ? "B" : "X" }
          : r
      )
    );
    showToast(decision === "active" ? "关系已人工核准并晋升为 B 级" : "关系已证伪驳回并标记为 X 级");
  };

  const relIdSeqRef = useRef<number>(Date.now());
  const handleAddRelation = (rel: Omit<GraphRelationItem, "id">) => {
    const dup = relationsRef.current.some(
      (r) =>
        r.source_ticker.toUpperCase() === rel.source_ticker.toUpperCase() &&
        r.target_ticker.toUpperCase() === rel.target_ticker.toUpperCase() &&
        r.relation_type === rel.relation_type &&
        r.status !== "rejected"
    );
    if (dup) {
      showToast(
        pickLang(
          language,
          `关系 ${rel.source_ticker} → ${rel.target_ticker} 已存在，已跳过重复添加`,
          `Relation ${rel.source_ticker} → ${rel.target_ticker} already exists`
        )
      );
      return;
    }
    const nextId = Math.max(Date.now(), relIdSeqRef.current + 1);
    relIdSeqRef.current = nextId;
    const item: GraphRelationItem = { ...rel, id: nextId };
    relationsRef.current = [item, ...relationsRef.current];
    setRelations((prev) => [item, ...prev]);
    recordEditLog("供应链图谱", `添加关系 ${rel.source_ticker} → ${rel.target_ticker}`);
    showToast(
      pickLang(
        language,
        `已添加关系 ${rel.source_ticker} → ${rel.target_ticker}`,
        `Added link ${rel.source_ticker} → ${rel.target_ticker}`
      )
    );
  };

  const handleDeleteRelation = (id: number) => {
    setRelations((prev) => prev.filter((r) => r.id !== id));
    recordEditLog("供应链图谱", `删除关系 ID ${id}`);
    showToast("已删除该条供应链关系");
  };

  const handleUpdateRelation = (id: number, patch: Partial<GraphRelationItem>) => {
    setRelations((prev) => prev.map((r) => (r.id === id ? { ...r, ...patch } : r)));
    recordEditLog("供应链图谱", `调整关系 ID ${id}`);
    showToast("已更新供应链关系");
  };

  const handleSetPrimaryAgent = (id: string) => {
    const target = agents.find((a) => a.id === id);
    setAgents((prev) => prev.map((a) => ({ ...a, isPrimary: a.id === id })));
    if (target) recordEditLog("智能体配置", `切换主控智能体为「${target.name}」`);
  };

  const qtsTheme: "dark" | "light" = isLight ? "light" : "dark";
  const headerDark = !isLight;

  return (
    <div className="h-screen w-screen flex flex-col bg-[#0b0f17] text-[#ebf0f6] overflow-hidden">
      {/* V14 Unified Single-Row Top Bar: Brand + Dual Switcher + Integrated 4 Core Modules + Calm 5-Control Right Dock */}
      <header
        className={`fcos-keep-color h-12 px-3 border-b flex items-center justify-between gap-2 shrink-0 z-30 transition-colors ${
          headerDark
            ? "bg-[#121822] border-[#263142] text-[#ebf0f6]"
            : "bg-white border-[#dce3ec] text-[#141b24] shadow-[0_1px_2px_rgba(15,23,42,0.04)]"
        }`}
      >
        {/* Left: Compact FCOS Logo + Fused Dual-System Switcher */}
        <div className="flex items-center gap-2 shrink-0">
          <div className="flex items-center gap-2 shrink-0">
            <img
              src="/fcos-logo.png"
              alt="FCOS"
              className="w-7 h-7 rounded-lg object-contain shadow-[0_0_10px_rgba(96,165,250,0.25)] shrink-0"
            />
            <span
              className={`text-sm font-black tracking-[0.18em] hidden xl:inline ${
                headerDark
                  ? "bg-gradient-to-r from-[#00D9FF] via-[#60A5FA] to-[#9575FF] bg-clip-text text-transparent"
                  : "text-slate-900"
              }`}
            >
              FCOS
            </span>
          </div>

          <div
            className={`fcos-keep-color flex items-center gap-0.5 p-0.5 rounded-lg border font-mono text-[11px] shrink-0 ${
              headerDark ? "bg-slate-900/90 border-slate-700" : "bg-slate-100 border-slate-200"
            }`}
          >
            <button
              type="button"
              onClick={() => setActiveSystem("fcos")}
              className={`px-2 py-1 rounded-md transition cursor-pointer flex items-center gap-1 whitespace-nowrap ${
                activeSystem === "fcos"
                  ? headerDark
                    ? "bg-sky-500/25 border border-sky-400/60 text-sky-200 font-bold"
                    : "bg-sky-600 border border-sky-600 text-white font-bold shadow-sm"
                  : headerDark
                  ? "text-slate-400 hover:text-slate-100 border border-transparent"
                  : "text-slate-600 hover:text-slate-900 hover:bg-white/80 border border-transparent"
              }`}
              title={pickLang(language, "切换至 FCOS 金融投研情报中枢 (Ctrl+1)", "Switch to FCOS (Ctrl+1)")}
            >
              <span>🔭 FCOS</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveSystem("qts")}
              className={`px-2 py-1 rounded-md transition cursor-pointer flex items-center gap-1 whitespace-nowrap ${
                activeSystem === "qts"
                  ? headerDark
                    ? "bg-emerald-500/25 border border-emerald-400/60 text-emerald-200 font-bold"
                    : "bg-emerald-600 border border-emerald-600 text-white font-bold shadow-sm"
                  : headerDark
                  ? "text-slate-400 hover:text-slate-100 border border-transparent"
                  : "text-slate-600 hover:text-slate-900 hover:bg-white/80 border border-transparent"
              }`}
              title={pickLang(language, "切换至 QTS 量化自动交易执行端 (Ctrl+2)", "Switch to QTS (Ctrl+2)")}
            >
              <span>⚡ QTS</span>
            </button>
          </div>
        </div>

        {/* Center: Integrated 4 Core FCOS Workspaces (Eliminates 2nd horizontal nav bar) */}
        {activeSystem === "fcos" ? (
          <nav className="flex items-center gap-1 overflow-x-auto min-w-0 px-1 py-1" aria-label="Workspaces">
            {WORKSPACES.map((ws) => {
              const Icon = ws.icon;
              const isActive = activeWorkspace.id === ws.id;
              const wsLabel = pickLang(language, ws.labelZh, ws.labelEn, ws.labelJa, ws.labelTw);
              return (
                <button
                  key={ws.id}
                  type="button"
                  onClick={() => navigateTab(lastSubTabRef.current[ws.id] ?? ws.tabs[0].id)}
                  title={wsLabel}
                  className={`relative px-2.5 py-1 rounded-lg border transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer ${
                    isActive
                      ? headerDark
                        ? "bg-[#4da6ff]/15 border-[#4da6ff]/45 text-[#7cc0ff] font-bold"
                        : "bg-sky-50 border-sky-300/90 text-sky-700 font-bold"
                      : headerDark
                      ? "border-transparent text-[#9fb0c6] hover:text-[#ebf0f6] hover:bg-white/5"
                      : "border-transparent text-slate-600 hover:text-slate-900 hover:bg-slate-100/80"
                  }`}
                >
                  <Icon className="w-3.5 h-3.5 shrink-0" />
                  <span className="text-xs">{wsLabel}</span>
                </button>
              );
            })}
          </nav>
        ) : (
          <nav className="flex items-center gap-1 overflow-x-auto min-w-0 px-1" aria-label="QTS Navigation">
            {(uiMode === "simple" ? QTS_SIMPLE_NAV : QTS_EXPERT_NAV).map((grp) => {
              const Icon = grp.icon;
              const isActive = grp.pages.includes(qtsActivePage);
              const label = pickLang(language, grp.labelZh, grp.labelEn, grp.labelJa, grp.labelTw);
              return (
                <button
                  key={grp.id}
                  type="button"
                  onClick={() => {
                    const saved = lastQtsSubRef.current[grp.id];
                    const target = saved && grp.pages.includes(saved) ? saved : grp.defaultPage;
                    jumpToQts(target);
                  }}
                  title={label}
                  className={`relative px-2.5 py-1 rounded-lg border transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer ${
                    isActive
                      ? headerDark
                        ? "bg-emerald-500/18 border-emerald-400/50 text-emerald-200 font-bold"
                        : "bg-emerald-50 border-emerald-300/90 text-emerald-700 font-bold"
                      : headerDark
                      ? "border-transparent text-[#9fb0c6] hover:text-[#ebf0f6] hover:bg-white/5"
                      : "border-transparent text-slate-600 hover:text-slate-900 hover:bg-slate-100/80"
                  }`}
                >
                  <Icon className="w-3.5 h-3.5 shrink-0" />
                  <span className="text-xs">{label}</span>
                </button>
              );
            })}
          </nav>
        )}

        {/* Right: Calm Control Dock — Unified Status Pill / Pending Decisions Inbox / Autopilot Switch / Emergency HALT / AI Copilot / More Menu */}
        <div className="flex items-center gap-1.5 font-mono text-[11px] shrink-0 relative">
          <PendingDecisionsPopover
            language={language}
            headerDark={headerDark}
            inbox={pendingInbox}
            outsideOpportunities={outsideOpportunities}
            resolvingId={inboxResolvingId}
            onResolve={handleResolveInboxItem}
            onAcceptOutsideOpportunity={handleAcceptOutsideOpportunity}
            onDismissOutsideOpportunity={(id) =>
              setOutsideOpportunities((prev) => prev.filter((x) => x.id !== id))
            }
            onJumpQts={jumpToQts}
          />
          {/* 1. 统一主运行状态胶囊（合并原“仿真自治中 + 自动运行中”双按钮，正常态极简静默，点击展开全部后台诊断与开关） */}
          <div className="relative">
            <button
              type="button"
              onClick={() => {
                setMoreMenuOpen(false);
                setEditLogOpen(false);
                setTelemetryMenuOpen((v) => !v);
              }}
              className={`fcos-keep-color px-2.5 py-1 rounded-lg border flex items-center gap-1.5 cursor-pointer whitespace-nowrap transition ${
                qtsTelemetry.halted
                  ? "bg-rose-700 border-rose-400 text-white font-bold"
                  : qtsTelemetry.mode === "LIVE"
                  ? "bg-orange-600 border-orange-400 text-white font-bold"
                  : !autopilotAiEnabled
                  ? headerDark
                    ? "bg-amber-500/18 border-amber-400/55 text-amber-300 font-bold hover:bg-amber-500/25"
                    : "bg-amber-50 border-amber-300 text-amber-800 font-bold hover:bg-amber-100"
                  : bridgeStatus.qts_apid_online
                  ? headerDark
                    ? "bg-emerald-500/12 border-emerald-500/40 text-emerald-300 hover:bg-emerald-500/20 font-medium"
                    : "bg-emerald-50 border-emerald-300 text-emerald-700 hover:bg-emerald-100 font-medium"
                  : headerDark
                  ? "bg-slate-800/90 border-slate-600 text-slate-300 hover:border-slate-500"
                  : "bg-slate-100 border-slate-300 text-slate-700 hover:bg-slate-200"
              }`}
              title={pickLang(
                language,
                "系统运行状态与后台控制中心（点击切换暂停/恢复、查看 5 阶段闭环、联调体检、美东时间）",
                "System Status & Background Control (click to pause/resume autopilot, view pipeline & diagnostics)"
              )}
            >
              <span
                className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                  qtsTelemetry.halted
                    ? "bg-white"
                    : !autopilotAiEnabled
                    ? "bg-amber-500"
                    : bridgeStatus.qts_apid_online
                    ? "bg-emerald-500"
                    : "bg-sky-400"
                }`}
              />
              <span>
                {qtsTelemetry.halted
                  ? pickLang(language, "已急停", "HALT")
                  : qtsTelemetry.mode === "LIVE"
                  ? pickLang(
                      language,
                      `实盘${qtsTelemetry.accountMasked ? ` · ${qtsTelemetry.accountMasked}` : ""}`,
                      `LIVE${qtsTelemetry.accountMasked ? ` · ${qtsTelemetry.accountMasked}` : ""}`
                    )
                  : !autopilotAiEnabled
                  ? pickLang(language, "已暂停", "Paused")
                  : bridgeStatus.qts_apid_online
                  ? pickLang(
                      language,
                      `模拟盘${qtsTelemetry.accountMasked ? ` · ${qtsTelemetry.accountMasked}` : ""}`,
                      `PAPER${qtsTelemetry.accountMasked ? ` · ${qtsTelemetry.accountMasked}` : ""}`
                    )
                  : pickLang(language, "启动中", "Booting")}
              </span>
              {(qtsTelemetry.openAlerts ?? 0) > 0 && (
                <span
                  className={`px-1 rounded border text-[9px] font-bold ${
                    headerDark
                      ? "bg-amber-500/30 border-amber-400/60 text-amber-200"
                      : "bg-amber-100 border-amber-400 text-amber-900"
                  }`}
                >
                  ⚠{qtsTelemetry.openAlerts}
                </span>
              )}
            </button>

            {telemetryMenuOpen && (
              <>
                <div className="fixed inset-0 z-40" onClick={() => setTelemetryMenuOpen(false)} />
                <div
                  className={`${headerDark ? "fcos-keep-color" : ""} absolute right-0 mt-1.5 w-80 rounded-xl border p-3.5 shadow-2xl z-50 space-y-2.5 text-xs ${
                    headerDark
                      ? "bg-[#0C1628] border-[#00D9FF]/30 text-[#D7E2EC]"
                      : "bg-white border-slate-200 text-slate-800"
                  }`}
                >
                  <div className="flex items-center justify-between border-b border-slate-700/20 pb-2">
                    <span className="font-bold">{pickLang(language, "后台运行与系统诊断", "Background Status & Controls")}</span>
                    <NyClock label={ui.nyClock} headerDark={headerDark} />
                  </div>

                  {/* Primary Master Switch: Maintenance Pause / 1-Click Resume + Run Full Loop */}
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => toggleAutopilotAi()}
                      className={`flex-1 px-2.5 py-2 rounded-lg border font-bold cursor-pointer transition ${
                        autopilotAiEnabled
                          ? headerDark
                            ? "bg-amber-500/15 hover:bg-amber-500/25 border-amber-400/50 text-amber-200"
                            : "bg-amber-50 hover:bg-amber-100 border-amber-300 text-amber-800"
                          : headerDark
                          ? "bg-emerald-500/20 hover:bg-emerald-500/30 border-emerald-400/55 text-emerald-200"
                          : "bg-emerald-600 hover:bg-emerald-700 border-emerald-600 text-white"
                      }`}
                    >
                      {autopilotAiEnabled
                        ? pickLang(language, "⏸ 暂停自动运行（维护）", "⏸ Pause Autopilot")
                        : pickLang(language, "▶ 恢复全自动运行", "▶ Resume Autopilot")}
                    </button>
                    <button
                      type="button"
                      disabled={fullCycleBusy}
                      onClick={() => {
                        setTelemetryMenuOpen(false);
                        void handleRunFullAutonomousCycle("manual");
                      }}
                      className={`px-2.5 py-2 rounded-lg border font-bold cursor-pointer disabled:opacity-50 transition ${
                        headerDark
                          ? "bg-sky-500/15 hover:bg-sky-500/25 border-sky-400/45 text-sky-200"
                          : "bg-sky-50 hover:bg-sky-100 border-sky-300 text-sky-800"
                      }`}
                      title={pickLang(language, "立即手动跑一次 FCOS × QTS 全链路闭环", "Run full autonomous cycle now")}
                    >
                      {fullCycleBusy ? "..." : pickLang(language, "立即巡检", "Run Now")}
                    </button>
                  </div>

                  {/* Secondary Action: 10-Point Pre-Flight Doctor */}
                  <button
                    type="button"
                    onClick={() => {
                      setTelemetryMenuOpen(false);
                      setActiveSystem("fcos");
                      navigateTab("nexus");
                      setOpenDoctorSeq((s) => s + 1);
                    }}
                    className={`w-full px-3 py-1.5 rounded-lg border font-semibold flex items-center justify-between cursor-pointer transition ${
                      headerDark
                        ? "bg-cyan-500/10 hover:bg-cyan-500/20 border-cyan-400/35 text-cyan-200"
                        : "bg-slate-50 hover:bg-slate-100 border-slate-200 text-slate-700"
                    }`}
                  >
                    <span className="flex items-center gap-1.5">
                      <Stethoscope className="w-3.5 h-3.5" />
                      {pickLang(language, "打开 10 项联调体检与 6 阶段全链路", "Open 10-Point Doctor & Pipeline")}
                    </span>
                    <span className="text-[10px] opacity-75">→</span>
                  </button>

                  {/* QTS & MARS Row */}
                  <div className="flex items-center justify-between gap-2 pt-0.5">
                    <span className="opacity-80">
                      {qtsTelemetry.halted
                        ? pickLang(language, "交易引擎：已急停", "Engine: HALT")
                        : bridgeStatus.qts_apid_online
                        ? qtsTelemetry.mode === "LIVE"
                          ? pickLang(
                              language,
                              `交易模式：实盘${qtsTelemetry.accountMasked ? ` · ${qtsTelemetry.accountMasked}` : ""}`,
                              `Mode: LIVE${qtsTelemetry.accountMasked ? ` · ${qtsTelemetry.accountMasked}` : ""}`
                            )
                          : qtsTelemetry.tradingdOnline
                          ? pickLang(
                              language,
                              `交易模式：模拟盘${qtsTelemetry.accountMasked ? ` · ${qtsTelemetry.accountMasked}` : ""}`,
                              `Mode: PAPER${qtsTelemetry.accountMasked ? ` · ${qtsTelemetry.accountMasked}` : ""}`
                            )
                          : pickLang(
                              language,
                              `交易模式：模拟盘（未连 TWS）${qtsTelemetry.accountMasked ? ` · ${qtsTelemetry.accountMasked}` : ""}`,
                              `Mode: PAPER (TWS Offline)${qtsTelemetry.accountMasked ? ` · ${qtsTelemetry.accountMasked}` : ""}`
                            )
                        : pickLang(language, "交易引擎：启动中", "Engine: Booting")}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setTelemetryMenuOpen(false);
                        if (qtsTelemetry.halted) jumpToQts("emergency");
                        else if ((qtsTelemetry.openAlerts ?? 0) > 0) jumpToQts("alerts");
                        else jumpToQts("mars");
                      }}
                      className={`px-2 py-0.5 rounded border text-[11px] cursor-pointer ${
                        headerDark
                          ? "border-slate-600 hover:border-sky-400 text-slate-200"
                          : "border-slate-300 hover:border-sky-500 text-slate-700 bg-slate-50"
                      }`}
                    >
                      {qtsTelemetry.halted
                        ? pickLang(language, "处理急停", "Emergency")
                        : pickLang(language, "进入 QTS", "Open QTS")}
                    </button>
                  </div>

                  {/* Bridge Outbox Sync */}
                  <div className="flex items-center justify-between gap-2">
                    <span className="opacity-80">
                      Bridge 信号 ({bridgeStatus.outbox_today_count}/{bridgeStatus.outbox_total_count})
                    </span>
                    <button
                      type="button"
                      disabled={bridgeSyncing}
                      onClick={() => void handleSyncAllToBridge(false)}
                      className={`px-2 py-0.5 rounded border text-[11px] cursor-pointer disabled:opacity-50 ${
                        headerDark
                          ? "bg-sky-500/20 hover:bg-sky-500/30 border-sky-400/50 text-sky-300"
                          : "bg-sky-50 hover:bg-sky-100 border-sky-300 text-sky-700 font-semibold"
                      }`}
                    >
                      {bridgeSyncing ? pickLang(language, "同步中...", "Syncing...") : pickLang(language, "立即同步", "Sync Now")}
                    </button>
                  </div>

                  {/* Market Auto-Scan Interval Selector */}
                  <div className="flex items-center justify-between gap-2">
                    <span className="opacity-80">
                      {pickLang(language, "定时扫描频率", "Scan Interval")}
                    </span>
                    <div className="flex items-center gap-1.5">
                      <select
                        value={scanIntervalSec}
                        onChange={(e) => handleChangeScanInterval(Number(e.target.value))}
                        aria-label={pickLang(language, "扫描频率", "Scan Interval")}
                        className={`px-1.5 py-0.5 rounded border text-[11px] font-mono cursor-pointer ${
                          headerDark
                            ? "bg-slate-900 border-slate-600 text-slate-200"
                            : "bg-slate-50 border-slate-300 text-slate-800"
                        }`}
                      >
                        {INTEL_SCAN_PRESET_SECS.map((sec) => (
                          <option key={sec} value={sec}>
                            {Math.round(sec / 60)} {pickLang(language, "分钟", "min")}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        onClick={handleToggleScanAdaptive}
                        className={`px-1.5 py-0.5 rounded border text-[10px] cursor-pointer ${
                          scanAdaptive
                            ? headerDark
                              ? "bg-emerald-500/20 border-emerald-400/50 text-emerald-300"
                              : "bg-emerald-50 border-emerald-300 text-emerald-700 font-semibold"
                            : headerDark
                            ? "border-slate-600 text-slate-400"
                            : "border-slate-300 text-slate-500"
                        }`}
                        title={pickLang(language, "盘中按设定高频扫描，盘后/周末自动降频省流", "Fast during market hours, auto-throttle off-hours")}
                      >
                        {scanAdaptive ? pickLang(language, "盘中自适应", "Adaptive") : pickLang(language, "固定", "Fixed")}
                      </button>
                    </div>
                  </div>

                  {/* Quote Feed Tier */}
                  <div className="flex items-center justify-between gap-2">
                    <span className="opacity-80">
                      {quoteFeedMeta.realtimeActive
                        ? pickLang(language, `实时行情 (${Math.max(quoteFeedMeta.count, bridgeStatus.live_quote_count)})`, `Realtime (${Math.max(quoteFeedMeta.count, bridgeStatus.live_quote_count)})`)
                        : pickLang(language, `延迟 15m (${Math.max(quoteFeedMeta.count, bridgeStatus.live_quote_count)})`, `Delayed 15m (${Math.max(quoteFeedMeta.count, bridgeStatus.live_quote_count)})`)}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setTelemetryMenuOpen(false);
                        jumpToQts("intel");
                      }}
                      className={`px-2 py-0.5 rounded border text-[11px] cursor-pointer ${
                        headerDark
                          ? "border-slate-600 hover:border-sky-400 text-slate-200"
                          : "border-slate-300 hover:border-sky-500 text-slate-700 bg-slate-50"
                      }`}
                    >
                      {pickLang(language, "查看行情", "Quotes")}
                    </button>
                  </div>

                  {/* Research API */}
                  <div className="flex items-center justify-between gap-2 text-[11px] pt-1.5 border-t border-slate-700/20">
                    <span className="opacity-70">{pickLang(language, "本地研报服务", "Research API")}</span>
                    {health?.mode === "live" ? (
                      <span className={`flex items-center gap-1 ${headerDark ? "text-emerald-400" : "text-emerald-700 font-semibold"}`}>
                        <Wifi className="w-3 h-3" /> {ui.apiLive}
                      </span>
                    ) : (
                      <span className={`flex items-center gap-1 ${headerDark ? "text-sky-400" : "text-sky-700 font-semibold"}`}>
                        <WifiOff className="w-3 h-3" /> {ui.localMode}
                      </span>
                    )}
                  </div>
                </div>
              </>
            )}
          </div>

          {/* 2. 仅在维护暂停态显性提供“一键恢复”按钮（正常运行时静默隐身，保持顶栏清爽） */}
          {!autopilotAiEnabled && (
            <button
              type="button"
              onClick={() => toggleAutopilotAi(true)}
              className={`fcos-keep-color px-2.5 py-1 rounded-lg border font-bold cursor-pointer whitespace-nowrap transition ${
                headerDark
                  ? "bg-emerald-500/20 hover:bg-emerald-500/30 border-emerald-400/55 text-emerald-200"
                  : "bg-emerald-600 hover:bg-emerald-700 border-emerald-600 text-white"
              }`}
              title={pickLang(language, "一键恢复全自动巡检与模拟盘自动运行", "Resume full autonomous running")}
            >
              ▶ {pickLang(language, "恢复运行", "Resume")}
            </button>
          )}

          {/* 3. QTS Emergency HALT Shortcut */}
          <button
            type="button"
            onClick={() => jumpToQts("emergency")}
            className={`fcos-keep-color px-2 py-1 rounded-lg border font-bold cursor-pointer whitespace-nowrap transition ${
              headerDark
                ? "bg-rose-500/20 hover:bg-rose-500/35 border-rose-500/55 text-rose-200"
                : "bg-rose-600 hover:bg-rose-700 border-rose-600 text-white shadow-sm"
            }`}
            title={pickLang(language, "0ms 直达 QTS 四级急停面板 (HALT)", "Instant jump to QTS Emergency HALT Panel")}
          >
            🛑 {pickLang(language, "急停", "HALT", "緊急停止", "急停")}
          </button>

          {/* 4. Global AI Copilot Drawer Trigger */}
          <button
            type="button"
            onClick={() => {
              setTelemetryMenuOpen(false);
              setMoreMenuOpen(false);
              setEditLogOpen(false);
              setAiCopilotOpen((o) => !o);
            }}
            className={`fcos-keep-color px-2.5 py-1 rounded-lg border font-bold flex items-center gap-1 cursor-pointer whitespace-nowrap transition ${
              aiCopilotOpen
                ? headerDark
                  ? "bg-[#00D9FF]/25 border-[#00D9FF] text-[#00D9FF]"
                  : "bg-sky-700 border-sky-700 text-white"
                : headerDark
                ? "bg-sky-500/15 hover:bg-sky-500/25 border-sky-400/50 text-sky-200"
                : "bg-sky-600 hover:bg-sky-700 border-sky-600 text-white"
            }`}
            title={pickLang(language, "全局 AI 助手（FCOS / QTS 通用 · Ctrl+J）", "Global AI Copilot (Ctrl+J)")}
          >
            <Sparkles className="w-3.5 h-3.5 shrink-0" />
            <span>{pickLang(language, "AI", "AI")}</span>
          </button>

          {/* 5. Compact Search + More Menu (Folds Back / Search / Simple-Expert / Footer Strip / Motion / Audit Log) */}
          <button
            type="button"
            onClick={() => {
              if (activeSystem !== "fcos") setActiveSystem("fcos");
              setCmdOpen(true);
            }}
            className={`fcos-keep-color p-1.5 rounded-lg border cursor-pointer transition ${
              headerDark
                ? "bg-slate-900/75 hover:bg-slate-800 border-slate-700 text-slate-300"
                : "bg-white hover:bg-slate-50 border-slate-300 text-slate-700"
            }`}
            title={pickLang(language, "全局命令与标的检索 (Ctrl+K)", "Search & Command Palette (Ctrl+K)")}
          >
            <Search className="w-3.5 h-3.5" />
          </button>

          <div className="relative">
            <button
              type="button"
              onClick={() => {
                setTelemetryMenuOpen(false);
                setEditLogOpen(false);
                setMoreMenuOpen((v) => !v);
              }}
              className={`fcos-keep-color p-1.5 rounded-lg border cursor-pointer transition ${
                moreMenuOpen
                  ? headerDark
                    ? "bg-slate-800 border-sky-400/60 text-sky-200"
                    : "bg-slate-100 border-sky-400 text-sky-700"
                  : headerDark
                  ? "bg-slate-900/75 hover:bg-slate-800 border-slate-700 text-slate-300"
                  : "bg-white hover:bg-slate-50 border-slate-300 text-slate-700"
              }`}
              title={pickLang(language, "更多工具（简洁/专家 · 底栏行情 · 操作日志 · 动效）", "More Tools (Mode / Footer / Logs / Motion)")}
            >
              <MoreHorizontal className="w-3.5 h-3.5" />
            </button>

            {moreMenuOpen && (
              <>
                <div className="fixed inset-0 z-40" onClick={() => setMoreMenuOpen(false)} />
                <div
                  className={`${headerDark ? "fcos-keep-color" : ""} absolute right-0 mt-1.5 w-60 rounded-xl border p-2 shadow-2xl z-50 space-y-1 text-xs ${
                    headerDark
                      ? "bg-[#0C1628] border-slate-700 text-[#D7E2EC]"
                      : "bg-white border-slate-200 text-slate-800"
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => {
                      toggleUiMode();
                      setMoreMenuOpen(false);
                    }}
                    className="w-full px-2.5 py-1.5 rounded-lg hover:bg-slate-500/10 flex items-center justify-between cursor-pointer"
                  >
                    <span>{pickLang(language, "界面详细度", "Interface Mode")}</span>
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-violet-500/15 text-violet-400 font-bold">
                      {uiMode === "expert" ? pickLang(language, "专家", "Expert") : pickLang(language, "简洁", "Simple")}
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      toggleMarketStrip();
                      setMoreMenuOpen(false);
                    }}
                    className="w-full px-2.5 py-1.5 rounded-lg hover:bg-slate-500/10 flex items-center justify-between cursor-pointer"
                  >
                    <span>{pickLang(language, "底部美股行情条", "Bottom Ticker Bar")}</span>
                    <span className="text-[10px] opacity-75">
                      {marketStripOpen ? pickLang(language, "显示", "Shown") : pickLang(language, "已隐藏", "Hidden")}
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setReducedMotion((v) => !v);
                      setMoreMenuOpen(false);
                    }}
                    className="w-full px-2.5 py-1.5 rounded-lg hover:bg-slate-500/10 flex items-center justify-between cursor-pointer"
                  >
                    <span>{pickLang(language, "双端动效", "Motion")}</span>
                    <span className="text-[10px] opacity-75">
                      {reducedMotion ? ui.motionReduced : ui.motionFull}
                    </span>
                  </button>

                  <div className="border-t border-slate-700/20 my-1" />

                  <button
                    type="button"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      setEditLogs(getEditLogs());
                      setEditLogOpen(true);
                    }}
                    className="w-full px-2.5 py-1.5 rounded-lg hover:bg-slate-500/10 flex items-center justify-between cursor-pointer"
                  >
                    <span className="flex items-center gap-2"><History className="w-3.5 h-3.5" /> {pickLang(language, "操作与同步日志", "Activity Log")}</span>
                    <span className="text-[10px] opacity-70">{editLogs.length}</span>
                  </button>
                </div>
              </>
            )}

            {editLogOpen && (
              <>
                <div className="fixed inset-0 z-40" onClick={() => setEditLogOpen(false)} />
                <div
                  className={`${headerDark ? "fcos-keep-color" : ""} absolute right-0 mt-1.5 w-80 max-h-80 overflow-hidden flex flex-col rounded-xl border p-3 shadow-2xl z-50 text-xs ${
                    headerDark
                      ? "bg-[#0C1628] border-slate-700 text-[#D7E2EC]"
                      : "bg-white border-slate-200 text-slate-800"
                  }`}
                >
                  <div className="flex items-center justify-between border-b border-slate-700/30 pb-1.5 mb-2 font-bold">
                    <span>{pickLang(language, `操作与同步日志 (${editLogs.length})`, `Activity Log (${editLogs.length})`)}</span>
                    <button
                      type="button"
                      onClick={() => {
                        clearEditLogs();
                        setEditLogs([]);
                      }}
                      className="text-[10px] opacity-70 hover:opacity-100 underline cursor-pointer"
                    >
                      {pickLang(language, "清空", "Clear")}
                    </button>
                  </div>
                  <div className="overflow-y-auto space-y-1.5 pr-1">
                    {editLogs.length === 0 ? (
                      <div className="opacity-65 text-[11px]">{pickLang(language, "暂无操作日志", "No logs yet")}</div>
                    ) : (
                      editLogs.slice(0, 20).map((entry) => (
                        <div key={entry.id} className="text-[11px] leading-snug border-b border-slate-700/20 pb-1">
                          <div className="flex items-center justify-between opacity-70 text-[10px]">
                            <span>{entry.module}</span>
                            <span>{entry.time}</span>
                          </div>
                          <div>{entry.detail}</div>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      </header>

      {/* Global CLI Auth / Install Warning Banner (Zero silent auth failures) */}
      {showGlobalAuthBanner && (
        <div
          className={`fcos-keep-color px-3 py-1.5 border-b flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono shrink-0 ${
            headerDark
              ? "bg-amber-950/75 border-amber-500/45 text-amber-100"
              : "bg-amber-50 border-amber-300 text-amber-950"
          }`}
        >
          <div className="flex items-center gap-2 min-w-0">
            <span className="font-bold shrink-0">
              ⚠️ {ENGINE_META[activeEngine].name} · {activeEngineReadiness.label}
            </span>
            <span className="opacity-90 truncate">{activeEngineReadiness.detail}</span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0 flex-wrap">
            {activeEngineReadiness.canInstall && (
              <button
                type="button"
                disabled={cliBannerBusy}
                onClick={() => {
                  const eng = activeEngine as CliEngineId;
                  setCliBannerBusy(true);
                  showToast(`正在后台静默安装 ${ENGINE_META[eng].short} CLI（无需终端）...`);
                  void installCliEngine(eng)
                    .then((r) => {
                      if (r.output) showToast(r.output);
                    })
                    .finally(() => setCliBannerBusy(false));
                }}
                className={`px-2 py-0.5 rounded font-bold cursor-pointer disabled:opacity-50 ${
                  headerDark
                    ? "bg-sky-500/25 hover:bg-sky-500/35 border border-sky-400/60 text-sky-100"
                    : "bg-sky-600 hover:bg-sky-700 text-white"
                }`}
              >
                {cliBannerBusy ? "安装中..." : "⬇️ 一键静默安装"}
              </button>
            )}
            {activeEngineReadiness.canLogin && (
              <button
                type="button"
                disabled={cliBannerBusy}
                onClick={() => {
                  const eng = activeEngine as CliEngineId;
                  setCliBannerBusy(true);
                  showToast(`正在核验并拉起 ${ENGINE_META[eng].short} 授权...`);
                  void launchCliOAuthLogin(eng)
                    .then((r) => {
                      if (r.output) showToast(r.output);
                    })
                    .finally(() => setCliBannerBusy(false));
                }}
                className={`px-2 py-0.5 rounded font-bold cursor-pointer disabled:opacity-50 ${
                  headerDark
                    ? "bg-amber-500/30 hover:bg-amber-500/45 border border-amber-400/70 text-amber-50"
                    : "bg-amber-600 hover:bg-amber-700 text-white"
                }`}
              >
                {cliBannerBusy ? "正在拉起..." : `🌐 ${activeEngineReadiness.loginBtnLabel}`}
              </button>
            )}
            {readyAltCli && readyAltCli !== activeEngine && (
              <button
                type="button"
                onClick={() => {
                  handleEngineChange(readyAltCli);
                  showToast(`已切换至已就绪的 ${ENGINE_META[readyAltCli].short} 后台托管`);
                }}
                className={`px-2 py-0.5 rounded font-bold cursor-pointer ${
                  headerDark
                    ? "bg-emerald-500/25 hover:bg-emerald-500/35 border border-emerald-400/60 text-emerald-100"
                    : "bg-emerald-600 hover:bg-emerald-700 text-white"
                }`}
              >
                切至已就绪的 {ENGINE_META[readyAltCli].short}
              </button>
            )}
            <button
              type="button"
              onClick={openApiConfigPanel}
              className={`px-2 py-0.5 rounded border cursor-pointer ${
                headerDark
                  ? "border-amber-400/50 hover:bg-amber-500/20 text-amber-100"
                  : "border-amber-400 hover:bg-amber-100 text-amber-900"
              }`}
            >
              🔑 配置 API Key
            </button>
            <button
              type="button"
              onClick={() => setCliBannerDismissed(true)}
              className="p-0.5 rounded opacity-70 hover:opacity-100 cursor-pointer"
              title="本次会话暂不提示"
              aria-label="关闭提示"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Dual Keep-Alive Viewport Stack (Neither FCOS nor QTS ever unmounts on switch -> <16ms zero stutter) */}
      <div className="relative flex-1 min-h-0 overflow-hidden">
        {/* Layer B: QTS Unified Zero-Lag Workspace */}
        <QtsWorkspaceHost
          visible={activeSystem === "qts"}
          bridgeReady={bridgeReady}
          bridgeStatus={bridgeStatus}
          reducedMotion={reducedMotion}
          qtsTheme={qtsTheme}
          uiMode={uiMode}
          language={language}
          autopilotEnabled={autopilotAiEnabled}
          onToggleAutopilot={(next) => toggleAutopilotAi(next)}
          bridgeSyncSeq={bridgeSyncSeq}
          navigateSignal={qtsNavigateSignal}
          startingApid={startingApid}
          onStartApid={() => void handleStartQtsApid(false)}
          onRefreshBridge={() => void refreshBridgeStatus()}
          onOpenTickerFromQts={(ticker) => {
            setActiveSystem("fcos");
            openTickerDrawer(ticker);
            showToast(`已从 QTS 切回 FCOS 投研档案：$${ticker}`);
          }}
          onNavigateFromQts={(tab) => {
            const aliasMap: Record<string, TabId> = {
              intel: "intelligence",
              command: "intelligence",
              watchlist: "universe",
              reports: "market",
            };
            const validTabs = new Set<TabId>([
              "nexus",
              "intelligence",
              "calendar",
              "universe",
              "industry",
              "sciie",
              "market",
              "codex",
              "research",
              "knowledge",
              "governance",
            ]);
            const raw = tab.trim().toLowerCase();
            const resolved: TabId = aliasMap[raw] ?? (validTabs.has(raw as TabId) ? (raw as TabId) : "nexus");
            setActiveSystem("fcos");
            navigateTab(resolved);
          }}
          onShortcutFromQts={(key) => {
            if (key === "k") setCmdOpen((o) => !o);
            else if (key === "j") setAiCopilotOpen((o) => !o);
            else if (key === "shift+s") {
              setAiCopilotOpen(true);
              setInspectSeq((n) => n + 1);
            } else if (key === "1") setActiveSystem("fcos");
            else if (key === "2") setActiveSystem("qts");
          }}
          onWatchlistRemovedFromQts={(ticker) => {
            const sym = ticker.trim().toUpperCase();
            if (!sym) return;
            handleDeleteAsset(sym);
            recordEditLog("双向自选同步", `QTS 移除 FCOS同步 标的 $${sym}，已同步清理资产与标签映射`);
          }}
          onWatchlistAddedFromQts={(ticker) => {
            const sym = ticker.trim().toUpperCase();
            if (!sym) return;
            const exists = assets.some((a) => a.ticker.toUpperCase() === sym);
            if (!exists) {
              handleAddAsset({
                ticker: sym,
                issuer: `${sym} (QTS 同步)`,
                group: "QTS 研究自选",
                tier: "T3",
                status: "watch",
                exchange: "US",
                asset_type: "equity",
                currency: "USD",
                filing_regime: "US_SEC",
              });
              recordEditLog("双向自选同步", `QTS 新增自选标的 $${sym}，已同步纳入 FCOS 观察池`);
              showToast(`已从 QTS 同步纳入观察标的：$${sym}`);
            }
          }}
          onPageChangeFromQts={(page) => syncQtsActiveGroup(page)}
          onToastFromQts={(msg) => showToast(msg)}
        />

        {/* Layer A: FCOS Research & Intelligence Workspace (0ms instant switch; solid opaque backdrop prevents any underlying bleed) */}
        <div
          aria-hidden={activeSystem !== "fcos"}
          className={
            activeSystem === "fcos"
              ? `absolute inset-0 flex flex-col z-10 pointer-events-auto ${
                  isLight ? "bg-[#f2f5f9]" : "bg-[#0b0f17]"
                }`
              : "hidden"
          }
        >
      {/* Inline Sub-Tab Strip (Only shown for multi-tab workspaces; 0 height on Command Center & Governance) */}
      {renderSubTabStrip()}

      {/* Main Tactical Body: Full-Width Active View Canvas + Collapsible Bottom Market Strip */}
      <div className="flex-1 flex overflow-hidden">
        <div className="flex-1 flex flex-col overflow-hidden relative">
          <main className="flex-1 p-2 overflow-hidden">
            <Suspense
              fallback={
                <div className="h-full flex items-center justify-center text-xs font-mono text-[#8295A8]">
                  Loading module…
                </div>
              }
            >
              <div className="h-full relative">
                {mountedTabs.has("nexus") && (
                  <KeepAliveSlot active={activeSystem === "fcos" && activeTab === "nexus"}>
                    <NexusCommandView
                      language={language}
                      uiMode={uiMode}
                      assets={assets}
                      briefings={briefings}
                      relations={relations}
                      reducedMotion={reducedMotion}
                      isLight={isLight}
                      isFcosVisible={activeSystem === "fcos" && activeTab === "nexus"}
                      openDoctorSeq={openDoctorSeq}
                      onRunAgentScan={async () => {
                        await handleRunIntelScan(false);
                      }}
                      intelScanning={intelScanning}
                      sopState={sopState}
                      sopBusy={sopBusy}
                      autopilotAiEnabled={autopilotAiEnabled}
                      fullCycleBusy={fullCycleBusy}
                      lastFullCycle={lastFullCycle}
                      qtsLoopState={qtsLoopState}
                      onRunFullAutonomousCycle={() => void handleRunFullAutonomousCycle("manual")}
                      onToggleAutopilotAi={toggleAutopilotAi}
                      onRunPreMarketSop={handleRunPreMarketSop}
                      onRunPostMarketSop={handleRunPostMarketSop}
                      bridgeStatus={bridgeStatus}
                      qtsTelemetry={qtsTelemetry}
                      strings={ui.command}
                      mapStrings={ui.map}
                      onClickTicker={(t) => openTickerDrawer(t)}
                      onNavigateTab={(tab) => navigateTab(tab)}
                      onJumpQts={jumpToQts}
                      onOpenContextMenu={handleOpenContextMenu}
                      onUpdateBriefingTier={(id, tier) => {
                        setBriefings((prev) =>
                          prev.map((b) => (b.id === id ? { ...b, tier } : b))
                        );
                        showToast(`已将简报 ${id} 调整为 ${tier}`);
                      }}
                      onToast={showToast}
                    />
                  </KeepAliveSlot>
                )}

                {mountedTabs.has("intelligence") && (
                  <KeepAliveSlot active={activeSystem === "fcos" && activeTab === "intelligence"}>
                    <CommandCenterView
                      language={language}
                      uiMode={uiMode}
                      briefings={briefings}
                      assets={assets}
                      relations={relations}
                      isVisible={activeSystem === "fcos" && activeTab === "intelligence"}
                      autoScanEnabled={autoIntelScan}
                      onToggleAutoScan={toggleAutoIntelScan}
                      scanIntervalSec={scanIntervalSec}
                      onChangeScanInterval={handleChangeScanInterval}
                      scanAdaptive={scanAdaptive}
                      onToggleScanAdaptive={handleToggleScanAdaptive}
                      onRunAutoVerify={handleRunBatchAutoVerify}
                      onAutoVerifySingle={handleAutoVerifySingle}
                      onRunAgentScan={async () => {
                        await handleRunIntelScan(false);
                      }}
                      onUpdateBriefingTier={(id, tier) => {
                        setBriefings((prev) =>
                          prev.map((b) => (b.id === id ? { ...b, tier } : b))
                        );
                        showToast(`已将简报 ${id} 调整为 ${tier}`);
                      }}
                      onToggleVerify={(id) => {
                        setBriefings((prev) =>
                          prev.map((b) =>
                            b.id === id
                              ? {
                                  ...b,
                                  verified: !b.verified,
                                  verificationMode: !b.verified ? "human" : undefined,
                                  verificationConfidence: !b.verified ? 100 : undefined,
                                  verificationReason: !b.verified ? "人工显式确认核验" : undefined,
                                }
                              : b
                          )
                        );
                        showToast(`已切换 ${id} 核实状态`);
                      }}
                      onClickTicker={(t) => openTickerDrawer(t)}
                      onJumpQts={jumpToQts}
                      onOpenContextMenu={handleOpenContextMenu}
                      onToast={showToast}
                    />
                  </KeepAliveSlot>
                )}

                {mountedTabs.has("calendar") && (
                  <KeepAliveSlot active={activeSystem === "fcos" && activeTab === "calendar"}>
                    <EventCalendarView
                      language={language}
                      isLight={isLight}
                      briefings={briefings}
                      watchlistTickers={assets.map((a) => a.ticker)}
                      onClickTicker={(t) => openTickerDrawer(t)}
                    />
                  </KeepAliveSlot>
                )}

                {mountedTabs.has("universe") && (
                  <KeepAliveSlot active={activeSystem === "fcos" && activeTab === "universe"}>
                    <UniverseManagerView
                      language={language}
                      assets={assets}
                      onSelectAsset={(a) => openTickerDrawer(a.ticker)}
                      onAddAsset={handleAddAsset}
                      onAddAssetsBatch={(items) => handleAddAssetsBatch(items, true)}
                      onDeleteAsset={handleDeleteAsset}
                      onReorderAssets={handleReorderAssets}
                      onOpenContextMenu={handleOpenContextMenu}
                      onChangeTier={handleChangeTier}
                      onChangeStatus={handleChangeStatus}
                      onOpenAddTagModal={handleOpenAddTagModal}
                      onToast={showToast}
                    />
                  </KeepAliveSlot>
                )}

                {mountedTabs.has("industry") && (
                  <KeepAliveSlot active={activeSystem === "fcos" && activeTab === "industry"}>
                    <IndustryRadarView
                      language={language}
                      tags={tags}
                      selectedSlug={selectedTagSlug}
                      onSelectSlug={setSelectedTagSlug}
                      tagMappings={tagMappings}
                      onAddTag={handleAddTag}
                      onDeleteTag={handleDeleteTag}
                      onClickTicker={(t) => openTickerDrawer(t)}
                      onOpenAddTagModal={handleOpenAddTagModal}
                      onOpenContextMenu={handleOpenContextMenu}
                      onRemoveTagMapping={handleRemoveTagMapping}
                      onToast={showToast}
                    />
                  </KeepAliveSlot>
                )}

                {mountedTabs.has("sciie") && (
                  <KeepAliveSlot active={activeSystem === "fcos" && activeTab === "sciie"}>
                    <SciieTopologyView
                      language={language}
                      assets={assets}
                      tags={tags}
                      tagMappings={tagMappings}
                      isLight={isLight}
                      isVisible={activeSystem === "fcos" && activeTab === "sciie"}
                      relations={relations}
                      onReviewRelation={handleReviewRelation}
                      onAddRelation={handleAddRelation}
                      onDeleteRelation={handleDeleteRelation}
                      onUpdateRelation={handleUpdateRelation}
                      onSyncEtfHoldings={() => {
                        const etfs = assets.filter(isEtfAsset).map((a) => a.ticker);
                        if (etfs.length === 0) {
                          showToast("当前资产宇宙尚未入库 ETF 标的");
                          return;
                        }
                        showToast(`正在动态拉取 ${etfs.join(", ")} 最新实时成分股持仓...`);
                        void syncEtfHoldingsForUniverse(etfs, assets, true, false);
                      }}
                      onClickTicker={(t) => openTickerDrawer(t)}
                      onOpenContextMenu={handleOpenContextMenu}
                      onToast={showToast}
                    />
                  </KeepAliveSlot>
                )}

                {mountedTabs.has("market") && (
                  <KeepAliveSlot active={activeSystem === "fcos" && activeTab === "market"}>
                    <MarketIntelView
                      language={language}
                      isLight={isLight}
                      agents={agents}
                      briefings={briefings}
                      assets={assets}
                      tags={tags}
                      benchmarkQuotes={benchmarkQuotes}
                      bridgeOnline={bridgeStatus.qts_apid_online}
                      onClickTicker={(t) => openTickerDrawer(t)}
                      onNavigateTab={(tab) => navigateTab(tab as TabId)}
                      onToast={showToast}
                    />
                  </KeepAliveSlot>
                )}

                {mountedTabs.has("codex") && (
                  <KeepAliveSlot active={activeSystem === "fcos" && (activeTab === "codex" || activeTab === "research")}>
                    <AiCockpitView
                      language={language}
                      mode={aiCockpitMode}
                      onChangeMode={setAiCockpitMode}
                      openApiConfigSeq={openApiConfigSeq}
                      activeEngine={activeEngine}
                      onChangeEngine={handleEngineChange}
                      agents={agents}
                      onChangeAgents={setAgents}
                      onSetPrimaryAgent={handleSetPrimaryAgent}
                      assets={assets}
                      onAddAsset={handleAddAsset}
                      onClearAssets={handleClearAssets}
                      onAddTag={handleAddTag}
                      onAddRelation={handleAddRelation}
                      onRunIntelScan={async () => {
                        await handleRunIntelScan(false);
                      }}
                      onNavigateTab={(tab) => navigateTab(tab)}
                      onToast={showToast}
                    />
                  </KeepAliveSlot>
                )}

                {mountedTabs.has("knowledge") && (
                  <KeepAliveSlot active={activeSystem === "fcos" && activeTab === "knowledge"}>
                    <KnowledgeVaultView
                      language={language}
                      assets={assets}
                      relations={relations}
                      onClickTicker={(t) => openTickerDrawer(t)}
                      onToast={showToast}
                    />
                  </KeepAliveSlot>
                )}

                {mountedTabs.has("governance") && (
                  <KeepAliveSlot active={activeSystem === "fcos" && activeTab === "governance"}>
                    <GovernanceVaultView
                      language={language}
                      onChangeLanguage={setLanguage}
                      fontSize={fontSize}
                      onChangeFontSize={setFontSize}
                      themeMode={themeMode}
                      onChangeThemeMode={setThemeMode}
                      strings={ui.settings}
                      bridgeStatus={bridgeStatus}
                      qtsMode={qtsTelemetry.mode}
                      qtsAccountMasked={qtsTelemetry.accountMasked}
                      startingApid={startingApid}
                      onStartApid={(forceReissue) => void handleStartQtsApid(forceReissue)}
                      onRefreshBridge={() => void refreshBridgeStatus()}
                      onEnableAutopilot={() => {
                        if (!autopilotAiEnabled) toggleAutopilotAi();
                      }}
                      onJumpQts={jumpToQts}
                      onJumpAiHub={() => {
                        setActiveSystem("fcos");
                        setActiveTab("codex");
                      }}
                      onToast={showToast}
                    />
                  </KeepAliveSlot>
                )}
              </div>
            </Suspense>
          </main>

          {/* Collapsible Bottom Market Dynamics Strip (Hidden by default in V14 to maximize workspace height) */}
          {marketStripOpen && (
          <footer className="border-t border-[#263142] bg-[#121822] px-4 py-1 flex items-center justify-between shrink-0">
            <div className="flex items-center gap-3 overflow-x-auto">
              <span className="text-[10px] font-mono font-bold border border-[#37465c] px-2 py-0.5 rounded shrink-0">
                {quoteFeedMeta.realtimeActive
                  ? pickLang(language, "实时订阅 LIVE", "REALTIME LIVE", "リアルタイム", "即時訂閱 LIVE")
                  : benchmarkQuotes.some((b) => b.source !== "pending")
                  ? pickLang(language, "免费延迟 15m", "FREE DELAYED 15m", "無料遅延 15m", "免費延遲 15m")
                  : pickLang(language, "美股基准 · 待获取", "BENCHMARKS · PENDING", "基準 · 待機", "美股基準 · 待取得")}
              </span>

              {/* Mode Switcher: Fixed US Indices vs Follow Last Viewed Ticker */}
              <div className="flex items-center border border-[#37465c] rounded p-0.5 text-[10px] font-mono shrink-0">
                <button
                  onClick={() => setMarketStripMode("indices")}
                  className={`fcos-keep-color px-1.5 py-0.5 rounded cursor-pointer transition ${
                    marketStripMode === "indices"
                      ? isLight
                        ? "bg-sky-600 text-white font-bold"
                        : "bg-[#263142] text-white font-bold"
                      : isLight
                      ? "text-slate-600 hover:text-slate-900"
                      : "text-slate-400 hover:text-slate-200"
                  }`}
                >
                  {pickLang(language, "美股基准 ETF", "US Benchmarks", "米国ベンチマーク", "美股基準 ETF")}
                </button>
                <button
                  onClick={() => setMarketStripMode("follow")}
                  className={`fcos-keep-color px-1.5 py-0.5 rounded cursor-pointer transition ${
                    marketStripMode === "follow"
                      ? isLight
                        ? "bg-sky-600 text-white font-bold"
                        : "bg-[#263142] text-white font-bold"
                      : isLight
                      ? "text-slate-600 hover:text-slate-900"
                      : "text-slate-400 hover:text-slate-200"
                  }`}
                >
                  {pickLang(language, `跟随标的 ($${lastViewedTicker})`, `Follow ($${lastViewedTicker})`, `連動 ($${lastViewedTicker})`, `跟隨標的 ($${lastViewedTicker})`)}
                </button>
              </div>

              {marketStripOpen &&
                (marketStripMode === "indices" ? (
                  benchmarkQuotes.map((m) => {
                    const chgColor =
                      m.up === null
                        ? isLight
                          ? "#64748b"
                          : "#94a3b8"
                        : m.up
                        ? isLight
                          ? "#15803d"
                          : "#10B981"
                        : isLight
                        ? "#dc2626"
                        : "#F43F5E";
                    return (
                      <button
                        key={m.sym}
                        onClick={() =>
                          m.source === "pending"
                            ? jumpToQts("marketLake")
                            : openTickerDrawer(m.sym)
                        }
                        title={
                          m.source === "pending"
                            ? `${m.sym} 尚未入湖（点击直达 QTS 历史数据湖按需拉取）`
                            : `${m.sym} 最新价 ${m.val} (${m.chg}) · 来源：${m.source}`
                        }
                        className="flex items-center gap-1.5 text-xs font-mono tabular-nums hover:underline px-2 py-0.5 rounded transition shrink-0 cursor-pointer"
                      >
                        <span>{m.sym}</span>
                        <span className="font-bold">{m.val}</span>
                        <span
                          className="fcos-keep-color font-bold"
                          style={{ color: chgColor }}
                        >
                          {m.chg}
                        </span>
                      </button>
                    );
                  })
                ) : (
                  <div className="flex items-center gap-4 text-xs font-mono">
                    <button
                      onClick={() => openTickerDrawer(lastViewedTicker)}
                      className="font-bold underline cursor-pointer"
                    >
                      {pickLang(language, "当前追踪:", "Tracking:", "追跡中:", "當前追蹤:")} ${lastViewedTicker} (
                      {(assets.find((a) => a.ticker === lastViewedTicker) ??
                        INITIAL_UNIVERSE.find((a) => a.ticker === lastViewedTicker))?.issuer ??
                        `${lastViewedTicker} Corp.`}
                      )
                    </button>
                    <span>
                      {pickLang(language, "最新价:", "Last:", "最新値:", "最新價:")}{" "}
                      <strong className="tabular-nums">{followQuote.last}</strong>
                    </span>
                    <span>
                      {pickLang(language, "涨跌:", "Change:", "騰落率:", "漲跌:")}{" "}
                      <span
                        className="fcos-keep-color font-bold tabular-nums"
                        style={{
                          color:
                            followQuote.up === null
                              ? isLight
                                ? "#64748b"
                                : "#94a3b8"
                              : followQuote.up
                              ? isLight
                                ? "#15803d"
                                : "#10B981"
                              : isLight
                              ? "#dc2626"
                              : "#F43F5E",
                        }}
                      >
                        {followQuote.changePct}
                      </span>
                    </span>
                    <span className="opacity-75">[{followQuote.sourceLabel}]</span>
                    <span>
                      {pickLang(language, "关联传导:", "Related Chain:", "連鎖関係:", "關聯傳導:")}{" "}
                      {relations
                        .filter(
                          (r) =>
                            r.source_ticker === lastViewedTicker ||
                            r.target_ticker === lastViewedTicker
                        )
                        .map((r) =>
                          r.source_ticker === lastViewedTicker ? r.target_ticker : r.source_ticker
                        )
                        .slice(0, 4)
                        .map((tk) => `$${tk}`)
                        .join(" · ") || "$QQQ · $SPY"}
                    </span>
                  </div>
                ))}
            </div>
            <button
              type="button"
              onClick={toggleMarketStrip}
              className="p-1 opacity-70 hover:opacity-100 cursor-pointer"
              title={pickLang(language, "隐藏底部行情条（可在顶栏 ⋯ 菜单重新开启）", "Hide Ticker Bar (re-enable in header ⋯ menu)")}
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </footer>
          )}
        </div>
      </div>
        </div>
      </div>

      {/* Overlays */}
      {contextMenu && (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          items={contextMenu.items}
          onClose={() => setContextMenu(null)}
        />
      )}

      <EntityDrawer
        language={language}
        asset={drawerAsset}
        inUniverse={drawerInUniverse}
        allTags={tags}
        tagMappings={tagMappings}
        relations={relations}
        briefings={briefings}
        drawerStrings={ui.drawer}
        onClose={() => setDrawerTicker(null)}
        onChangeTier={handleChangeTier}
        onChangeStatus={handleChangeStatus}
        onAddToUniverse={handleAddAsset}
        onSelectTag={(slug) => {
          setActiveSystem("fcos");
          setSelectedTagSlug(slug);
          navigateTab("industry");
        }}
        onOpenAddTagModal={handleOpenAddTagModal}
        onJumpQts={(page, symbol) => {
          setDrawerTicker(null);
          jumpToQts(page, symbol);
        }}
        onToast={showToast}
      />

      <CommandPalette
        open={cmdOpen}
        language={language}
        assets={assets}
        tags={tags}
        onClose={() => setCmdOpen(false)}
        onSelectAsset={(a) => {
          setActiveSystem("fcos");
          openTickerDrawer(a.ticker);
        }}
        onOpenTickerKLine={(tk) => jumpToQts("intel", tk)}
        onSelectTag={(slug) => {
          setActiveSystem("fcos");
          setSelectedTagSlug(slug);
          navigateTab("industry");
        }}
        onJumpQts={(page) => jumpToQts(page)}
      />

      <GlobalAiCopilotDrawer
        open={aiCopilotOpen}
        language={language}
        isLight={isLight}
        activeSystem={activeSystem}
        activeEngine={activeEngine}
        inspectSeq={inspectSeq}
        inspecting={intelScanning}
        onRunJointInspection={handleRunJointInspection}
        onChangeEngine={handleEngineChange}
        onClose={() => setAiCopilotOpen(false)}
        onExpandFullCockpit={() => {
          setAiCopilotOpen(false);
          setActiveSystem("fcos");
          setAiCockpitMode("chat");
          navigateTab("codex");
        }}
        onOpenApiConfig={openApiConfigPanel}
        onOpenTicker={(tk) => {
          setActiveSystem("fcos");
          openTickerDrawer(tk);
        }}
        onNavigateFcosTab={(tab) => {
          setActiveSystem("fcos");
          navigateTab(tab as TabId);
        }}
        onJumpQts={jumpToQts}
        onAddAsset={handleAddAsset}
        onAddTag={handleAddTag}
        onAddRelation={handleAddRelation}
        onToast={showToast}
      />

      {tagModalTicker !== null && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm">
          <form
            onSubmit={handleConfirmAddTag}
            className="w-[430px] nexus-panel nexus-panel-active rounded-2xl p-5 space-y-4"
          >
            <div className="flex items-center justify-between border-b border-[#00D9FF]/20 pb-3">
              <span className="text-sm font-bold text-[#00D9FF]">
                {pickLang(language, "为企业关联行业/主题标签", "Link Industry / Theme Tag")}
              </span>
              <button
                type="button"
                onClick={() => setTagModalTicker(null)}
                className="text-[#8295A8] hover:text-[#D7E2EC]"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="space-y-3 text-xs">
              <div>
                <label className="block text-[#8295A8] mb-1">
                  {pickLang(language, "企业代码 (Ticker)", "Ticker")}
                </label>
                <input
                  required
                  value={tagModalTicker}
                  onChange={(e) => setTagModalTicker(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg bg-[#050B14] border border-slate-700 text-[#D7E2EC] font-mono"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[#8295A8] mb-1">
                    {pickLang(language, "目标行业 / 主题标签", "Target Industry / Theme Tag")}
                  </label>
                  <select
                    value={tagModalSlug}
                    onChange={(e) => setTagModalSlug(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg bg-[#050B14] border border-slate-700 text-[#D7E2EC]"
                  >
                    {tags.length === 0 && (
                      <option value="core-focus">{pickLang(language, "核心关注主题", "Core Focus Theme")}</option>
                    )}
                    {tags.map((t) => (
                      <option key={t.slug} value={t.slug}>
                        {t.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-[#8295A8] mb-1">
                    {pickLang(language, "业务暴露度", "Exposure Level")}
                  </label>
                  <select
                    value={tagModalExposure}
                    onChange={(e) =>
                      setTagModalExposure(e.target.value as "core" | "significant" | "emerging")
                    }
                    className="w-full px-3 py-2 rounded-lg bg-[#050B14] border border-slate-700 text-[#D7E2EC]"
                  >
                    <option value="core">{pickLang(language, "CORE (核心)", "CORE")}</option>
                    <option value="significant">{pickLang(language, "SIGNIFICANT (重要)", "SIGNIFICANT")}</option>
                    <option value="emerging">{pickLang(language, "EMERGING (新兴布局)", "EMERGING")}</option>
                  </select>
                </div>
              </div>
              <div>
                <label className="block text-[#8295A8] mb-1">
                  {pickLang(language, "该行业对应的业务分部说明 (Segment Note)", "Segment Note")}
                </label>
                <textarea
                  rows={2}
                  required
                  value={tagModalNote}
                  onChange={(e) => setTagModalNote(e.target.value)}
                  placeholder={pickLang(language, "例如：Project Kuiper 低轨卫星宽带星座...", "e.g. Project Kuiper LEO satellite broadband...")}
                  className="w-full px-3 py-2 rounded-lg bg-[#050B14] border border-slate-700 text-[#D7E2EC]"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setTagModalTicker(null)}
                className="px-4 py-1.5 rounded-lg border border-slate-700 text-[#8295A8] text-xs"
              >
                {pickLang(language, "取消", "Cancel")}
              </button>
              <button
                type="submit"
                className="px-4 py-1.5 rounded-lg bg-[#00D9FF]/25 border border-[#00D9FF] text-[#00D9FF] text-xs font-semibold"
              >
                {pickLang(language, "保存关联", "Save Link")}
              </button>
            </div>
          </form>
        </div>
      )}

      <AnimatePresence>
        {toast && (
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 12 }}
            className="fcos-keep-color fixed bottom-12 right-6 z-[1100] max-w-md px-4 py-2.5 rounded-xl bg-[#0A1625]/95 border border-[#00D9FF]/55 text-xs font-mono text-[#00D9FF] shadow-[0_12px_36px_rgba(0,0,0,0.82)] break-words"
          >
            ▸ {toast}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

export default App;
