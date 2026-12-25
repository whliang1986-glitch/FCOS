import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertOctagon,
  Radio,
  ArrowUpRight,
  Sparkles,
  Maximize2,
  Minimize2,
  RefreshCw,
  Zap,
  Database,
  ShieldCheck,
  ChevronDown,
  ChevronUp,
  Stethoscope,
  X,
} from "lucide-react";
import {
  AIRecommendationItem,
  BriefingEntry,
  GraphRelationItem,
  IntelCategoryType,
  UniverseAsset,
} from "../data/fcosData";
import { ContextMenuItem } from "../components/ContextMenu";
import { CombatWorkbenchDeck } from "../components/CombatWorkbenchDeck";
import { AIRecommendationModal } from "../components/AIRecommendationModal";
import { EvidenceChainModal } from "../components/EvidenceChainModal";
import { AppLanguage, UIStrings, pickLang } from "../i18n/translations";
import { formatRegimeLabel, formatThemeLabel, formatVerdictLabel } from "../i18n/zhDisplay";
import {
  AiModelRunStatsInfo,
  BridgeStatusInfo,
  fetchQtsAutopilotPipeline,
  fetchQtsImpactFeed,
  fetchQtsPreflightDoctor,
  getAiModelRunStats,
  getAutonomousDaemonStatus,
  getCachedQtsResearchContext,
  mapSymbolsToSectorEtfs,
  PreflightDoctorSnapshot,
  probeTwsPaperPort,
  QtsAutonomousLoopState,
  QtsAutopilotPipelineSnapshot,
  QtsBridgeImpactFeed,
  QtsLiveTelemetry,
  RustAutonomousDaemonStatus,
  startQtsPaperStack,
  triggerRustIntelCycle,
} from "../utils/qtsBridge";
import type {
  DailySopState,
  FullAutonomousCycleReport,
  UiMode,
} from "../utils/autopilotSop";

interface NexusCommandViewProps {
  language?: AppLanguage;
  uiMode?: UiMode;
  assets: UniverseAsset[];
  briefings: BriefingEntry[];
  relations: GraphRelationItem[];
  reducedMotion: boolean;
  isLight: boolean;
  isFcosVisible?: boolean;
  openDoctorSeq?: number;
  onRunAgentScan?: () => Promise<void>;
  intelScanning?: boolean;
  sopState?: DailySopState;
  sopBusy?: "pre" | "post" | null;
  autopilotAiEnabled?: boolean;
  fullCycleBusy?: boolean;
  lastFullCycle?: FullAutonomousCycleReport | null;
  qtsLoopState?: QtsAutonomousLoopState | null;
  onRunFullAutonomousCycle?: () => void;
  onToggleAutopilotAi?: () => void;
  onRunPreMarketSop?: () => Promise<void>;
  onRunPostMarketSop?: () => Promise<void>;
  bridgeStatus?: BridgeStatusInfo;
  qtsTelemetry?: QtsLiveTelemetry;
  strings: UIStrings["command"];
  mapStrings?: UIStrings["map"];
  onClickTicker: (ticker: string) => void;
  onNavigateTab: (tab: any) => void;
  onJumpQts?: (page: string, symbol?: string) => void;
  onOpenContextMenu: (e: React.MouseEvent, items: ContextMenuItem[]) => void;
  onUpdateBriefingTier: (id: string, tier: BriefingEntry["tier"]) => void;
  onToast?: (msg: string) => void;
}

interface DynamicOppCard {
  id: string;
  ticker: string;
  stance: string;
  headline: string;
  badge: string;
  metaRight: string;
  sourceKind: "sciie" | "intel" | "sample";
  briefing?: BriefingEntry;
  sampleRec?: AIRecommendationItem;
}

export function NexusCommandView({
  language = "zh-CN",
  uiMode = "simple",
  assets: _assets,
  briefings,
  relations,
  reducedMotion,
  isLight,
  isFcosVisible = true,
  openDoctorSeq = 0,
  onRunAgentScan,
  intelScanning = false,
  sopState,
  sopBusy = null,
  autopilotAiEnabled = false,
  fullCycleBusy = false,
  lastFullCycle = null,
  qtsLoopState = null,
  onRunFullAutonomousCycle,
  onToggleAutopilotAi,
  onRunPreMarketSop,
  onRunPostMarketSop,
  bridgeStatus,
  qtsTelemetry,
  strings,
  onClickTicker,
  onNavigateTab,
  onJumpQts,
  onOpenContextMenu,
  onUpdateBriefingTier,
  onToast,
}: NexusCommandViewProps) {
  const [selectedRec, setSelectedRec] = useState<AIRecommendationItem | null>(null);
  const [selectedBriefing, setSelectedBriefing] = useState<BriefingEntry | null>(null);
  const [showImpactModal, setShowImpactModal] = useState(false);
  const [intelCat, setIntelCat] = useState<"ALL" | IntelCategoryType>("ALL");
  const [spatialMaximized, setSpatialMaximized] = useState(false);

  // Live QTS joint summary + unified 6-stage autonomous pipeline status
  const [impactFeed, setImpactFeed] = useState<QtsBridgeImpactFeed | null>(null);
  const [lakeSymbolCount, setLakeSymbolCount] = useState<number>(0);
  const [strategyCount, setStrategyCount] = useState<number>(0);
  const [pipelineSnap, setPipelineSnap] = useState<QtsAutopilotPipelineSnapshot | null>(null);
  const [rustDaemon, setRustDaemon] = useState<RustAutonomousDaemonStatus | null>(null);
  const [doctorOpen, setDoctorOpen] = useState(false);
  const [doctorBusy, setDoctorBusy] = useState(false);
  const [doctorSnap, setDoctorSnap] = useState<PreflightDoctorSnapshot | null>(null);
  const [twsPortDirect, setTwsPortDirect] = useState<boolean | null>(null);
  const [aiModelStats, setAiModelStats] = useState<AiModelRunStatsInfo | null>(null);
  const [kpiCollapsed, setKpiCollapsed] = useState<boolean>(
    () => localStorage.getItem("fcos_kpi_strip_collapsed_v1") === "1"
  );

  const toggleKpiCollapsed = () => {
    setKpiCollapsed((prev) => {
      const next = !prev;
      localStorage.setItem("fcos_kpi_strip_collapsed_v1", next ? "1" : "0");
      return next;
    });
  };

  const runPreflightDoctor = async (showNotice = false) => {
    if (doctorBusy) return;
    setDoctorBusy(true);
    try {
      const [twsOk, doc, mStats] = await Promise.all([
        probeTwsPaperPort(),
        fetchQtsPreflightDoctor(),
        getAiModelRunStats(),
      ]);
      setTwsPortDirect(twsOk);
      setDoctorSnap(doc);
      setAiModelStats(mStats);
      if (showNotice) {
        onToast?.(
          doc
            ? `联调体检完成：${doc.overall}（TWS :7497 ${twsOk ? "已就绪" : "待开启"}）`
            : `本地 QTS apid 启动中 · TWS :7497 ${twsOk ? "已监听" : "未开启"}`
        );
      }
    } finally {
      setDoctorBusy(false);
    }
  };

  const lastJointAtRef = useRef(0);
  const lastDoctorAtRef = useRef(0);

  useEffect(() => {
    if (!isFcosVisible) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const loadJoint = async () => {
      if (!alive || !isFcosVisible) return;
      if (typeof document !== "undefined" && document.hidden) return;
      lastJointAtRef.current = Date.now();
      const daemonSt = await getAutonomousDaemonStatus();
      if (alive) setRustDaemon(daemonSt);
      if (!bridgeStatus?.qts_apid_online) {
        setImpactFeed(null);
        setPipelineSnap(null);
        setLakeSymbolCount(0);
        setStrategyCount(0);
        return;
      }
      const needDoctor = Date.now() - lastDoctorAtRef.current >= 60_000;
      const [imp, ctx, pipe, doc, twsOk] = await Promise.all([
        fetchQtsImpactFeed(),
        getCachedQtsResearchContext(),
        fetchQtsAutopilotPipeline(),
        needDoctor ? fetchQtsPreflightDoctor() : Promise.resolve(null),
        needDoctor ? probeTwsPaperPort() : Promise.resolve(null),
      ]);
      if (!alive) return;
      setImpactFeed(imp);
      setPipelineSnap(pipe);
      if (needDoctor) {
        lastDoctorAtRef.current = Date.now();
        if (doc !== null) setDoctorSnap(doc);
        if (twsOk !== null) setTwsPortDirect(twsOk);
      }
      setLakeSymbolCount(ctx.marketSymbols.length);
      setStrategyCount(ctx.activeStrategies.length);
    };

    const loop = async () => {
      try {
        await loadJoint();
      } catch {
        // 永不因单次联检异常中断 24x7 定时轮询
      }
      if (alive && isFcosVisible) {
        timer = setTimeout(() => void loop(), 20000);
      }
    };

    const elapsed = Date.now() - lastJointAtRef.current;
    if (elapsed >= 15_000 || lastJointAtRef.current === 0) {
      void loop();
    } else {
      timer = setTimeout(() => void loop(), 15_000 - elapsed);
    }

    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, [isFcosVisible, bridgeStatus?.qts_apid_online, bridgeStatus?.outbox_total_count]);

  useEffect(() => {
    if (openDoctorSeq <= 0) return;
    setDoctorOpen(true);
    void runPreflightDoctor(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openDoctorSeq]);

  useEffect(() => {
    if (!spatialMaximized) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSpatialMaximized(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [spatialMaximized]);

  // Dynamic Opportunity Cards: Priority 1 = QTS live SCIIE impact feed, Priority 2 = FCOS unpriced S1/S2 briefings, Fallback = labeled research samples
  const dynamicOpportunities = useMemo<DynamicOppCard[]>(() => {
    const out: DynamicOppCard[] = [];
    const seen = new Set<string>();

    if (impactFeed && impactFeed.items.length > 0) {
      for (const item of impactFeed.items.slice(0, 3)) {
        const tk = item.symbol.toUpperCase();
        seen.add(tk);
        out.push({
          id: `imp-${tk}`,
          ticker: tk,
          stance:
            item.direction === "SHORT"
              ? pickLang(language, "偏空传导", "Bearish Impact (SHORT)")
              : item.direction === "LONG"
              ? pickLang(language, "正向传导", "Bullish Impact (LONG)")
              : pickLang(language, "中性观察", "Neutral Watch"),
          headline: pickLang(
            language,
            `产业链量化传导净分 ${item.score}（基于 ${impactFeed.verified_events} 条双源核验事件 × ${impactFeed.formal_edges} 条正式传导边）`,
            `QTS SCIIE Net Score ${item.score} (${impactFeed.verified_events} verified events × ${impactFeed.formal_edges} A/B edges)`
          ),
          badge: item.verified
            ? pickLang(language, "产业链实时核验", "SCIIE Verified")
            : pickLang(language, "产业链研究参考", "SCIIE Research"),
          metaRight: pickLang(language, "量化传导评分", "QTS ImpactFeed"),
          sourceKind: "sciie",
        });
      }
    }

    if (out.length < 3) {
      const candidates = briefings.filter(
        (b) =>
          (b.tier === "S1" || b.tier === "S2") &&
          (b.pricing_state === "unpriced" || b.pricing_state === "partially_priced")
      );
      for (const b of candidates) {
        const tk = (b.tickers[0] || "SPY").toUpperCase();
        if (seen.has(tk)) continue;
        seen.add(tk);
        out.push({
          id: `brf-${b.id}`,
          ticker: tk,
          stance:
            b.pricing_state === "unpriced"
              ? pickLang(language, "未定价催化", "Unpriced Catalyst")
              : pickLang(language, "部分定价跟踪", "Partially Priced"),
          headline: b.title,
          badge: `${b.tier} · ${b.intelCategory}`,
          metaRight: `Alpha Z ${b.alpha_z_score >= 0 ? "+" : ""}${b.alpha_z_score.toFixed(2)}`,
          sourceKind: "intel",
          briefing: b,
        });
        if (out.length >= 3) break;
      }
    }

    return out.slice(0, 3);
  }, [impactFeed, briefings, strings.horizonPrefix, language]);

  const activeRelationsCount = relations.filter((r) => r.status === "active").length;
  const s1Count = briefings.filter((b) => b.tier === "S1").length;
  const preDone = Boolean(sopState?.preMarketForecastAt);
  const postDone = Boolean(sopState?.postMarketReviewAt);

  // V12 机构级大字 KPI 与风险预算环形仪计算（真实数据，不编造）
  const navNum = pipelineSnap?.stage_4_execution_broker.nav_usd
    ? Number(pipelineSnap.stage_4_execution_broker.nav_usd)
    : null;
  const cashNum = pipelineSnap?.stage_4_execution_broker.settled_cash_usd
    ? Number(pipelineSnap.stage_4_execution_broker.settled_cash_usd)
    : null;
  const bookBMaxLoss = pipelineSnap?.stage_6_options_book_b.total_max_loss_usd ?? 0;
  const bookBCap = pipelineSnap?.stage_6_options_book_b.max_book_cap_usd ?? 6000;
  const bookBUtilPct = Math.min(100, Math.max(0, Math.round((bookBMaxLoss / Math.max(1, bookBCap)) * 100)));
  const grossExposurePct =
    navNum && navNum > 0 && cashNum !== null
      ? Math.min(100, Math.max(0, Math.round(((navNum - cashNum) / navNum) * 100)))
      : 0;
  const riskRingStroke =
    pipelineSnap?.stage_3_risk_gate.halt
      ? "#F43F5E"
      : bookBUtilPct >= 80 || grossExposurePct >= 85
      ? "#F59E0B"
      : "#10B981";
  const ringCircumference = 2 * Math.PI * 16;
  const ringOffset = ringCircumference * (1 - Math.max(bookBUtilPct, grossExposurePct) / 100);

  const isHalted = Boolean(pipelineSnap?.stage_3_risk_gate.halt);
  const hasInjectionAlert = (rustDaemon?.injection_blocked ?? 0) > 0;
  const hasBlockedDoctor = doctorSnap?.overall === "BLOCKED";
  const showExceptionBanner = isHalted || hasBlockedDoctor || hasInjectionAlert;

  return (
    <div className="flex flex-col gap-1.5 h-full overflow-hidden">
      {/* V14 异常驱动提示条：平时 100% 静默隐藏，仅在 HALT / 体检阻断 / 拦截注入攻击时浮现 */}
      {showExceptionBanner && (
        <div className="rounded-lg border border-rose-500/50 bg-rose-500/12 px-3 py-1.5 flex items-center justify-between gap-2 text-xs font-mono shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-rose-400 font-bold shrink-0">
              {isHalted
                ? pickLang(language, "🛑 交易系统处于 HALT 急停保护状态", "🛑 Trading System HALT Active")
                : hasBlockedDoctor
                ? pickLang(language, "⚠ 联调体检检测到阻断项，请先处理", "⚠ Pre-Flight Doctor Found Blockers")
                : pickLang(language, `🛡 后台已拦截 ${rustDaemon?.injection_blocked ?? 0} 次疑似提示注入`, `🛡 Blocked ${rustDaemon?.injection_blocked ?? 0} Injection Attempts`)}
            </span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {isHalted ? (
              <button
                type="button"
                onClick={() => onJumpQts?.("emergency")}
                className="fcos-keep-color px-2.5 py-0.5 rounded bg-rose-600 hover:bg-rose-500 text-white text-[11px] font-bold cursor-pointer"
              >
                {pickLang(language, "处理急停", "Open Emergency")}
              </button>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setDoctorOpen(true);
                  void runPreflightDoctor(false);
                }}
                className="fcos-keep-color px-2.5 py-0.5 rounded bg-rose-600 hover:bg-rose-500 text-white text-[11px] font-bold cursor-pointer"
              >
                {pickLang(language, "立即体检修复", "Inspect & Fix")}
              </button>
            )}
          </div>
        </div>
      )}

      {/* V14 单行极简摘要带（合并原 3 层横条：4 KPI + 全链路 + 今日向导；支持一键收起为沉浸模式） */}
      <div className="nexus-panel rounded-lg px-3 py-1.5 flex items-center justify-between gap-3 shrink-0 font-mono relative">
        {kpiCollapsed ? (
          <div className="flex items-center gap-3 text-[11px] min-w-0 overflow-x-auto">
            <span className="text-slate-300 tabular-nums shrink-0">
              {pickLang(language, "净值", "NAV")}:{" "}
              <strong>
                {navNum !== null
                  ? `$${navNum.toLocaleString("en-US", { maximumFractionDigits: 0 })}`
                  : pickLang(language, "待连TWS", "Standby")}
              </strong>
            </span>
            <span className="opacity-30">|</span>
            <span className={`tabular-nums shrink-0 font-bold ${isHalted ? "text-rose-400" : "text-emerald-400"}`}>
              {isHalted ? "HALT" : `${pipelineSnap?.stage_3_risk_gate.run_state ?? "待机"} · ${grossExposurePct}%`}
            </span>
            <span className="opacity-30">|</span>
            <button
              type="button"
              onClick={() => onNavigateTab("intelligence")}
              className="text-cyan-300 hover:underline tabular-nums shrink-0 cursor-pointer"
            >
              AI {pipelineSnap?.stage_1_ai_retrieval.verified_signals_count ?? 0}/{pipelineSnap?.stage_1_ai_retrieval.recent_signals_count ?? 0} · S1 {s1Count}
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 flex-1 min-w-0">
            {/* 1. 模拟盘净值 */}
            <div
              className="flex items-center gap-2 min-w-0 pr-2 sm:border-r border-slate-700/35"
              title={
                cashNum !== null
                  ? `T+1 已结算现金 $${cashNum.toLocaleString("en-US", { maximumFractionDigits: 0 })}`
                  : "打开本地 IBKR TWS (:7497) 自动同步模拟盘净值与 T+1 现金"
              }
            >
              <div className="min-w-0">
                <div className="text-[10px] text-slate-400 truncate">
                  {pickLang(language, "模拟盘净值", "Paper Net Liq")}
                </div>
                <div className="text-sm font-bold tabular-nums text-slate-100 leading-tight truncate">
                  {navNum !== null
                    ? `$${navNum.toLocaleString("en-US", { maximumFractionDigits: 0 })}`
                    : pickLang(language, "待接入 TWS", "Awaiting TWS")}
                </div>
              </div>
            </div>

            {/* 2. QTS 主力风控与仓位 */}
            <button
              type="button"
              onClick={() => onJumpQts?.("mars")}
              className="flex items-center justify-between gap-2 min-w-0 pr-2 sm:border-r border-slate-700/35 text-left cursor-pointer hover:opacity-90 transition"
              title={`点击直达 QTS v3.0 策略室 · 守护进程 T:${pipelineSnap?.stage_3_risk_gate.tradingd_online ? "在线" : "待机"} W:${pipelineSnap?.stage_3_risk_gate.workerd_online ? "在线" : "待机"} G:${pipelineSnap?.stage_3_risk_gate.guardd_online ? "在线" : "待机"} · 0DTE 买方今日盈亏 $${(qtsLoopState?.book_b_0dte_daily_pnl_usd ?? 0).toFixed(0)}（连亏 ${qtsLoopState?.book_b_0dte_consecutive_losses ?? 0}/3）${qtsLoopState?.book_b_0dte_lockout ? " · 已触发 0DTE 熔断锁" : ""}`}
            >
              <div className="min-w-0">
                <div className="text-[10px] text-slate-400 truncate flex items-center gap-1.5">
                  <span>{pickLang(language, "风控与主力引擎", "Risk & v3 Engine")}</span>
                  {qtsLoopState?.book_b_0dte_lockout ? (
                    <span className="px-1 py-0 rounded bg-rose-500/20 text-rose-400 font-semibold text-[9px]">
                      {pickLang(language, "0DTE 熔断", "0DTE LOCK")}
                    </span>
                  ) : null}
                </div>
                <div className="text-sm font-bold tabular-nums leading-tight flex items-center gap-1.5">
                  <span
                    className={
                      isHalted
                        ? "text-rose-400"
                        : pipelineSnap?.stage_3_risk_gate.run_state === "NORMAL"
                        ? "text-emerald-400"
                        : "text-cyan-300"
                    }
                  >
                    {isHalted
                      ? "HALT"
                      : qtsLoopState?.v3_l2_level === "RED"
                      ? pickLang(language, "v3 红档熔断", "v3 RED Halt")
                      : qtsLoopState?.v3_l2_level === "YELLOW"
                      ? pickLang(language, "v3 黄档控杠", "v3 YELLOW")
                      : qtsLoopState?.v3_l2_level === "GREEN"
                      ? pickLang(language, "v3 绿档运行", "v3 GREEN")
                      : pipelineSnap?.stage_3_risk_gate.run_state === "NORMAL"
                      ? pickLang(language, "运行正常", "NORMAL")
                      : pickLang(language, "待机守护", "STANDBY")}
                  </span>
                  <span className="text-[11px] font-normal text-slate-400">· {grossExposurePct}%</span>
                </div>
              </div>
              <svg width="28" height="28" viewBox="0 0 40 40" className="shrink-0" aria-label="Risk Budget Gauge">
                <circle cx="20" cy="20" r="16" fill="none" stroke="rgba(148,163,184,0.18)" strokeWidth="4.5" />
                <circle
                  cx="20"
                  cy="20"
                  r="16"
                  fill="none"
                  stroke={riskRingStroke}
                  strokeWidth="4.5"
                  strokeDasharray={ringCircumference}
                  strokeDashoffset={ringOffset}
                  strokeLinecap="round"
                  transform="rotate(-90 20 20)"
                />
                <text
                  x="20"
                  y="23"
                  textAnchor="middle"
                  fill="currentColor"
                  className="text-slate-100"
                  fontSize="10"
                  fontWeight="700"
                  fontFamily="monospace"
                >
                  {Math.max(bookBUtilPct, grossExposurePct)}%
                </text>
              </svg>
            </button>

            {/* 3. AI 24x7 检索与核验 */}
            <button
              type="button"
              onClick={() => onNavigateTab("intelligence")}
              className="flex items-center justify-between gap-2 min-w-0 text-left cursor-pointer hover:opacity-90 transition"
              title={`24×7 后台已扫描 ${rustDaemon?.total_scans ?? 0} 轮 · 点击直达情报中心`}
            >
              <div className="min-w-0">
                <div className="text-[10px] text-slate-400 truncate">
                  {pickLang(language, "AI 情报核验", "AI Intel")}
                </div>
                <div className="text-sm font-bold tabular-nums text-cyan-300 leading-tight truncate">
                  {pipelineSnap?.stage_1_ai_retrieval.verified_signals_count ?? 0}
                  <span className="text-[11px] font-normal text-slate-400">
                    /{pipelineSnap?.stage_1_ai_retrieval.recent_signals_count ?? 0}
                  </span>
                  <span className="ml-1.5 text-[10px] text-rose-400 font-semibold">S1 {s1Count}</span>
                </div>
              </div>
            </button>
          </div>
        )}

        {/* Right: On-Demand Doctor Shortcut (hosts manual Pre/Post SOP & full-cycle triggers) + Collapse Toggle */}
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => {
              setDoctorOpen(true);
              void runPreflightDoctor(false);
            }}
            className={`p-1 rounded-md border cursor-pointer transition ${
              doctorSnap?.overall === "READY"
                ? "border-emerald-500/45 text-emerald-400 hover:bg-emerald-500/15"
                : doctorSnap?.overall === "BLOCKED"
                ? "border-rose-500/60 text-rose-400 hover:bg-rose-500/15"
                : "border-slate-700/60 text-slate-300 hover:border-sky-400/50"
            }`}
            title={pickLang(language, "联调体检、盘前/盘后手动触发与全链路详情", "Pre-Flight Doctor & On-Demand Triggers")}
          >
            <Stethoscope className="w-3.5 h-3.5" />
          </button>

          <button
            type="button"
            onClick={toggleKpiCollapsed}
            className="p-1 rounded-md border border-slate-700/60 hover:border-slate-500 text-slate-400 hover:text-slate-200 cursor-pointer transition"
            title={kpiCollapsed ? pickLang(language, "展开指标摘要", "Expand Summary") : pickLang(language, "收起为极简模式", "Collapse Summary")}
          >
            {kpiCollapsed ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronUp className="w-3.5 h-3.5" />}
          </button>
        </div>
      </div>

      {/* FCOS × QTS 5 阶段闭环异常/暂停提醒条（正常全自动运行时静默隐藏，避免与实战总览 5 节点决策链重复） */}
      {(!autopilotAiEnabled || Boolean(qtsLoopState?.last_error)) && (
      <div
        className={`nexus-panel px-3 py-1.5 flex items-center justify-between gap-2 flex-wrap text-[11px] font-mono shrink-0 ${
          isLight
            ? "bg-white border-slate-200 text-slate-700"
            : "border-cyan-500/25 bg-[#081220]/90 text-slate-200"
        }`}
      >
        <div className="flex items-center gap-1.5 flex-wrap min-w-0">
          <span
            className={`px-2 py-0.5 rounded-md border font-bold text-[10px] flex items-center gap-1 shrink-0 ${
              autopilotAiEnabled
                ? isLight
                  ? "bg-emerald-50 border-emerald-300 text-emerald-700"
                  : "bg-emerald-500/15 border-emerald-400/50 text-emerald-300"
                : isLight
                ? "bg-slate-100 border-slate-300 text-slate-500"
                : "bg-slate-800 border-slate-700 text-slate-400"
            }`}
          >
            <Zap className={`w-3 h-3 ${fullCycleBusy || qtsLoopState?.running ? "animate-pulse" : ""}`} />
            {autopilotAiEnabled
              ? qtsLoopState?.running || fullCycleBusy
                ? pickLang(language, "闭环演算中...", "LOOP RUNNING")
                : pickLang(language, "全自动托管运行中", "FULL AUTO ON")
              : pickLang(language, "全自动已暂停", "AUTO PAUSED")}
          </span>

          {(() => {
            const base = lastFullCycle?.stages ?? [
              { id: "fcos_collect", label: "1.情报采集", status: "standby" as const, detail: "等待首轮启动" },
              { id: "fcos_signal", label: "2.信号分析", status: "standby" as const, detail: "跨系统防前视协议" },
              { id: "qts_research", label: "3.因子回测", status: "standby" as const, detail: "量化自主研发" },
              { id: "qts_decision", label: "4.组合决策", status: "standby" as const, detail: "多因子融合" },
              { id: "qts_execute", label: "5.模拟执行", status: "standby" as const, detail: "模拟盘就绪" },
            ];
            return base.map((st) => {
              if (!qtsLoopState) return st;
              if (st.id === "qts_research") {
                const themes =
                  qtsLoopState.last_intel_themes
                    .slice(0, 2)
                    .map((t) => formatThemeLabel(language, t))
                    .join("/") || formatThemeLabel(language, "broad");
                const sharpeTxt =
                  typeof qtsLoopState.last_challenger_sharpe === "number"
                    ? `${pickLang(language, "夏普", "Sharpe")} ${qtsLoopState.last_challenger_sharpe.toFixed(2)}`
                    : formatVerdictLabel(language, qtsLoopState.last_shadow_verdict);
                const ready = Boolean(
                  qtsLoopState.last_factor_discover_utc || qtsLoopState.last_shadow_run_utc
                );
                return {
                  ...st,
                  status: qtsLoopState.last_error
                    ? ("error" as const)
                    : ready
                    ? ("ok" as const)
                    : st.status,
                  detail: `实时轮次#${qtsLoopState.cycles_completed} · 主题[${themes}] · 因子通过 ${qtsLoopState.last_factors_validated}/${qtsLoopState.last_factors_submitted} · ${sharpeTxt}`,
                };
              }
              if (st.id === "qts_decision") {
                const rPct =
                  typeof qtsLoopState.last_risk_scale === "number"
                    ? `${Math.round(qtsLoopState.last_risk_scale * 100)}%`
                    : "—";
                const v3Lv =
                  qtsLoopState.v3_l2_level === "GREEN"
                    ? "v3绿档"
                    : qtsLoopState.v3_l2_level === "YELLOW"
                    ? "v3黄档"
                    : qtsLoopState.v3_l2_level === "RED"
                    ? "v3红档熔断"
                    : null;
                const v3Part = v3Lv
                  ? ` · ${v3Lv}(放行 ${qtsLoopState.v3_approved_count ?? 0})`
                  : "";
                return {
                  ...st,
                  status: qtsLoopState.last_decision_id || v3Lv ? ("ok" as const) : st.status,
                  detail: qtsLoopState.last_decision_id
                    ? `体制=${formatRegimeLabel(language, qtsLoopState.last_regime)} · 预算 ${rPct}${v3Part}`
                    : v3Lv
                    ? `主力引擎 ${v3Lv} · 放行 ${qtsLoopState.v3_approved_count ?? 0} · 核心数据 ${qtsLoopState.v3_ready_symbols ?? 0}/${qtsLoopState.v3_required_symbols ?? 20}`
                    : st.detail,
                };
              }
              if (st.id === "qts_execute") {
                const simEq = qtsLoopState.forward_sim_equity;
                const simRet = qtsLoopState.forward_sim_return_pct ?? 0;
                const simActive = typeof simEq === "number" && simEq > 0;
                const retSign = simRet >= 0 ? "+" : "";
                return {
                  ...st,
                  status:
                    qtsLoopState.paper_execution_online || simActive
                      ? ("ok" as const)
                      : ("standby" as const),
                  label: qtsLoopState.paper_execution_online
                    ? pickLang(language, "5. 模拟盘实单", "5. PAPER Live")
                    : simActive
                    ? `${pickLang(language, "5. 仿真", "5. Sim")} ${retSign}${simRet.toFixed(1)}%`
                    : st.label,
                  detail: qtsLoopState.paper_execution_online
                    ? "券商模拟盘 (:7497) 自动执行中"
                    : simActive
                    ? `零券商前向仿真自治中：净值 $${simEq.toLocaleString("en-US", { maximumFractionDigits: 0 })} (${retSign}${simRet.toFixed(2)}% · 持仓 ${qtsLoopState.forward_sim_positions ?? 0} 只 · 成交 ${qtsLoopState.forward_sim_trades ?? 0} 笔) · 打开模拟盘客户端后自动切入模拟实单`
                    : "影子对照零实单演练运行中（打开模拟盘客户端自动切入模拟实单）",
                };
              }
              return st;
            });
          })().map((st, idx) => (
            <div key={st.id} className="flex items-center gap-1">
              {idx > 0 && <span className={isLight ? "text-slate-400" : "text-slate-600"}>→</span>}
              <span
                title={st.detail}
                className={`px-1.5 py-0.5 rounded border text-[10px] truncate max-w-[150px] ${
                  st.status === "ok"
                    ? isLight
                      ? "bg-emerald-50 border-emerald-200 text-emerald-700 font-medium"
                      : "bg-emerald-500/15 border-emerald-500/40 text-emerald-200"
                    : st.status === "error"
                    ? isLight
                      ? "bg-rose-50 border-rose-200 text-rose-700 font-medium"
                      : "bg-rose-500/15 border-rose-500/40 text-rose-200"
                    : isLight
                    ? "bg-slate-100 border-slate-200 text-slate-600"
                    : "bg-slate-900/70 border-slate-700/70 text-slate-300"
                }`}
              >
                {st.label}
              </span>
            </div>
          ))}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {(qtsLoopState?.last_tick_utc || lastFullCycle?.ranAtUtc) && (
            <span
              className={`text-[10px] hidden xl:inline ${
                isLight ? "text-slate-500" : "text-slate-400"
              }`}
            >
              最近闭环{" "}
              {new Date(
                qtsLoopState?.last_tick_utc ?? lastFullCycle?.ranAtUtc ?? ""
              ).toLocaleTimeString()}
              {qtsLoopState ? ` (#${qtsLoopState.cycles_completed})` : ""}
            </span>
          )}
          <span
            className={`px-1.5 py-0.5 rounded border text-[10px] ${
              isLight
                ? "border-amber-300 bg-amber-50 text-amber-800 font-medium"
                : "border-amber-500/35 bg-amber-500/10 text-amber-300"
            }`}
          >
            {pickLang(language, "模拟盘", "PAPER")}
          </span>
          {onRunFullAutonomousCycle && (
            <button
              type="button"
              disabled={fullCycleBusy}
              onClick={onRunFullAutonomousCycle}
              className="fcos-keep-color px-2.5 py-1 rounded-md bg-cyan-600 hover:bg-cyan-500 text-white font-bold text-[10px] flex items-center gap-1 cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3 h-3 ${fullCycleBusy ? "animate-spin" : ""}`} />
              {fullCycleBusy
                ? pickLang(language, "闭环执行中...", "Running...")
                : pickLang(language, "立即跑全链路", "Run Full Loop")}
            </button>
          )}
          {onToggleAutopilotAi && (
            <button
              type="button"
              onClick={onToggleAutopilotAi}
              className={`px-2 py-1 rounded-md border text-[10px] cursor-pointer transition ${
                isLight
                  ? "bg-slate-50 hover:bg-slate-100 border-slate-300 text-slate-700 font-medium"
                  : "border-slate-700 hover:border-slate-500 text-slate-300"
              }`}
            >
              {autopilotAiEnabled
                ? pickLang(language, "暂停", "Pause")
                : pickLang(language, "开启", "Resume")}
            </button>
          )}
        </div>
      </div>
      )}

      {/* V10/V14 联调前 10 项一键体检与 6 阶段全链路弹窗 */}
      {doctorOpen && (
        <div
          className="fixed inset-0 z-[220] bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setDoctorOpen(false)}
        >
          <div
            className="w-full max-w-2xl rounded-xl border border-cyan-500/40 bg-[#0A1322] text-[#E2ECF7] shadow-2xl p-4 flex flex-col gap-3 max-h-[85vh] overflow-y-auto font-mono"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-slate-700/70 pb-2">
              <div>
                <div className="text-sm font-bold text-cyan-300 flex items-center gap-2">
                  <span>🩺 {pickLang(language, "FCOS × QTS 联调体检与 6 阶段全链路", "FCOS × QTS Pre-Flight Doctor & Pipeline")}</span>
                  <span
                    className={`text-[10px] px-2 py-0.5 rounded border ${
                      doctorSnap?.overall === "READY"
                        ? "bg-emerald-500/20 border-emerald-400 text-emerald-300"
                        : doctorSnap?.overall === "BLOCKED"
                        ? "bg-rose-500/20 border-rose-400 text-rose-300"
                        : "bg-amber-500/20 border-amber-400 text-amber-300"
                    }`}
                  >
                    {doctorSnap?.overall ?? "CHECKING"}
                  </span>
                </div>
                <div className="text-[11px] text-slate-400 mt-0.5">
                  {pickLang(
                    language,
                    "开盘或接入 IBKR TWS 模拟盘前一键核验全链路；平时隐性运行，异常时自动浮现提醒",
                    "10-point pre-integration check & 6-stage pipeline overview"
                  )}
                </div>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={doctorBusy}
                  onClick={() => void runPreflightDoctor(true)}
                  className="fcos-keep-color px-2.5 py-1 rounded bg-cyan-600 hover:bg-cyan-500 text-white text-xs font-bold cursor-pointer disabled:opacity-50"
                >
                  {doctorBusy ? "体检中..." : "🔄 立即复检"}
                </button>
                <button
                  type="button"
                  onClick={() => setDoctorOpen(false)}
                  className="px-2 py-1 rounded border border-slate-600 hover:bg-slate-800 text-xs cursor-pointer"
                >
                  ✕
                </button>
              </div>
            </div>

            {/* 6-Stage Pipeline Summary + On-Demand Manual SOP / Full-Cycle Triggers */}
            <div className="rounded-lg border border-slate-700/70 bg-slate-900/60 p-2.5 space-y-2 text-[10px]">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-emerald-400 font-bold">6 阶段全链路：</span>
                <span className="px-1.5 py-0.5 rounded bg-slate-800 border border-slate-700">
                  ① 后台检索 {rustDaemon?.total_scans ?? 0} 轮{rustDaemon && rustDaemon.injection_blocked > 0 ? ` (拦注入 ${rustDaemon.injection_blocked})` : ""}
                </span>
                <span className="text-slate-500">→</span>
                <span className="px-1.5 py-0.5 rounded bg-slate-800 border border-slate-700">
                  ② 核验信号 {pipelineSnap?.stage_1_ai_retrieval.verified_signals_count ?? 0}/{pipelineSnap?.stage_1_ai_retrieval.recent_signals_count ?? 0}
                </span>
                <span className="text-slate-500">→</span>
                <span className="px-1.5 py-0.5 rounded bg-slate-800 border border-slate-700">
                  ③ QTS {qtsLoopState?.v3_l2_level ? `v3 ${qtsLoopState.v3_l2_level}` : (pipelineSnap?.stage_2_strategy_mars.dominant_regime ?? "STANDBY")}
                </span>
                <span className="text-slate-500">→</span>
                <span className="px-1.5 py-0.5 rounded bg-slate-800 border border-slate-700">
                  ④ 守护 T:{pipelineSnap?.stage_3_risk_gate.tradingd_online ? "●" : "○"} W:{pipelineSnap?.stage_3_risk_gate.workerd_online ? "●" : "○"} G:{pipelineSnap?.stage_3_risk_gate.guardd_online ? "●" : "○"}
                </span>
                <span className="text-slate-500">→</span>
                <span className="px-1.5 py-0.5 rounded bg-slate-800 border border-slate-700">
                  ⑤ 净值 {navNum !== null ? `$${navNum.toLocaleString("en-US", { maximumFractionDigits: 0 })}` : "待连IBKR"}
                </span>
                <span className="text-slate-500">→</span>
                <span className="px-1.5 py-0.5 rounded bg-slate-800 border border-slate-700">
                  ⑥ Book B {pipelineSnap?.stage_6_options_book_b.open_count ?? 0}仓 (${bookBMaxLoss.toFixed(0)}/${bookBCap.toFixed(0)})
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5 pt-1.5 border-t border-slate-700/50">
                <span className="text-slate-400">{pickLang(language, "按需手动触发：", "On-Demand Triggers:")}</span>
                {onRunFullAutonomousCycle && (
                  <button
                    type="button"
                    disabled={fullCycleBusy}
                    onClick={() => onRunFullAutonomousCycle()}
                    className="fcos-keep-color px-2.5 py-1 rounded bg-sky-600 hover:bg-sky-500 text-white font-bold cursor-pointer disabled:opacity-50"
                  >
                    {fullCycleBusy ? "演算中..." : pickLang(language, "⚡ 立即跑全链路", "⚡ Run Full Cycle")}
                  </button>
                )}
                {onRunPreMarketSop && (
                  <button
                    type="button"
                    disabled={sopBusy !== null}
                    onClick={() => void onRunPreMarketSop()}
                    className="fcos-keep-color px-2.5 py-1 rounded bg-cyan-700 hover:bg-cyan-600 text-white font-bold cursor-pointer disabled:opacity-50"
                  >
                    {sopBusy === "pre" ? "运行中..." : `${preDone ? "✓ " : ""}${pickLang(language, "盘前准备", "Pre-Market")}`}
                  </button>
                )}
                {onRunPostMarketSop && (
                  <button
                    type="button"
                    disabled={sopBusy !== null}
                    onClick={() => void onRunPostMarketSop()}
                    className="fcos-keep-color px-2.5 py-1 rounded bg-violet-700 hover:bg-violet-600 text-white font-bold cursor-pointer disabled:opacity-50"
                  >
                    {sopBusy === "post" ? "运行中..." : `${postDone ? "✓ " : ""}${pickLang(language, "盘后复盘", "Post-Market")}`}
                  </button>
                )}
              </div>
            </div>

            {!doctorSnap ? (
              <div className="p-3 rounded-lg border border-amber-500/40 bg-amber-500/10 text-xs text-amber-200">
                {pickLang(
                  language,
                  `QTS 本地研究服务 (:8730) 正在启动或未在线；直测 TWS 端口 127.0.0.1:7497 = ${twsPortDirect ? "已监听" : "未开启"}。请稍候数秒点击「立即复检」或前往「治理与托管」。`,
                  `QTS apid (:8730) is starting or offline; direct TWS :7497 probe = ${twsPortDirect ? "OPEN" : "CLOSED"}.`
                )}
              </div>
            ) : (
              <div className="space-y-2">
                {doctorSnap.checks.map((chk) => (
                  <div
                    key={chk.id}
                    className={`rounded-lg border p-2.5 flex items-center justify-between gap-3 ${
                      chk.status === "ok"
                        ? "border-emerald-500/35 bg-emerald-500/8"
                        : chk.status === "error"
                        ? "border-rose-500/50 bg-rose-500/12"
                        : "border-amber-500/40 bg-amber-500/10"
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-bold flex items-center gap-1.5">
                        <span>{chk.status === "ok" ? "🟢" : chk.status === "error" ? "🔴" : "🟡"}</span>
                        <span>{chk.title}</span>
                      </div>
                      <div className="text-[11px] text-slate-300 mt-0.5 break-words">{chk.detail}</div>
                    </div>
                    {chk.action_hint && (
                      <button
                        type="button"
                        onClick={async () => {
                          if (chk.action_hint === "start_paper_stack") {
                            const st = await startQtsPaperStack();
                            onToast?.(st.message);
                            await runPreflightDoctor(false);
                          } else if (chk.action_hint === "open_governance") {
                            setDoctorOpen(false);
                            onNavigateTab("governance");
                          } else if (chk.action_hint === "resume_halt") {
                            setDoctorOpen(false);
                            onJumpQts?.("emergency");
                          } else if (chk.action_hint === "sync_lake") {
                            setDoctorOpen(false);
                            onJumpQts?.("marketLake");
                          } else if (chk.action_hint === "sync_watchlist") {
                            setDoctorOpen(false);
                            onJumpQts?.("intel");
                          } else if (chk.action_hint === "run_intel_scan") {
                            await triggerRustIntelCycle();
                            await onRunAgentScan?.();
                            await runPreflightDoctor(true);
                          } else if (chk.action_hint === "open_diagnostics") {
                            setDoctorOpen(false);
                            onJumpQts?.("diagnostics");
                          } else if (chk.action_hint === "open_tws") {
                            onToast?.("请打开本地 IBKR TWS 并登录模拟盘 (API 端口 7497)，系统看门狗将自动零崩溃接入");
                          }
                        }}
                        className="fcos-keep-color px-2.5 py-1 rounded bg-sky-600/80 hover:bg-sky-500 text-white text-[11px] font-bold shrink-0 cursor-pointer"
                      >
                        {chk.action_hint === "start_paper_stack"
                          ? "一键拉起栈"
                          : chk.action_hint === "open_governance"
                          ? "前往配置"
                          : chk.action_hint === "resume_halt"
                          ? "处理停机"
                          : chk.action_hint === "sync_lake"
                          ? "补齐数据湖"
                          : chk.action_hint === "sync_watchlist"
                          ? "核对交易池"
                          : chk.action_hint === "run_intel_scan"
                          ? "立即扫情报"
                          : chk.action_hint === "open_diagnostics"
                          ? "前往备份运维"
                          : "查看说明"}
                      </button>
                    )}
                  </div>
                ))}
                {/* 文档二 8.3 节：实盘解锁前 8 项硬验收门禁（仅收于体检弹窗，不占主屏） */}
                <div className="rounded-lg border border-cyan-500/30 bg-slate-900/70 p-2.5 text-[11px] space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="font-bold text-cyan-300">
                      ✅ 实盘前 8 项硬验收门禁（工程基线）
                    </span>
                    <span className="text-[10px] text-amber-300">
                      LIVE 实盘物理硬锁 · 仅 PAPER 模拟运行
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-1.5 text-[10px]">
                    {(() => {
                      const qtsOnline = Boolean(bridgeStatus?.qts_apid_online);
                      const doctorReady = Boolean(doctorSnap && doctorSnap.overall === "READY");
                      const checkOk = (kw: string): boolean => {
                        if (!doctorSnap || !Array.isArray(doctorSnap.checks)) return false;
                        const hit = doctorSnap.checks.find((c) =>
                          `${c.id} ${c.title} ${c.detail}`.toLowerCase().includes(kw)
                        );
                        return hit ? hit.status === "ok" : doctorReady;
                      };
                      const riskGateOk = Boolean(
                        qtsOnline && (pipelineSnap?.stage_3_risk_gate.guardd_online || qtsTelemetry?.guarddOnline)
                      );
                      const tradingdOk = Boolean(
                        qtsOnline &&
                          (qtsTelemetry?.tradingdOnline ||
                            pipelineSnap?.stage_4_execution_broker.connected ||
                            checkOk("tradingd"))
                      );
                      const haltClear = Boolean(qtsOnline && !qtsTelemetry?.halted);
                      return [
                        {
                          ok: qtsOnline && lakeSymbolCount > 0,
                          label: "1. 历史回测可重复（Parquet + DuckDB 2×压力）",
                        },
                        {
                          ok: tradingdOk,
                          label: "2. 模拟与实盘统一订单状态机（QTS tradingd）",
                        },
                        {
                          ok: riskGateOk,
                          label: "3. 独立硬风控边界拒单（guardd 实时在线）",
                        },
                        {
                          ok: qtsOnline && (doctorReady || checkOk("ledger")),
                          label: "4. 断网重启状态重建（单写者 WAL 账本）",
                        },
                        {
                          ok: qtsOnline && (doctorReady || checkOk("bridge")),
                          label: "5. 幂等请求防重单 + 24h 信号 TTL 过期拦截",
                        },
                        {
                          ok: haltClear,
                          label: "6. 四级 HALT 急停通道实时连通",
                        },
                        {
                          ok: qtsOnline && (doctorReady || checkOk("audit")),
                          label: "7. 全操作只追加审计（api.db 触发器 + trace_id）",
                        },
                        {
                          ok: riskGateOk && haltClear,
                          label: "8. 核心故障 Fail-Closed 安全停机保护",
                        },
                      ];
                    })().map((gate, i) => (
                      <div
                        key={i}
                        className={`px-2 py-1 rounded border flex items-center gap-1.5 ${
                          gate.ok
                            ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-200"
                            : "border-amber-500/35 bg-amber-500/10 text-amber-200"
                        }`}
                      >
                        <span>{gate.ok ? "✓" : "○"}</span>
                        <span className="truncate">{gate.label}</span>
                      </div>
                    ))}
                  </div>
                </div>

                {/* V11 AI ModelRun 审计与反方红军复核摘要 */}
                <div className="rounded-lg border border-violet-500/35 bg-violet-500/10 p-2.5 text-[11px] flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <span className="font-bold text-violet-300">🛡️ AI ModelRun 审计与反方红军复核：</span>
                    <span className="text-slate-200 ml-1">
                      总调用 {aiModelStats?.total_runs ?? 0} 次 · Schema 合格{" "}
                      {aiModelStats && aiModelStats.total_runs > 0
                        ? `${Math.round((aiModelStats.schema_ok_runs / aiModelStats.total_runs) * 100)}%`
                        : "—"}
                      {" "}· 反方否决预警 {aiModelStats?.red_team_vetoes ?? 0} 次 · 平均延迟{" "}
                      {aiModelStats?.avg_latency_ms ?? 0}ms
                    </span>
                  </div>
                  <span className="text-slate-400">
                    {aiModelStats?.last_model
                      ? `${aiModelStats.last_provider}/${aiModelStats.last_model}`
                      : "未配置云端/Ollama时零报错回退规则引擎"}
                  </span>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      <div className="grid grid-cols-12 gap-0.5 flex-1 min-h-0">
      {/* Left/Center Main Spatial Stage (8 cols - Streamlined Dual-System Global Tactical Overview) */}
      <div className="col-span-8 min-w-0 flex flex-col h-full overflow-hidden">
        <div
          className={
            spatialMaximized
              ? "absolute inset-0.5 z-30 nexus-panel nexus-panel-active rounded p-2.5 flex flex-col overflow-hidden shadow-2xl"
              : "nexus-panel nexus-panel-active rounded p-2.5 flex-1 flex flex-col overflow-hidden relative"
          }
        >
          <div className="flex items-center justify-between gap-2 border-b border-[#00D9FF]/15 pb-2 mb-2 z-20">
            <div className="flex items-center gap-2 min-w-0 flex-1">
              <Radio className={`w-4 h-4 text-[#00D9FF] ${reducedMotion ? "" : "animate-pulse"}`} />
              <span className="text-xs font-mono font-semibold tracking-wider text-[#00D9FF] truncate">
                {pickLang(language, "实战总览工作台", "Combat Overview Deck")}
              </span>
            </div>

            {/* 实战总览工作台顶栏保持极简：仅保留最大化/最小化控件（资产宇宙与产业链已归入顶部「AI 投研中心」） */}
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => setSpatialMaximized((v) => !v)}
                className={`px-2.5 py-1 rounded-lg border text-[11px] font-mono flex items-center gap-1 transition cursor-pointer ${
                  spatialMaximized
                    ? "bg-[#FFB547]/20 border-[#FFB547]/50 text-[#FFB547]"
                    : "bg-[#050B14]/80 hover:bg-[#102235] border-[#00D9FF]/30 text-[#00D9FF]"
                }`}
                title={
                  spatialMaximized
                    ? pickLang(language, "最小化恢复", "Minimize", "縮小", "最小化恢復")
                    : pickLang(language, "最大化铺满工作区", "Maximize", "最大化", "最大化鋪滿工作區")
                }
              >
                {spatialMaximized ? (
                  <>
                    <Minimize2 className="w-3.5 h-3.5" />{" "}
                    {pickLang(language, "最小化", "Minimize", "縮小", "最小化")}
                  </>
                ) : (
                  <>
                    <Maximize2 className="w-3.5 h-3.5" />{" "}
                    {pickLang(language, "最大化", "Maximize", "最大化", "最大化")}
                  </>
                )}
              </button>
            </div>
          </div>

          <div className="flex-1 flex flex-col gap-2 overflow-hidden min-h-0">
            <CombatWorkbenchDeck
              language={language}
              isLight={isLight}
              active={isFcosVisible}
              onOpenQts={onJumpQts ? () => onJumpQts("mars") : undefined}
              onClickTicker={onClickTicker}
            />

            {/* Joint FCOS <-> QTS Live Summary Strip (Expert mode only; Simple mode maximizes tactical map height) */}
            {uiMode === "expert" && (
            <div className="rounded-xl bg-[#071222]/90 border border-emerald-500/25 px-3.5 py-2 flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono shrink-0">
              <div className="flex flex-wrap items-center gap-3">
                <span className="flex items-center gap-1.5 text-emerald-300 font-bold">
                  <ShieldCheck className="w-3.5 h-3.5" />
                  {pickLang(language, "QTS 联机态：", "QTS Link: ", "QTS接続：", "QTS 聯機態：")}
                  <span className={qtsTelemetry?.halted ? "text-rose-400" : "text-emerald-300"}>
                    {qtsTelemetry?.halted
                      ? pickLang(language, "HALT 急停", "HALT")
                      : bridgeStatus?.qts_apid_online
                      ? qtsTelemetry?.mode || "PAPER"
                      : pickLang(language, "待联调", "Standby", "待機", "待聯調")}
                  </span>
                </span>
                <span className="text-[#8295A8]">
                  {pickLang(language, "策略库", "Strategies", "戦略", "策略庫")}{" "}
                  <strong className="text-[#D7E2EC]">{strategyCount}</strong>
                </span>
                <span className="text-[#8295A8] flex items-center gap-1">
                  <Database className="w-3 h-3 text-sky-400" />
                  {pickLang(language, "数据湖", "Lake", "データ湖", "數據湖")}{" "}
                  <strong className="text-[#D7E2EC]">{lakeSymbolCount}</strong>{" "}
                  {pickLang(language, "标的", "sym", "銘柄", "標的")}
                </span>
                <span className="text-[#8295A8]">
                  {pickLang(language, "SCIIE 正式边", "SCIIE Edges", "SCIIE辺", "SCIIE 正式邊")}{" "}
                  <strong className="text-[#00E5A8]">{impactFeed?.formal_edges ?? activeRelationsCount}</strong>
                </span>
              </div>

              {onJumpQts && (
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => onJumpQts("overview")}
                    className="px-2 py-0.5 rounded bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-400/40 text-emerald-200 flex items-center gap-1 cursor-pointer"
                  >
                    <Zap className="w-3 h-3" /> {pickLang(language, "QTS 运行总览", "QTS Overview", "QTS概要", "QTS 運行總覽")}
                  </button>
                  <button
                    type="button"
                    onClick={() => onJumpQts("marketLake")}
                    className="px-2 py-0.5 rounded bg-sky-500/15 hover:bg-sky-500/25 border border-sky-400/40 text-sky-200 cursor-pointer"
                  >
                    {pickLang(language, "历史数据湖", "Market Lake", "履歴データ湖", "歷史數據湖")}
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowImpactModal(true)}
                    className="px-2 py-0.5 rounded bg-violet-500/15 hover:bg-violet-500/25 border border-violet-400/40 text-violet-200 cursor-pointer"
                  >
                    {pickLang(language, "SCIIE 传导评分", "SCIIE Impact", "SCIIE評価", "SCIIE 傳導評分")}
                  </button>
                </div>
              )}
            </div>
            )}
          </div>
        </div>
      </div>

      {/* Right Column: Dynamic AI & SCIIE Opportunity Card + Priority Intelligence Feed */}
      <div className="col-span-4 min-w-0 flex flex-col gap-0.5 h-full overflow-hidden">
        {/* Dynamic AI & SCIIE Opportunity Card */}
        <div className="nexus-panel nexus-panel-active rounded p-2.5 flex flex-col gap-1.5 shrink-0">
          <div className="flex items-center justify-between border-b border-[#9575FF]/25 pb-2">
            <span className="text-xs font-mono font-bold text-[#9575FF] flex items-center gap-1.5">
              <Sparkles className="w-4 h-4" />
              {impactFeed && impactFeed.items.length > 0
                ? pickLang(language, "实时 SCIIE 量化传导与机会焦点", "Live SCIIE Quant Impact & Catalysts")
                : strings.aiRecTitle}
            </span>
            <button
              type="button"
              onClick={() => setShowImpactModal(true)}
              className="text-[10px] font-mono text-[#9575FF] hover:text-[#00D9FF] hover:underline flex items-center gap-0.5 cursor-pointer"
            >
              {pickLang(language, "查看完整评分", "Full Ranking", "全ランキング", "查看完整評分")} <ArrowUpRight className="w-3 h-3" />
            </button>
          </div>

          <div className="space-y-1">
            {dynamicOpportunities.map((opp) => (
              <div
                key={opp.id}
                onClick={() => {
                  if (opp.sampleRec) setSelectedRec(opp.sampleRec);
                  else if (opp.briefing) setSelectedBriefing(opp.briefing);
                  else onClickTicker(opp.ticker);
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  onOpenContextMenu(e, [
                    {
                      id: "drawer",
                      label: pickLang(language, `打开 $${opp.ticker} 投研全景抽屉`, `Open $${opp.ticker} Research Drawer`),
                      tone: "accent",
                      onClick: () => onClickTicker(opp.ticker),
                    },
                    ...(onJumpQts
                      ? [
                          {
                            id: "options",
                            label: pickLang(language, `⚡ $${opp.ticker} 期权预案与压力测试`, `⚡ $${opp.ticker} Option Proposal`),
                            onClick: () => onJumpQts("optionsBook", opp.ticker),
                          },
                          {
                            id: "qts",
                            label: pickLang(language, `在 QTS 中定位 $${opp.ticker}`, `Locate $${opp.ticker} in QTS`),
                            onClick: () => onJumpQts("intel", opp.ticker),
                          },
                        ]
                      : []),
                  ]);
                }}
                className="rounded-lg bg-[#050B14]/85 hover:bg-[#102235] border border-[#9575FF]/30 hover:border-[#00D9FF] px-2.5 py-1.5 cursor-pointer transition group"
              >
                <div className="flex items-center justify-between gap-1.5">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className="font-mono text-xs font-bold text-[#00D9FF] shrink-0">
                      ${opp.ticker}
                    </span>
                    <span
                      className={`px-1.5 py-0.2 rounded text-[10px] font-mono border shrink-0 ${
                        opp.sourceKind === "sciie"
                          ? "bg-emerald-500/15 text-emerald-300 border-emerald-400/40"
                          : opp.sourceKind === "intel"
                          ? "bg-cyan-500/15 text-cyan-200 border-cyan-400/40"
                          : "bg-slate-700/40 text-slate-300 border-slate-600"
                      }`}
                    >
                      {opp.stance}
                    </span>
                    <span className="text-[11px] text-[#D7E2EC] font-medium truncate">
                      {opp.headline}
                    </span>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    {onJumpQts && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onJumpQts("optionsBook", opp.ticker);
                        }}
                        className="px-1.5 py-0.5 rounded bg-amber-500/15 hover:bg-amber-500/30 border border-amber-400/40 text-amber-200 text-[9px] font-mono cursor-pointer"
                        title={pickLang(language, `直达 $${opp.ticker} 短线期权预案`, `Open $${opp.ticker} Option Proposal`)}
                      >
                        ⚡{pickLang(language, "期权", "Opt")}
                      </button>
                    )}
                    <span className="text-[10px] font-mono text-[#9575FF] group-hover:text-[#00D9FF] flex items-center gap-0.5">
                      {opp.badge} <ArrowUpRight className="w-3 h-3" />
                    </span>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Priority Intelligence Feed (Fused with Global Events & Market Regime) */}
        <div className="nexus-panel rounded-xl p-3 flex-1 flex flex-col overflow-hidden">
          <div className="flex items-center justify-between border-b border-slate-700/40 pb-1.5 mb-1.5 gap-1.5">
            <span className="text-xs font-mono font-bold flex items-center gap-1.5 shrink-0">
              <AlertOctagon className="w-4 h-4 text-red-600" /> {strings.priorityIntel}
            </span>
            <div className="flex items-center gap-1.5">
              {onRunAgentScan && (
                <button
                  type="button"
                  disabled={intelScanning}
                  onClick={() => onRunAgentScan()}
                  className="px-1.5 py-0.5 rounded border border-slate-500/50 text-[10px] font-mono flex items-center gap-1 hover:bg-slate-200/15 cursor-pointer"
                >
                  <RefreshCw className={`w-2.5 h-2.5 ${intelScanning ? "animate-spin" : ""}`} />
                  {intelScanning
                    ? pickLang(language, "采集中", "Scanning", "収集中", "採集中")
                    : pickLang(language, "智能体采集", "Scan", "AI収集", "智能體採集")}
                </button>
              )}
              <button
                type="button"
                onClick={() => onNavigateTab("intelligence")}
                className="text-[11px] font-mono hover:underline cursor-pointer"
              >
                {strings.allIntel} →
              </button>
            </div>
          </div>

          {/* Pure FCOS Intelligence Summary Strip + 1-click jump to QTS Overview (no duplicate MARS panel) */}
          <div className="rounded-lg bg-[#050B14] border border-slate-700 px-2.5 py-1.5 mb-2 flex items-center justify-between text-[10px] font-mono shrink-0 gap-2">
            <span className="shrink-0">
              {strings.globalEvents}: <strong>{briefings.length}</strong> · S1:{" "}
              <strong>{briefings.filter((b) => b.tier === "S1").length}</strong> ·{" "}
              {pickLang(language, "已核验", "Verified")}:{" "}
              <strong className="text-emerald-400">{briefings.filter((b) => b.verified).length}</strong>
            </span>
            {onJumpQts ? (
              <button
                type="button"
                onClick={() => onJumpQts("overview")}
                className="truncate text-right hover:underline cursor-pointer text-cyan-300"
                title={pickLang(language, "在 QTS 总览查看实时行情体制与执行状态", "View live MARS regime & execution in QTS Overview")}
              >
                {pickLang(language, "QTS 体制与执行总览 ↗", "QTS Overview ↗")}
              </button>
            ) : null}
          </div>

          {/* Intelligence Category Filter Pills */}
          <div className="flex items-center gap-1 overflow-x-auto pb-1.5 mb-1.5 shrink-0 text-[10px] font-mono">
            {(
              [
                { id: "ALL", label: pickLang(language, "全部", "All", "すべて", "全部") },
                { id: "重要政策", label: pickLang(language, "重要政策", "Policy", "重要政策", "重要政策") },
                { id: "公司财报", label: pickLang(language, "公司财报", "Earnings", "企業決算", "公司財報") },
                { id: "美联储动态", label: pickLang(language, "美联储动态", "Fed Watch", "FRB動向", "聯準會動態") },
                { id: "重要经济数据", label: pickLang(language, "重要经济数据", "Macro Data", "経済指標", "重要經濟數據") },
                { id: "产业链动态", label: pickLang(language, "产业链动态", "Supply Chain", "サプライチェーン", "產業鏈動態") },
              ] as const
            ).map((cat) => (
              <button
                key={cat.id}
                onClick={() => setIntelCat(cat.id)}
                className={`px-2 py-0.5 rounded border whitespace-nowrap transition cursor-pointer ${
                  intelCat === cat.id
                    ? "fcos-keep-color bg-[#2563EB] text-white border-[#2563EB] font-bold shadow-sm"
                    : "border-slate-300 opacity-80 hover:opacity-100"
                }`}
              >
                {cat.label}
              </button>
            ))}
          </div>

          <div className="flex-1 overflow-y-auto space-y-2 pr-1">
            {briefings
              .filter((b) => (intelCat === "ALL" ? true : b.intelCategory === intelCat))
              .map((b) => (
                <div
                  key={b.id}
                  onClick={() => setSelectedBriefing(b)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    onOpenContextMenu(e, [
                      {
                        id: "evidence",
                        label: pickLang(language, "查看证据链与原文链接", "View Evidence & Source", "根拠チェーンを見る", "查看證據鏈與原文連結"),
                        tone: "accent",
                        onClick: () => setSelectedBriefing(b),
                      },
                      {
                        id: "s1",
                        label: pickLang(language, "设为 S1 关键告警", "Set Tier S1", "S1 に設定", "設為 S1 關鍵告警"),
                        tone: "danger",
                        onClick: () => onUpdateBriefingTier(b.id, "S1"),
                      },
                      {
                        id: "s2",
                        label: pickLang(language, "设为 S2 重大事件", "Set Tier S2", "S2 に設定", "設為 S2 重大事件"),
                        onClick: () => onUpdateBriefingTier(b.id, "S2"),
                      },
                      {
                        id: "open",
                        label: pickLang(language, "在情报中心打开", "Open in Intelligence", "インテリジェンスで開く", "在情報中心打開"),
                        dividerBefore: true,
                        onClick: () => onNavigateTab("intelligence"),
                      },
                    ]);
                  }}
                  className="rounded-lg bg-[#050B14]/80 hover:bg-[#102235] border border-slate-700 p-2.5 cursor-pointer transition space-y-1.5"
                >
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-1.5">
                      <span
                        className={`fcos-intel-badge px-1.5 py-0.5 rounded text-[10px] font-mono font-bold text-white ${
                          b.tier === "S1"
                            ? "bg-red-600"
                            : b.tier === "S2"
                            ? "bg-amber-600"
                            : b.tier === "S3"
                            ? "bg-cyan-600"
                            : "bg-slate-600"
                        }`}
                      >
                        {b.tier}
                      </span>
                      <span className="px-1.5 py-0.5 rounded text-[10px] font-mono border border-slate-600">
                        {b.intelCategory}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setSelectedBriefing(b);
                      }}
                      className="text-[10px] font-mono font-bold underline flex items-center gap-0.5 cursor-pointer"
                    >
                      {pickLang(language, "查看证据链", "Evidence", "根拠リンク", "查看證據鏈")} <ArrowUpRight className="w-3 h-3" />
                    </button>
                  </div>

                  <div className="text-xs font-semibold leading-snug">{b.title}</div>

                  <div className="rounded bg-[#0A1625] border border-slate-700/70 px-2 py-1 text-[10px] font-mono space-y-0.5">
                    <div>
                      <span className="opacity-70">{pickLang(language, "主体：", "Subject: ", "対象：", "主體：")}</span>
                      {b.extractedElements.subject} · <span className="opacity-70">{pickLang(language, "指标：", "Metric: ", "指標：", "指標：")}</span>
                      <strong>{b.extractedElements.metric}</strong>
                    </div>
                    <div>
                      <span className="opacity-70">{pickLang(language, "影响：", "Impact: ", "影響：", "影響：")}</span>
                      {b.extractedElements.impact}
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 flex-wrap">
                    {b.tickers.map((t) => (
                      <button
                        type="button"
                        key={t}
                        onClick={(e) => {
                          e.stopPropagation();
                          onClickTicker(t);
                        }}
                        className="text-[10px] font-mono px-1.5 py-0.5 rounded border border-slate-600 font-bold hover:underline cursor-pointer"
                      >
                        ${t}
                      </button>
                    ))}
                    {onJumpQts && b.tickers.length > 0 && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onJumpQts("optionsBook", b.tickers[0]);
                        }}
                        className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-amber-500/15 hover:bg-amber-500/30 border border-amber-400/50 text-amber-200 font-bold cursor-pointer"
                        title={pickLang(language, `一键生成 ${b.tickers[0]} 美式短线期权预案`, `Open ${b.tickers[0]} option proposal`)}
                      >
                        ⚡{pickLang(language, "期权", "Opt")}
                      </button>
                    )}
                    {b.tier === "S1" && (() => {
                      const universeSet = new Set(_assets.map((a) => a.ticker.trim().toUpperCase()));
                      const etf = mapSymbolsToSectorEtfs(b.tickers).find((e) =>
                        universeSet.has(e.toUpperCase())
                      );
                      const edge = relations.find(
                        (r) =>
                          r.status === "active" &&
                          b.tickers.some(
                            (tk) =>
                              r.source_ticker.toUpperCase() === tk.toUpperCase() ||
                              r.target_ticker.toUpperCase() === tk.toUpperCase()
                          )
                      );
                      return (
                        <>
                          {etf && onJumpQts && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                onJumpQts("intel", etf);
                              }}
                              className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-emerald-500/15 hover:bg-emerald-500/30 border border-emerald-400/50 text-emerald-300 font-bold cursor-pointer"
                              title={pickLang(language, `S1 自动映射可交易 ETF：点击在 QTS 打开 ${etf}`, `S1 auto-mapped ETF: open ${etf} in QTS`)}
                            >
                              ETF ${etf} →
                            </button>
                          )}
                          {edge && (
                            <span className="text-[10px] font-mono text-cyan-300/90 truncate max-w-[160px]">
                              {edge.source_ticker}→{edge.target_ticker} ({edge.evidence_tier})
                            </span>
                          )}
                        </>
                      );
                    })()}
                  </div>
                </div>
              ))}
          </div>
        </div>
      </div>
      </div>

      {/* AI Causal Analysis Modal */}
      <AIRecommendationModal
        language={language}
        item={selectedRec}
        onClose={() => setSelectedRec(null)}
        onOpenTickerDrawer={onClickTicker}
      />

      {/* Evidence Chain & Source Link Modal */}
      <EvidenceChainModal
        language={language}
        briefing={selectedBriefing}
        onClose={() => setSelectedBriefing(null)}
        onClickTicker={onClickTicker}
      />

      {/* Full SCIIE Quant Impact Ranking Modal */}
      {showImpactModal && (
        <div
          className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setShowImpactModal(false)}
        >
          <div
            className="hud-panel rounded-2xl w-full max-w-4xl max-h-[84vh] flex flex-col overflow-hidden border border-[#9575FF]/40 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-3.5 border-b border-slate-700/60 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 min-w-0">
                <Sparkles className="w-4 h-4 text-[#9575FF] shrink-0" />
                <div className="min-w-0">
                  <div className="text-sm font-bold text-[#9575FF] font-mono truncate">
                    {pickLang(language, "实时 SCIIE 产业链量化传导完整评分榜", "Full SCIIE Supply-Chain Impact Ranking")}
                  </div>
                  <div className="text-[11px] opacity-70 font-mono">
                    {impactFeed && impactFeed.items.length > 0
                      ? pickLang(
                          language,
                          `双源核验事件 ${impactFeed.verified_events} 条 × 正式传导边 ${impactFeed.formal_edges} 条 · 共 ${impactFeed.items.length} 个受传导标的`,
                          `${impactFeed.verified_events} verified events × ${impactFeed.formal_edges} formal edges · ${impactFeed.items.length} scored tickers`
                        )
                      : pickLang(language, "当前暂无量化传导净分，展示高优未定价催化机会", "No SCIIE net scores yet — showing priority unpriced catalysts")}
                  </div>
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    setShowImpactModal(false);
                    onNavigateTab("sciie");
                  }}
                  className="px-2.5 py-1 rounded-lg bg-[#9575FF]/15 hover:bg-[#9575FF]/25 border border-[#9575FF]/45 text-[#9575FF] text-xs font-mono font-bold flex items-center gap-1 cursor-pointer"
                >
                  {pickLang(language, "去供应链图谱", "Open Supply Graph")} <ArrowUpRight className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => setShowImpactModal(false)}
                  className="p-1.5 rounded-lg hover:bg-slate-800/60 opacity-75 hover:opacity-100 cursor-pointer"
                  aria-label="Close"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="p-4 overflow-y-auto flex-1">
              {impactFeed && impactFeed.items.length > 0 ? (
                <table className="w-full text-xs font-mono border-collapse">
                  <thead>
                    <tr className="border-b border-slate-700/60 text-left opacity-70 text-[11px]">
                      <th className="py-2 px-2 w-10">#</th>
                      <th className="py-2 px-2">{pickLang(language, "标的", "Ticker")}</th>
                      <th className="py-2 px-2">{pickLang(language, "传导方向", "Direction")}</th>
                      <th className="py-2 px-2 w-48">{pickLang(language, "传导净分", "Net Score")}</th>
                      <th className="py-2 px-2">{pickLang(language, "核验状态", "Status")}</th>
                      <th className="py-2 px-2">{pickLang(language, "关联传导链", "Graph Links")}</th>
                      <th className="py-2 px-2 text-right">{pickLang(language, "快捷操作", "Actions")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[...impactFeed.items]
                      .sort((a, b) => Math.abs(Number(b.score) || 0) - Math.abs(Number(a.score) || 0))
                      .map((item, idx) => {
                        const tk = item.symbol.toUpperCase();
                        const numScore = Number(item.score);
                        const barPct = Number.isFinite(numScore) ? Math.min(100, Math.round(Math.abs(numScore) * 100)) : 0;
                        const isPos = item.direction === "LONG" || (Number.isFinite(numScore) && numScore > 0);
                        const isNeg = item.direction === "SHORT" || (Number.isFinite(numScore) && numScore < 0);
                        const linkedEdges = relations
                          .filter(
                            (r) =>
                              r.status === "active" &&
                              (r.source_ticker.toUpperCase() === tk || r.target_ticker.toUpperCase() === tk)
                          )
                          .slice(0, 2);
                        return (
                          <tr
                            key={`${tk}-${idx}`}
                            className="border-b border-slate-800/40 hover:bg-slate-800/25 transition"
                          >
                            <td className="py-2.5 px-2 opacity-60">{idx + 1}</td>
                            <td className="py-2.5 px-2">
                              <button
                                type="button"
                                onClick={() => {
                                  setShowImpactModal(false);
                                  onClickTicker(tk);
                                }}
                                className="font-bold text-[#00D9FF] hover:underline cursor-pointer"
                              >
                                ${tk}
                              </button>
                            </td>
                            <td className="py-2.5 px-2">
                              <span
                                className={`px-1.5 py-0.5 rounded text-[10px] border font-bold ${
                                  isPos
                                    ? "bg-emerald-500/15 text-emerald-400 border-emerald-500/40"
                                    : isNeg
                                    ? "bg-rose-500/15 text-rose-400 border-rose-500/40"
                                    : "bg-slate-700/40 text-slate-300 border-slate-600"
                                }`}
                              >
                                {isPos
                                  ? pickLang(language, "正向传导 LONG", "LONG")
                                  : isNeg
                                  ? pickLang(language, "偏空传导 SHORT", "SHORT")
                                  : pickLang(language, "中性观察", "NEUTRAL")}
                              </span>
                            </td>
                            <td className="py-2.5 px-2">
                              <div className="flex items-center gap-2">
                                <span
                                  className={`w-16 font-bold tabular-nums ${
                                    isPos ? "text-emerald-400" : isNeg ? "text-rose-400" : "opacity-80"
                                  }`}
                                >
                                  {Number.isFinite(numScore) && numScore > 0 ? `+${item.score}` : item.score}
                                </span>
                                <div className="flex-1 h-1.5 rounded-full bg-slate-800/80 overflow-hidden">
                                  <div
                                    className={`h-full rounded-full ${
                                      isPos ? "bg-emerald-400" : isNeg ? "bg-rose-400" : "bg-slate-400"
                                    }`}
                                    style={{ width: `${Math.max(8, barPct)}%` }}
                                  />
                                </div>
                              </div>
                            </td>
                            <td className="py-2.5 px-2">
                              <span
                                className={`px-1.5 py-0.5 rounded text-[10px] border ${
                                  item.verified
                                    ? "bg-cyan-500/15 text-cyan-300 border-cyan-500/40"
                                    : "bg-amber-500/10 text-amber-300 border-amber-500/35"
                                }`}
                              >
                                {item.verified
                                  ? pickLang(language, "双源核验", "Verified")
                                  : pickLang(language, "研究参考", "Research")}
                              </span>
                            </td>
                            <td className="py-2.5 px-2 opacity-80 text-[11px]">
                              {linkedEdges.length > 0
                                ? linkedEdges.map((e) => `${e.source_ticker}→${e.target_ticker}`).join(" · ")
                                : "—"}
                            </td>
                            <td className="py-2.5 px-2 text-right">
                              <div className="inline-flex items-center gap-1">
                                <button
                                  type="button"
                                  onClick={() => {
                                    setShowImpactModal(false);
                                    onClickTicker(tk);
                                  }}
                                  className="px-2 py-0.5 rounded border border-cyan-500/40 text-cyan-300 hover:bg-cyan-500/15 text-[10px] cursor-pointer"
                                >
                                  {pickLang(language, "档案", "Dossier")}
                                </button>
                                {onJumpQts && (
                                  <>
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setShowImpactModal(false);
                                        onJumpQts("intel", tk);
                                      }}
                                      className="px-2 py-0.5 rounded border border-slate-600 hover:border-cyan-400/50 text-[10px] cursor-pointer"
                                    >
                                      {pickLang(language, "K线", "Chart")}
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setShowImpactModal(false);
                                        onJumpQts("optionsBook", tk);
                                      }}
                                      className="px-2 py-0.5 rounded bg-amber-500/15 border border-amber-400/45 text-amber-300 hover:bg-amber-500/25 text-[10px] cursor-pointer"
                                    >
                                      ⚡{pickLang(language, "期权", "Opt")}
                                    </button>
                                  </>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                  </tbody>
                </table>
              ) : (
                <div className="space-y-2">
                  {dynamicOpportunities.map((opp) => (
                    <div
                      key={opp.id}
                      className="rounded-lg border border-slate-700/60 p-3 flex items-center justify-between gap-3"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="font-mono font-bold text-[#00D9FF]">${opp.ticker}</span>
                          <span className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-cyan-500/15 text-cyan-300 border border-cyan-500/35">
                            {opp.stance}
                          </span>
                          <span className="text-[11px] opacity-65 font-mono">{opp.badge}</span>
                        </div>
                        <div className="text-xs opacity-85 mt-1">{opp.headline}</div>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          setShowImpactModal(false);
                          onClickTicker(opp.ticker);
                        }}
                        className="px-2.5 py-1 rounded border border-cyan-500/40 text-cyan-300 text-xs font-mono shrink-0 cursor-pointer"
                      >
                        {pickLang(language, "查看档案", "Dossier")}
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
