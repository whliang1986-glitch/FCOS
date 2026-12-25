import { useEffect, useMemo, useRef, useState } from "react";
import {
  CheckCircle2,
  ChevronDown,
  FileText,
  ShieldAlert,
  Activity,
  RefreshCw,
  Search,
  ExternalLink,
  ArrowUpDown,
  Bot,
  Radar,
  Moon,
  X,
} from "lucide-react";
import { BriefingEntry, GraphRelationItem, UniverseAsset } from "../data/fcosData";
import { ContextMenuItem } from "../components/ContextMenu";
import { BriefingReliabilityCard } from "../components/QuantShadowPanel";
import { OsintRadarStrip } from "../components/OsintRadarStrip";
import { getSafeHttpUrl, openSafeExternalUrl } from "../utils/urlSafety";
import { AppLanguage, pickLang } from "../i18n/translations";
import {
  fetchOsintRadarSnapshot,
  fetchQtsDarkpoolOvernight,
  fetchQtsKronosConfig,
  fetchQtsSectorRotation,
  mapSymbolsToSectorEtfs,
  updateQtsKronosConfig,
  type QtsDarkpoolOvernightSnapshot,
  type QtsKronosConfigResponse,
  type QtsSectorRotationSnapshot,
} from "../utils/qtsBridge";
import { INTEL_SCAN_PRESET_SECS } from "../utils/intelScanner";
import {
  classifySourceCredibility,
  computeEffectivePriorityScore,
  computeTimeDecay,
  getHalfLifeHours,
} from "../utils/osintScoring";
import type { UiMode } from "../utils/autopilotSop";

type IntelSortKey = "time" | "importance" | "category";

interface CommandCenterViewProps {
  language?: AppLanguage;
  uiMode?: UiMode;
  briefings: BriefingEntry[];
  assets?: UniverseAsset[];
  relations?: GraphRelationItem[];
  isVisible?: boolean;
  autoScanEnabled?: boolean;
  onToggleAutoScan?: () => void;
  scanIntervalSec?: number;
  onChangeScanInterval?: (secs: number) => void;
  scanAdaptive?: boolean;
  onToggleScanAdaptive?: () => void;
  onRunAutoVerify?: () => Promise<void>;
  onAutoVerifySingle?: (id: string) => Promise<void>;
  onRunAgentScan?: () => Promise<void>;
  onUpdateBriefingTier: (id: string, tier: BriefingEntry["tier"]) => void;
  onToggleVerify: (id: string) => void;
  onClickTicker: (ticker: string) => void;
  onJumpQts?: (page: string, symbol?: string) => void;
  onOpenContextMenu: (e: React.MouseEvent, items: ContextMenuItem[]) => void;
  onToast: (msg: string) => void;
}

const TIER_STYLES: Record<BriefingEntry["tier"], { badge: string; border: string; glow: string }> = {
  S1: {
    badge: "bg-rose-500/20 text-rose-300 border-rose-500/50",
    border: "border-l-4 border-l-rose-500",
    glow: "shadow-[0_0_25px_rgba(244,63,94,0.14)]",
  },
  S2: {
    badge: "bg-amber-500/20 text-amber-300 border-amber-500/50",
    border: "border-l-4 border-l-amber-400",
    glow: "",
  },
  S3: {
    badge: "bg-cyan-500/20 text-cyan-300 border-cyan-500/50",
    border: "border-l-4 border-l-cyan-400",
    glow: "",
  },
  S4: {
    badge: "bg-slate-700/40 text-slate-400 border-slate-600/50",
    border: "border-l-4 border-l-slate-600",
    glow: "",
  },
};

const PRICING_BADGE: Record<BriefingEntry["pricing_state"], { label: string; cls: string }> = {
  priced_in: { label: "已定价 (PRICED IN)", cls: "text-slate-300 bg-slate-700/40 border-slate-600/50" },
  partially_priced: { label: "部分定价 (PARTIAL)", cls: "text-cyan-300 bg-cyan-500/15 border-cyan-500/40" },
  unpriced: { label: "未定价 (UNPRICED)", cls: "text-emerald-300 bg-emerald-500/15 border-emerald-500/40" },
  indeterminate_low_liquidity: {
    label: "流动性不足 · 无法判断",
    cls: "text-amber-300 bg-amber-500/15 border-amber-500/40",
  },
};

export function CommandCenterView({
  language = "zh-CN",
  uiMode = "simple",
  briefings,
  assets = [],
  relations = [],
  isVisible = true,
  autoScanEnabled = false,
  onToggleAutoScan,
  scanIntervalSec = 180,
  onChangeScanInterval,
  scanAdaptive = true,
  onToggleScanAdaptive,
  onRunAutoVerify,
  onAutoVerifySingle,
  onRunAgentScan,
  onUpdateBriefingTier,
  onToggleVerify,
  onClickTicker,
  onJumpQts,
  onOpenContextMenu,
  onToast,
}: CommandCenterViewProps) {
  const [selectedId, setSelectedId] = useState<string>(briefings[0]?.id ?? "");
  const [tierFilter, setTierFilter] = useState<"ALL" | "S1" | "S2" | "S3" | "S4">("ALL");
  const [sortBy, setSortBy] = useState<IntelSortKey>("time");
  const [sortDir, setSortDir] = useState<"desc" | "asc">("desc");
  const [query, setQuery] = useState("");
  const [scanning, setScanning] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [verifyingSingleId, setVerifyingSingleId] = useState<string | null>(null);
  const [showOsintRadar, setShowOsintRadar] = useState(false);
  const [osintAlertCount, setOsintAlertCount] = useState(0);
  const [sectorFlow, setSectorFlow] = useState<QtsSectorRotationSnapshot | null>(null);
  const [darkpoolSnap, setDarkpoolSnap] = useState<QtsDarkpoolOvernightSnapshot | null>(() => {
    try {
      const raw = localStorage.getItem("fcos_qts_darkpool_overnight_v1");
      return raw ? (JSON.parse(raw) as QtsDarkpoolOvernightSnapshot) : null;
    } catch {
      return null;
    }
  });
  const [showDarkpoolModal, setShowDarkpoolModal] = useState(false);
  const [darkpoolLoading, setDarkpoolLoading] = useState(false);
  const [darkpoolError, setDarkpoolError] = useState<string | null>(null);
  const [kronosState, setKronosState] = useState<QtsKronosConfigResponse | null>(null);
  const [kronosToggling, setKronosToggling] = useState(false);
  const [showScanMenu, setShowScanMenu] = useState(false);
  const scanMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!showScanMenu) return;
    const onDocDown = (e: MouseEvent) => {
      if (scanMenuRef.current && !scanMenuRef.current.contains(e.target as Node)) {
        setShowScanMenu(false);
      }
    };
    window.addEventListener("mousedown", onDocDown);
    return () => window.removeEventListener("mousedown", onDocDown);
  }, [showScanMenu]);
  const radarSymbols = useMemo(
    () => (assets ?? []).filter((a) => a.status === "active").map((a) => a.ticker).slice(0, 6),
    [assets]
  );

  // 折叠状态下后台静默读取一次缓存快照，并在每轮自动定时扫描后同步刷新角标与智能体上下文
  useEffect(() => {
    let alive = true;
    const syncRadarCache = (force = false) => {
      void fetchOsintRadarSnapshot(radarSymbols, force).then((res) => {
        if (!alive || !res) return;
        try {
          sessionStorage.setItem("fcos_osint_radar_cache_v1", JSON.stringify(res));
        } catch {
          // ignore quota
        }
        const alerts =
          (res.polymarket ?? []).filter((p) => p.is_alert).length +
          (res.gdelt_pulses ?? []).filter((g) => g.spike_level === "SURGE").length;
        setOsintAlertCount(alerts);
      });
    };
    syncRadarCache(false);
    const onIntelUpdated = () => syncRadarCache(true);
    window.addEventListener("fcos-osint-radar-refresh", onIntelUpdated);
    return () => {
      alive = false;
      window.removeEventListener("fcos-osint-radar-refresh", onIntelUpdated);
    };
  }, [radarSymbols]);

  // 美股 11 大板块资金流胶囊：仅页面可见且窗口未隐藏时轮询，QTS 离线时采用指数退避（4s→15s→30s→60s）避免后台轰炸
  useEffect(() => {
    if (!isVisible) return;
    let alive = true;
    let timerId: number | undefined;
    let failStreak = 0;
    const pollSectorFlow = async (isRetry = false) => {
      if (!alive || document.hidden) return;
      const [rot, dp, kc] = await Promise.all([
        fetchQtsSectorRotation(isRetry),
        fetchQtsDarkpoolOvernight(undefined, false),
        fetchQtsKronosConfig(),
      ]);
      if (!alive) return;
      if (kc) setKronosState(kc);
      if (dp) {
        setDarkpoolSnap(dp);
        setDarkpoolError(null);
      }
      if (rot) {
        failStreak = 0;
        setSectorFlow(rot);
        timerId = window.setTimeout(() => void pollSectorFlow(false), 60_000);
      } else {
        failStreak += 1;
        const backoffMs = failStreak === 1 ? 4_000 : failStreak === 2 ? 15_000 : failStreak === 3 ? 30_000 : 60_000;
        timerId = window.setTimeout(() => void pollSectorFlow(true), backoffMs);
      }
    };
    const onVisChange = () => {
      if (!document.hidden && alive) {
        if (timerId !== undefined) window.clearTimeout(timerId);
        void pollSectorFlow(false);
      }
    };
    document.addEventListener("visibilitychange", onVisChange);
    void pollSectorFlow(false);
    return () => {
      alive = false;
      document.removeEventListener("visibilitychange", onVisChange);
      if (timerId !== undefined) window.clearTimeout(timerId);
    };
  }, [isVisible]);
  const pendingAutoCount = useMemo(
    () => briefings.filter((b) => !b.verified && !b.verificationReason).length,
    [briefings]
  );
  const unverifiedCount = useMemo(() => briefings.filter((b) => !b.verified).length, [briefings]);

  const formatVerifyBadge = (item: BriefingEntry): string => {
    if (!item.verified) {
      if (item.verificationReason) {
        return pickLang(language, "观察级（待印证）", "Watch (Unconfirmed)");
      }
      return pickLang(language, "待自动核验", "Auto-Verify Queued");
    }
    if (item.verificationMode === "ai") {
      return pickLang(
        language,
        `✓ AI 自动核验${item.verificationConfidence ? ` ${item.verificationConfidence}%` : ""}`,
        `✓ AI Verified ${item.verificationConfidence ?? 85}%`
      );
    }
    if (item.verificationMode === "official") return pickLang(language, "✓ 官方源自动核验", "✓ Official Auto-Verified");
    if (item.verificationMode === "corroborated") return pickLang(language, "✓ 多源交叉印证", "✓ Multi-Src Verified");
    if (item.verificationMode === "human") return pickLang(language, "✓ 人工覆写确认", "✓ Manual Override");
    return pickLang(language, "✓ 自动核验通过", "✓ Auto-Verified");
  };

  const filtered = useMemo(() => {
    const matched = briefings.filter((b) => {
      if (tierFilter !== "ALL" && b.tier !== tierFilter) return false;
      if (query.trim()) {
        const q = query.trim().toLowerCase();
        return (
          b.title.toLowerCase().includes(q) ||
          b.intelCategory.toLowerCase().includes(q) ||
          b.tickers.some((t) => t.toLowerCase().includes(q))
        );
      }
      return true;
    });

    const dir = sortDir === "desc" ? -1 : 1;
    const nowMs = Date.now();

    return [...matched].sort((a, b) => {
      if (sortBy === "importance") {
        // 综合「级别 × 信誉(A/B/C) × 半衰期衰减 × 跨源共振」动态优先级排序
        const scoreA = computeEffectivePriorityScore(a, nowMs);
        const scoreB = computeEffectivePriorityScore(b, nowMs);
        if (Math.abs(scoreA - scoreB) > 0.01) return (scoreA - scoreB) * dir;
        return (a.alpha_z_score - b.alpha_z_score) * dir;
      }
      if (sortBy === "category") {
        return a.intelCategory.localeCompare(b.intelCategory) * (sortDir === "desc" ? 1 : -1);
      }
      // "time" (default desc = newest first)
      const tsA = a.timestamp ?? (Date.parse(a.publishedAt || "") || briefings.indexOf(a));
      const tsB = b.timestamp ?? (Date.parse(b.publishedAt || "") || briefings.indexOf(b));
      if (tsA !== tsB) return (tsA - tsB) * dir;
      return a.id.localeCompare(b.id) * dir;
    });
  }, [briefings, tierFilter, query, sortBy, sortDir]);

  const selected = filtered.find((b) => b.id === selectedId) ?? filtered[0] ?? null;

  const triggerScan = async () => {
    if (scanning) return;
    setScanning(true);
    try {
      if (onRunAgentScan) {
        await onRunAgentScan();
      } else {
        onToast(pickLang(language, "正在触发增量情报扫描（L1 EDGAR + L2 RSS + L3 搜索）...", "Running incremental intel scan...", "インテリジェンススキャン実行中...", "正在觸發增量情報掃描..."));
      }
    } finally {
      setScanning(false);
    }
  };

  const buildBriefingMenu = (item: BriefingEntry): ContextMenuItem[] => [
    {
      id: "inspect",
      label: pickLang(language, "查看原文锚点快照", "Inspect Evidence Anchor", "根拠アンカーを表示", "查看原文錨點快照"),
      tone: "accent",
      onClick: () => setSelectedId(item.id),
    },
    {
      id: "open_url",
      label: pickLang(language, "跳转浏览器查验原文链接", "Open Source URL in Browser", "ブラウザで原文を開く", "跳轉瀏覽器查驗原文連結"),
      onClick: () => openSafeExternalUrl(item.evidenceChain.sourceUrl),
    },
    ...(onAutoVerifySingle && !item.verified
      ? [
          {
            id: "ai_verify_one",
            label: pickLang(language, "AI 立即核验本条", "AI Verify This Item"),
            tone: "accent" as const,
            onClick: () => void onAutoVerifySingle(item.id),
          },
        ]
      : []),
    {
      id: "verify",
      label: item.verified
        ? pickLang(language, "移回自动核验队列", "Return to Auto-Verify Queue", "未確認に戻す", "移回自動核驗佇列")
        : pickLang(language, "人工覆写标记为已核验", "Manual Override: Mark Verified", "手動確認済みにする", "人工覆寫標記為已核驗"),
      tone: item.verified ? "warning" : "success",
      onClick: () => onToggleVerify(item.id),
    },
    {
      id: "s1",
      label: pickLang(language, "改档为 S1 关键告警", "Set Tier S1", "S1 最重要に設定", "改檔為 S1 關鍵告警"),
      dividerBefore: true,
      tone: "danger",
      onClick: () => onUpdateBriefingTier(item.id, "S1"),
    },
    {
      id: "s2",
      label: pickLang(language, "改档为 S2 重大事件", "Set Tier S2", "S2 重要に設定", "改檔為 S2 重大事件"),
      onClick: () => onUpdateBriefingTier(item.id, "S2"),
    },
    {
      id: "s3",
      label: pickLang(language, "改档为 S3 趋势跟踪", "Set Tier S3", "S3 トレンドに設定", "改檔為 S3 趨勢跟蹤"),
      onClick: () => onUpdateBriefingTier(item.id, "S3"),
    },
    {
      id: "s4",
      label: pickLang(language, "降级为 S4 一般归档", "Set Tier S4", "S4 アーカイブに設定", "降級為 S4 一般歸檔"),
      onClick: () => onUpdateBriefingTier(item.id, "S4"),
    },
    {
      id: "sort_imp",
      label: pickLang(language, "按重要性排序全部情报", "Sort All by Importance", "重要度順で並べ替え", "按重要性排序全部情報"),
      dividerBefore: true,
      onClick: () => {
        setSortBy("importance");
        setSortDir("desc");
      },
    },
  ];

  return (
    <div className="flex flex-col gap-0.5 h-full">
      {/* Top Single-Row Compact Filter, Sort, Money-Flow & Auto-Scan Strip */}
      <div className="hud-panel rounded-xl px-3 py-2 flex items-center justify-between gap-2 flex-wrap xl:flex-nowrap">
        {/* Left: Search + Tier + Compact Sort */}
        <div className="flex items-center gap-1.5 min-w-0 flex-wrap xl:flex-nowrap">
          <div className="relative shrink-0">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2 top-1/2 -translate-y-1/2" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={pickLang(language, "搜索标题/代码...", "Filter ticker...")}
              className="pl-7 pr-2.5 py-1 w-36 rounded-lg bg-slate-950/80 border border-slate-700/80 text-xs text-slate-100 focus:outline-none focus:border-cyan-400"
            />
          </div>

          <div className="flex items-center gap-0.5 bg-slate-950/70 p-0.5 rounded-lg border border-slate-800 shrink-0">
            {(["ALL", "S1", "S2", "S3", "S4"] as const).map((t) => (
              <button
                key={t}
                onClick={() => setTierFilter(t)}
                className={`px-1.5 py-0.5 rounded text-[11px] font-mono transition cursor-pointer ${
                  tierFilter === t
                    ? "bg-cyan-500/25 text-cyan-200 font-bold"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                {t === "ALL" ? pickLang(language, "全部", "ALL", "すべて", "全部") : t}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-0.5 bg-slate-950/70 px-1.5 py-0.5 rounded-lg border border-slate-800 text-[11px] font-mono shrink-0">
            <ArrowUpDown className="w-3 h-3 opacity-60 shrink-0" />
            <select
              value={sortBy}
              onChange={(e) => {
                const next = e.target.value as IntelSortKey;
                setSortBy(next);
                setSortDir(next === "category" ? "asc" : "desc");
              }}
              aria-label={pickLang(language, "排序维度", "Sort by")}
              className="bg-transparent text-cyan-200 font-bold text-[11px] cursor-pointer focus:outline-none"
            >
              <option value="time" className="bg-slate-900 text-slate-100">
                {pickLang(language, "时间", "Time")}
              </option>
              <option value="importance" className="bg-slate-900 text-slate-100">
                {pickLang(language, "重要性", "Importance")}
              </option>
              <option value="category" className="bg-slate-900 text-slate-100">
                {pickLang(language, "事件", "Event")}
              </option>
            </select>
            <button
              type="button"
              onClick={() => setSortDir((d) => (d === "desc" ? "asc" : "desc"))}
              className="px-1 rounded hover:bg-slate-800 text-cyan-300 font-bold cursor-pointer"
              title={pickLang(language, "切换升序/降序", "Toggle sort direction")}
            >
              {sortDir === "desc" ? "↓" : "↑"}
            </button>
          </div>
        </div>

        {/* Right: Money-Flow + OSINT Radar + Merged Auto-Scan Popover + AI Verify + Scan Now */}
        <div className="flex items-center gap-1.5 shrink-0 flex-wrap xl:flex-nowrap">
          {sectorFlow && onJumpQts && (
            <button
              type="button"
              onClick={() => onJumpQts("overview")}
              className={`px-2 py-1 rounded-lg border text-[11px] font-mono flex items-center gap-1 transition cursor-pointer whitespace-nowrap ${
                sectorFlow.risk_appetite.stance === "RISK_ON"
                  ? "bg-emerald-500/15 border-emerald-500/40 text-emerald-200 hover:bg-emerald-500/25"
                  : sectorFlow.risk_appetite.stance === "RISK_OFF"
                    ? "bg-rose-500/15 border-rose-500/40 text-rose-200 hover:bg-rose-500/25"
                    : "bg-slate-950/70 border-slate-700 text-slate-200 hover:border-cyan-400/50"
              }`}
              title={`${sectorFlow.summary.headline_zh}（进 ${sectorFlow.summary.top_inflow.slice(0, 2).join("/") || "—"} · 出 ${sectorFlow.summary.top_outflow.slice(0, 2).join("/") || "—"}，点击查看完整资金轮动雷达）`}
            >
              <Activity className="w-3 h-3 shrink-0" />
              <span>
                {pickLang(
                  language,
                  `${sectorFlow.risk_appetite.stance === "RISK_ON" ? "进攻" : sectorFlow.risk_appetite.stance === "RISK_OFF" ? "防御" : "轮动"} · ${sectorFlow.summary.top_inflow.slice(0, 2).join("/") || "—"} →`,
                  `${sectorFlow.risk_appetite.stance} · ${sectorFlow.summary.top_inflow.slice(0, 2).join("/") || "—"} →`
                )}
              </span>
            </button>
          )}

          <button
            type="button"
            onClick={() => {
              setShowDarkpoolModal(true);
              if (!darkpoolSnap) {
                setDarkpoolLoading(true);
                setDarkpoolError(null);
                void fetchQtsDarkpoolOvernight(undefined, false)
                  .then((d) => {
                    if (d) setDarkpoolSnap(d);
                    else setDarkpoolError(pickLang(language, "未能读取本地 QTS 暗池数据（请确认 QTS 引擎已启动后点刷新）", "Failed to reach QTS dark pool endpoint"));
                  })
                  .finally(() => setDarkpoolLoading(false));
              }
            }}
            className="px-2 py-1 rounded-lg border text-[11px] font-mono flex items-center gap-1 transition cursor-pointer whitespace-nowrap bg-slate-950/70 border-slate-700 text-indigo-200 hover:border-indigo-400/50"
            title={pickLang(language, "打开美股 24×5 夜盘跳空与 FINRA 官方机构暗池买压（DIX/DPI）完整面板", "Open Overnight & FINRA Institutional Dark Pool Window")}
          >
            <Moon className="w-3 h-3 shrink-0" />
            <span>{pickLang(language, "夜盘暗池", "Dark Pool")}</span>
            {darkpoolSnap?.market_dix?.dix_pct != null && (
              <span className="px-1 rounded bg-indigo-500/20 text-indigo-200 border border-indigo-400/40 text-[10px] font-bold tabular-nums">
                {darkpoolSnap.market_dix.dix_pct.toFixed(0)}%
              </span>
            )}
          </button>

          <button
            type="button"
            disabled={kronosToggling}
            onClick={async () => {
              if (kronosToggling) return;
              setKronosToggling(true);
              try {
                const next = !(kronosState?.config.enabled ?? false);
                const updated = await updateQtsKronosConfig({ enabled: next });
                if (updated) {
                  setKronosState(updated);
                  onToast(
                    updated.config.enabled
                      ? pickLang(
                          language,
                          `Kronos 概率预测锥已开启（${updated.runtime.effective_engine}）`,
                          `Kronos Cone ON (${updated.runtime.effective_engine})`
                        )
                      : pickLang(language, "Kronos 概率预测锥已关闭（0 占用）", "Kronos Cone OFF (Idle)")
                  );
                } else {
                  onToast(pickLang(language, "量化引擎未就绪，暂无法切换概率锥开关", "QTS engine offline"));
                }
              } finally {
                setKronosToggling(false);
              }
            }}
            className={`px-2 py-1 rounded-lg border text-[11px] font-mono flex items-center gap-1 transition cursor-pointer whitespace-nowrap ${
              kronosState?.config.enabled
                ? "bg-sky-500/15 border-sky-400/50 text-sky-200"
                : "bg-slate-950/70 border-slate-700 text-slate-300 hover:border-sky-400/40"
            }`}
            title={pickLang(
              language,
              kronosState
                ? `Kronos 概率预测锥总开关（当前设备：${kronosState.runtime.accelerator_label}；关闭时 0 CPU/内存占用）`
                : "切换 Kronos 概率预测锥总开关（关闭时 0 占用）",
              "Toggle Kronos Forecast Cone master switch (0 CPU/RAM when OFF)"
            )}
          >
            <Activity className="w-3 h-3 shrink-0" />
            <span>
              {kronosState?.config.enabled
                ? pickLang(language, "概率锥 ON", "Cone ON")
                : pickLang(language, "概率锥 OFF", "Cone OFF")}
            </span>
          </button>

          <button
            type="button"
            onClick={() => setShowOsintRadar((v) => !v)}
            className={`px-2 py-1 rounded-lg border text-[11px] font-mono flex items-center gap-1 transition cursor-pointer whitespace-nowrap ${
              showOsintRadar
                ? "bg-violet-500/20 border-violet-400/55 text-violet-200 font-bold"
                : "bg-slate-950/70 border-slate-700 text-slate-300 hover:border-violet-400/40"
            }`}
            title={pickLang(language, "展开 Polymarket 预测市场赔率与 GDELT 2.0 全球报道脉冲雷达", "Toggle Polymarket & GDELT OSINT Radar")}
          >
            <Radar className="w-3 h-3 shrink-0" />
            <span>{pickLang(language, "OSINT", "OSINT")}</span>
            {osintAlertCount > 0 && (
              <span className="px-1 rounded-full bg-amber-500/25 text-amber-300 border border-amber-400/50 text-[10px] font-bold">
                {osintAlertCount}
              </span>
            )}
          </button>

          {/* Merged Auto-Scan Settings Popover Pill (Frequency + Adaptive + ON/OFF) */}
          {(onToggleAutoScan || onChangeScanInterval) && (
            <div ref={scanMenuRef} className="relative">
              <button
                type="button"
                onClick={() => setShowScanMenu((v) => !v)}
                className={`px-2 py-1 rounded-lg border text-[11px] font-mono flex items-center gap-1 transition cursor-pointer whitespace-nowrap ${
                  autoScanEnabled
                    ? "bg-emerald-500/15 border-emerald-500/45 text-emerald-300 font-bold"
                    : "bg-slate-950/70 border-slate-700 text-slate-300"
                }`}
                title={pickLang(language, "配置定时自动扫描频率、盘中自适应与总开关", "Configure auto-scan schedule, adaptive throttling and toggle")}
              >
                <Bot className="w-3 h-3 shrink-0" />
                <span>
                  {autoScanEnabled
                    ? pickLang(language, `自动 ${Math.round(scanIntervalSec / 60)}m`, `Auto ${Math.round(scanIntervalSec / 60)}m`)
                    : pickLang(language, "自动: 关", "Auto: OFF")}
                </span>
                <ChevronDown className="w-3 h-3 opacity-70" />
              </button>

              {showScanMenu && (
                <div className="absolute right-0 top-full mt-1.5 w-56 rounded-xl border border-slate-700 bg-slate-950 text-slate-100 shadow-2xl p-3 z-50 space-y-2.5 text-xs font-mono">
                  <div className="flex items-center justify-between">
                    <span className="opacity-80">{pickLang(language, "定时自动扫描", "Auto-Scan")}</span>
                    {onToggleAutoScan && (
                      <button
                        type="button"
                        onClick={onToggleAutoScan}
                        className={`px-2 py-0.5 rounded border text-[11px] font-bold cursor-pointer ${
                          autoScanEnabled
                            ? "bg-emerald-500/20 border-emerald-500/50 text-emerald-300"
                            : "bg-slate-800 border-slate-600 text-slate-300"
                        }`}
                      >
                        {autoScanEnabled ? pickLang(language, "已开启", "ON") : pickLang(language, "已关闭", "OFF")}
                      </button>
                    )}
                  </div>
                  {onChangeScanInterval && (
                    <div className="space-y-1">
                      <div className="text-[11px] opacity-70">{pickLang(language, "扫描频率", "Interval")}</div>
                      <div className="grid grid-cols-5 gap-1">
                        {INTEL_SCAN_PRESET_SECS.map((sec) => (
                          <button
                            key={sec}
                            type="button"
                            onClick={() => onChangeScanInterval(sec)}
                            className={`py-1 rounded border text-[10px] cursor-pointer ${
                              scanIntervalSec === sec
                                ? "bg-cyan-500/25 border-cyan-400/60 text-cyan-200 font-bold"
                                : "border-slate-700 text-slate-400 hover:text-slate-200"
                            }`}
                          >
                            {Math.round(sec / 60)}m
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                  {onToggleScanAdaptive && (
                    <div className="flex items-center justify-between pt-1 border-t border-slate-800">
                      <span className="text-[11px] opacity-75">
                        {pickLang(language, "盘中自适应降频", "Adaptive")}
                      </span>
                      <button
                        type="button"
                        onClick={onToggleScanAdaptive}
                        className={`px-2 py-0.5 rounded border text-[10px] cursor-pointer ${
                          scanAdaptive
                            ? "bg-emerald-500/20 border-emerald-500/45 text-emerald-300"
                            : "border-slate-700 text-slate-400"
                        }`}
                      >
                        {scanAdaptive ? pickLang(language, "自适应", "Auto") : pickLang(language, "固定", "Fixed")}
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {onRunAutoVerify && unverifiedCount > 0 && (
            <button
              type="button"
              disabled={verifying}
              onClick={async () => {
                if (verifying) return;
                setVerifying(true);
                try {
                  await onRunAutoVerify();
                } finally {
                  setVerifying(false);
                }
              }}
              className="px-2 py-1 rounded-lg bg-violet-500/15 hover:bg-violet-500/25 border border-violet-400/45 text-violet-200 text-[11px] font-mono flex items-center gap-1 transition cursor-pointer disabled:opacity-50 whitespace-nowrap"
              title={pickLang(language, "立即调用智能体批量自动核验待核实条目（连模型即自动生效）", "Run AI batch auto-verification on pending briefings")}
            >
              <CheckCircle2 className={`w-3 h-3 shrink-0 ${verifying ? "animate-pulse" : ""}`} />
              <span>
                {verifying
                  ? pickLang(language, "核验中...", "Verifying...")
                  : pickLang(
                      language,
                      `AI 核验 (${pendingAutoCount > 0 ? pendingAutoCount : unverifiedCount})`,
                      `AI (${pendingAutoCount > 0 ? pendingAutoCount : unverifiedCount})`
                    )}
              </span>
            </button>
          )}

          <button
            type="button"
            onClick={triggerScan}
            disabled={scanning}
            className="px-2.5 py-1 rounded-lg bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-400/40 text-cyan-200 text-[11px] font-mono flex items-center gap-1 transition cursor-pointer whitespace-nowrap"
          >
            <RefreshCw className={`w-3 h-3 shrink-0 ${scanning ? "animate-spin" : ""}`} />
            {scanning
              ? pickLang(language, "扫描中...", "Scanning...")
              : pickLang(language, "立即扫描", "Scan")}
          </button>
        </div>
      </div>

      {showOsintRadar && (
        <div className="my-1">
          <OsintRadarStrip
            symbols={radarSymbols}
            onClickTicker={onClickTicker}
            onAlertCountChange={setOsintAlertCount}
          />
        </div>
      )}

      <div className="grid grid-cols-12 gap-2 flex-1 overflow-hidden">
        {/* Left: Briefing Stream */}
        <div className="col-span-5 flex flex-col gap-1.5 overflow-y-auto pr-1">
          {filtered.length === 0 && (
            <div className="hud-panel rounded-xl p-8 text-center text-xs font-mono text-slate-400">
              {pickLang(
                language,
                "当前筛选条件下暂无匹配情报，请清空搜索词或切换等级筛选。",
                "No intelligence briefings match your current filter. Clear the search query or switch tier filter."
              )}
            </div>
          )}
          {filtered.map((item) => {
            const style = TIER_STYLES[item.tier];
            const pBadge = PRICING_BADGE[item.pricing_state];
            const isSelected = selected?.id === item.id;
            return (
              <div
                key={item.id}
                onClick={() => setSelectedId(item.id)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  onOpenContextMenu(e, buildBriefingMenu(item));
                }}
                className={`hud-panel rounded-xl p-4 cursor-pointer transition-colors ${style.border} ${style.glow} ${
                  isSelected ? "ring-1 ring-cyan-400/70 bg-cyan-950/20" : "hover:border-cyan-400/40"
                }`}
              >
                <div className="flex items-center justify-between gap-2 mb-2">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className={`px-2 py-0.5 text-xs font-mono font-bold rounded border ${style.badge}`}>
                      {item.tier}
                    </span>
                    {(() => {
                      const grade =
                        item.sourceGrade ??
                        classifySourceCredibility(item.evidenceChain?.sourceName || item.category, item.evidenceChain?.sourceUrl).grade;
                      const gradeCls =
                        grade === "A"
                          ? "bg-emerald-500/15 text-emerald-300 border-emerald-400/45"
                          : grade === "B"
                          ? "bg-cyan-500/15 text-cyan-300 border-cyan-400/40"
                          : "bg-slate-800/80 text-slate-400 border-slate-700";
                      const hl = item.halfLifeHours ?? getHalfLifeHours(item.intelCategory, item.secSignalTag);
                      const decay = computeTimeDecay(item.timestamp, hl);
                      const convCount = item.convergenceCount ?? 1;
                      return (
                        <>
                          <span className={`text-[10px] font-mono px-1.5 py-0.5 rounded border font-bold ${gradeCls}`} title="来源信誉分级（A=官方监管 / B=机构财经与赔率 / C=广域资讯）">
                            {grade}级
                          </span>
                          <span className="text-xs px-2 py-0.5 rounded bg-slate-800/80 text-slate-300 border border-slate-700/60">
                            {item.category}
                          </span>
                          {item.secSignalTag && (
                            <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-200 border border-amber-400/40 font-semibold">
                              {item.secSignalTag}
                            </span>
                          )}
                          {convCount >= 2 && (
                            <span
                              className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-violet-500/20 text-violet-200 border border-violet-400/45 font-bold"
                              title={`跨源共振：${(item.convergenceSources ?? []).join(" + ")}`}
                            >
                              共振 ×{convCount}
                            </span>
                          )}
                          <span
                            title={`情报半衰期 ${hl}h · 距今 ${decay.ageLabelZh} · 有效新鲜度 ${decay.freshnessPct}%`}
                            className={`text-[10px] font-mono px-1.5 py-0.5 rounded ${
                              decay.isStale
                                ? "bg-slate-800/60 text-slate-500"
                                : "bg-sky-500/10 text-sky-300"
                            }`}
                          >
                            {decay.isStale ? "已衰减" : `热度 ${decay.freshnessPct}%`}
                          </span>
                        </>
                      );
                    })()}
                    <span
                      title={item.verificationReason || undefined}
                      className={`text-[10px] font-mono px-1.5 py-0.5 rounded ${
                        item.verified ? "text-emerald-400 bg-emerald-500/10" : "text-amber-300 bg-amber-500/10"
                      }`}
                    >
                      {formatVerifyBadge(item)}
                    </span>
                  </div>
                  <span className={`text-[11px] font-mono px-2 py-0.5 rounded border shrink-0 ${pBadge.cls}`}>
                    {pBadge.label}
                  </span>
                </div>

                <h3 className="text-sm font-semibold text-slate-100 leading-snug mb-2">
                  {item.title}
                </h3>

                <div className="flex items-center justify-between text-xs">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    {item.tickers.map((t) => (
                      <button
                        key={t}
                        onClick={(e) => {
                          e.stopPropagation();
                          onClickTicker(t);
                        }}
                        className="px-1.5 py-0.5 font-mono text-[11px] rounded bg-cyan-500/10 hover:bg-cyan-500/25 text-cyan-300 border border-cyan-500/25 transition"
                        title={`点击查看 ${t} 详情`}
                      >
                        ${t}
                      </button>
                    ))}
                  </div>
                  {uiMode === "expert" && (
                    <div className="flex items-center gap-3 font-mono text-slate-400 tabular-nums">
                      <span>ADV20: {(item.adv20_ratio * 100).toFixed(2)}%</span>
                      <span>α-Z: {item.alpha_z_score.toFixed(2)}σ</span>
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        {/* Right: Anchor Evidence & Quick Review Inspector */}
        {selected && (
          <div className="col-span-7 min-h-0 overflow-y-auto pr-1 pb-2">
            <div
              key={selected.id}
              className="hud-panel hud-panel-glow rounded-xl p-5 flex flex-col gap-4 shrink-0"
            >
                <div className="flex items-center justify-between border-b border-cyan-500/15 pb-3">
                  <div className="flex items-center gap-2 text-cyan-300">
                    <FileText className="w-4 h-4" />
                    <span className="text-xs font-mono uppercase tracking-wider">
                      {pickLang(language, "证据链与锚点核验", "Evidence Chain & Anchor")}
                      {uiMode === "expert" ? ` // ${selected.id}` : ""}
                    </span>
                  </div>
                  <span
                    className={`text-xs font-mono flex items-center gap-1 ${
                      selected.verified ? "text-emerald-400" : "text-amber-400"
                    }`}
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    {formatVerifyBadge(selected)}
                  </span>
                </div>

                <div>
                  <div className="text-xs font-mono text-slate-400 mb-1">
                    {pickLang(language, "分类:", "Category:")} {selected.intelCategory} ·{" "}
                    {pickLang(language, "要素提炼", "Extracted Elements")}
                  </div>
                  <div className="rounded-lg bg-slate-950/70 border border-slate-700 p-2.5 text-xs space-y-1 mb-2">
                    <div>
                      <strong>{pickLang(language, "主体：", "Subject: ")}</strong>
                      {selected.extractedElements.subject}
                    </div>
                    <div>
                      <strong>{pickLang(language, "关键指标：", "Metric: ")}</strong>
                      {selected.extractedElements.metric}
                    </div>
                    <div>
                      <strong>{pickLang(language, "传导影响：", "Impact: ")}</strong>
                      {selected.extractedElements.impact}
                    </div>
                  </div>
                  <p className="text-xs text-slate-200 leading-relaxed">
                    {selected.evidenceChain.detail}
                  </p>
                  {selected.verificationReason && (
                    <div
                      className={`text-[11px] font-mono px-2.5 py-1.5 rounded border mt-2 ${
                        selected.verified
                          ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                          : "border-amber-500/30 bg-amber-500/10 text-amber-300"
                      }`}
                    >
                      <strong>{formatVerifyBadge(selected)}：</strong>
                      {selected.verificationReason}
                    </div>
                  )}
                </div>

                <div className="rounded-lg bg-[var(--bg-2)] border border-[var(--line)] p-3 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-mono text-[var(--accent-cyan)]">
                      {pickLang(language, "原文锚点", "Anchor")} {selected.anchor_id} · {selected.evidenceChain.sourceName}
                    </span>
                    {getSafeHttpUrl(selected.evidenceChain.sourceUrl) ? (
                      <a
                        href={getSafeHttpUrl(selected.evidenceChain.sourceUrl)!}
                        target="_blank"
                        rel="noopener noreferrer"
                        onClick={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          openSafeExternalUrl(selected.evidenceChain.sourceUrl);
                        }}
                        className="px-2.5 py-1 rounded bg-[var(--bg-1)] border border-[var(--line)] text-[var(--fg-1)] text-[11px] font-mono font-bold flex items-center gap-1 hover:underline"
                      >
                        {pickLang(language, "跳转浏览器查验原文", "Open Source URL")} <ExternalLink className="w-3 h-3" />
                      </a>
                    ) : (
                      <span className="px-2 py-0.5 rounded border border-slate-700/60 text-[10px] font-mono opacity-60">
                        {pickLang(language, "无有效原文外链", "No Source URL")}
                      </span>
                    )}
                  </div>
                  <p className="text-xs font-mono text-slate-300 leading-relaxed italic">
                    "{selected.quote_text}"
                  </p>
                  <div className="space-y-1 pt-1 border-t border-slate-800 text-[11px] font-mono">
                    {selected.evidenceChain.timeline.map((st, idx) => (
                      <div key={idx}>
                        <strong>{st.time}</strong> · {st.event}
                      </div>
                    ))}
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div className="rounded-lg bg-slate-900/60 border border-slate-700/50 p-3">
                    <div className="text-[11px] font-mono text-slate-400 flex items-center gap-1">
                      <Activity className="w-3 h-3 text-cyan-400" /> {pickLang(language, "盘前成交额占比", "Premarket Volume Ratio")}
                    </div>
                    <div className="text-lg font-mono font-bold text-slate-100 tabular-nums mt-1">
                      {(selected.adv20_ratio * 100).toFixed(2)}%
                    </div>
                    <div className="text-[11px] text-slate-400 mt-0.5">
                      {pickLang(language, "硬门槛: ≥ 0.50% ADV20", "Gate: ≥ 0.50% ADV20")}
                    </div>
                  </div>

                  <div className="rounded-lg bg-slate-900/60 border border-slate-700/50 p-3">
                    <div className="text-[11px] font-mono text-slate-400 flex items-center gap-1">
                      <ShieldAlert className="w-3 h-3 text-amber-400" /> {pickLang(language, "Beta 剥离超额强度", "Beta-Stripped Alpha Z")}
                    </div>
                    <div className="text-lg font-mono font-bold text-cyan-300 tabular-nums mt-1">
                      {selected.alpha_z_score >= 0 ? "+" : ""}
                      {selected.alpha_z_score.toFixed(2)} σ
                    </div>
                    <div className="text-[11px] text-slate-400 mt-0.5">
                      {pickLang(language, "相对基准 ETF 残差收益", "Residual return vs benchmark ETF")}
                    </div>
                  </div>
                </div>

                <BriefingReliabilityCard
                  language={language}
                  item={selected}
                  relations={relations}
                />

                {/* 自动深度研判包：命中 SCIIE 上下游传导链 + 可交易行业 ETF + 一键跳 QTS */}
                {(() => {
                  const symSet = new Set(selected.tickers.map((t) => t.toUpperCase()));
                  const matchedEdges = relations
                    .filter(
                      (r) =>
                        r.status === "active" &&
                        (symSet.has(r.source_ticker.toUpperCase()) ||
                          symSet.has(r.target_ticker.toUpperCase()))
                    )
                    .slice(0, 3);
                  const universeSet = new Set(assets.map((a) => a.ticker.trim().toUpperCase()));
                  const mappedEtfs = mapSymbolsToSectorEtfs(selected.tickers)
                    .filter((etf) => universeSet.has(etf.toUpperCase()))
                    .slice(0, 3);
                  return (
                    <div className="rounded-lg bg-emerald-500/10 border border-emerald-500/30 p-3 space-y-2 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono font-bold text-emerald-300">
                          {pickLang(
                            language,
                            "自动深度研判包 · SCIIE 传导与可交易 ETF",
                            "Auto Impact Pack · SCIIE Links & Tradable ETFs"
                          )}
                        </span>
                        <div className="flex items-center gap-1 flex-wrap">
                          {onJumpQts && selected.tickers.length > 0 && (
                            <button
                              type="button"
                              onClick={() => onJumpQts("optionsBook", selected.tickers[0])}
                              className="px-2 py-0.5 rounded bg-amber-500/20 hover:bg-amber-500/35 border border-amber-400/50 text-amber-200 font-mono text-[11px] font-bold cursor-pointer"
                              title={pickLang(language, "直达 QTS 期权引擎与 5×5 Spot×IV 压力矩阵", "Open QTS Options Engine & 5x5 Stress Matrix")}
                            >
                              ⚡ {pickLang(language, "期权压力测试", "Option Stress")}
                            </button>
                          )}
                          {mappedEtfs.map((etf) => (
                            <button
                              key={etf}
                              type="button"
                              onClick={() =>
                                onJumpQts ? onJumpQts("intel", etf) : onClickTicker(etf)
                              }
                              className="px-2 py-0.5 rounded bg-emerald-500/20 hover:bg-emerald-500/35 border border-emerald-400/50 text-emerald-200 font-mono text-[11px] font-bold cursor-pointer"
                              title={pickLang(
                                language,
                                `在 QTS 中查看 ${etf} K线并申请交易名单`,
                                `Open ${etf} chart & trading list in QTS`
                              )}
                            >
                              ETF ${etf} →
                            </button>
                          ))}
                        </div>
                      </div>
                      {matchedEdges.length > 0 ? (
                        <div className="space-y-1 font-mono text-[11px] text-slate-300">
                          {matchedEdges.map((r) => (
                            <div key={r.id} className="truncate">
                              <span className="text-cyan-300 font-bold">
                                ${r.source_ticker} → ${r.target_ticker}
                              </span>{" "}
                              <span className="text-emerald-300">[{r.evidence_tier}级]</span>{" "}
                              <span className="opacity-80">{r.mechanism}</span>
                            </div>
                          ))}
                        </div>
                      ) : mappedEtfs.length > 0 ? (
                        <div className="text-[11px] font-mono text-slate-400">
                          {pickLang(
                            language,
                            `已自动映射资产宇宙内行业 ETF（${mappedEtfs.join(", ")}），点击上方 ETF 按钮可直达 QTS 行情与交易名单。`,
                            `Mapped Universe sector ETFs (${mappedEtfs.join(", ")}). Click any ETF pill to jump into QTS.`
                          )}
                        </div>
                      ) : (
                        <div className="text-[11px] font-mono text-slate-400">
                          {pickLang(
                            language,
                            "当前资产宇宙暂未收录对应行业 ETF，可点击上方标的查看档案或直接跳转 QTS 期权压力测试。",
                            "No mapped sector ETF in Universe yet — click tickers above or open QTS Option Stress."
                          )}
                        </div>
                      )}
                    </div>
                  );
                })()}

                <div className="pt-3 border-t border-cyan-500/15 space-y-2.5 shrink-0">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    {selected.verified ? (
                      <div className="px-3 py-1.5 rounded-lg text-xs font-mono border bg-emerald-500/15 border-emerald-400/50 text-emerald-300 font-bold flex items-center gap-1.5">
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        <span>{formatVerifyBadge(selected)}</span>
                      </div>
                    ) : onAutoVerifySingle ? (
                      <button
                        type="button"
                        disabled={verifyingSingleId === selected.id}
                        onClick={async () => {
                          if (verifyingSingleId) return;
                          setVerifyingSingleId(selected.id);
                          try {
                            await onAutoVerifySingle(selected.id);
                          } finally {
                            setVerifyingSingleId(null);
                          }
                        }}
                        className="px-3 py-1.5 rounded-lg text-xs font-mono border bg-violet-500/15 hover:bg-violet-500/25 border-violet-400/50 text-violet-200 font-semibold flex items-center gap-1.5 transition cursor-pointer disabled:opacity-50"
                      >
                        <Bot className={`w-3.5 h-3.5 ${verifyingSingleId === selected.id ? "animate-pulse" : ""}`} />
                        <span>
                          {verifyingSingleId === selected.id
                            ? pickLang(language, "智能体核验中...", "Auto-Verifying...")
                            : pickLang(language, "AI 立即核验本条", "AI Verify Now")}
                        </span>
                      </button>
                    ) : null}
                    {uiMode === "expert" ? (
                      <div className="flex items-center gap-2 flex-1">
                        {(["S1", "S2", "S3", "S4"] as const).map((tier) => (
                          <button
                            key={tier}
                            onClick={() => onUpdateBriefingTier(selected.id, tier)}
                            className={`flex-1 py-1.5 rounded-lg text-xs font-mono border transition cursor-pointer ${
                              selected.tier === tier
                                ? "bg-cyan-500/25 border-cyan-400 text-cyan-200 font-bold"
                                : "border-cyan-500/25 bg-cyan-500/5 hover:bg-cyan-500/20 text-cyan-300"
                            }`}
                          >
                            {tier}
                          </button>
                        ))}
                      </div>
                    ) : (
                      <details className="text-xs font-mono">
                        <summary className="list-none px-2.5 py-1.5 rounded-lg border border-slate-700/70 text-slate-300 hover:border-cyan-400/50 cursor-pointer select-none">
                          {pickLang(language, `调整分级 (${selected.tier}) ▾`, `Tier (${selected.tier}) ▾`)}
                        </summary>
                        <div className="flex items-center gap-1.5 mt-2">
                          {(["S1", "S2", "S3", "S4"] as const).map((tier) => (
                            <button
                              key={tier}
                              type="button"
                              onClick={() => onUpdateBriefingTier(selected.id, tier)}
                              className={`px-3 py-1 rounded-md text-xs border transition cursor-pointer ${
                                selected.tier === tier
                                  ? "bg-cyan-500/25 border-cyan-400 text-cyan-200 font-bold"
                                  : "border-cyan-500/25 bg-cyan-500/5 hover:bg-cyan-500/20 text-cyan-300"
                              }`}
                            >
                              {tier}
                            </button>
                          ))}
                        </div>
                      </details>
                    )}
                  </div>
                </div>
            </div>
          </div>
        )}
      </div>

      {/* Full Overnight (24x5) & FINRA Institutional Dark Pool Viewer Modal */}
      {showDarkpoolModal && (
        <div
          className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setShowDarkpoolModal(false)}
        >
          <div
            className="hud-panel rounded-2xl w-full max-w-4xl max-h-[85vh] flex flex-col overflow-hidden border border-indigo-400/40 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-3.5 border-b border-slate-700/60 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 min-w-0">
                <Moon className="w-4 h-4 text-indigo-300 shrink-0" />
                <div className="min-w-0">
                  <div className="text-sm font-bold text-indigo-200 font-mono truncate">
                    {pickLang(language, "美股 24×5 夜盘跳空 & FINRA 官方机构暗池买压（DIX / DPI）", "US Overnight (24×5) & FINRA Dark Pool Pressure")}
                  </div>
                  <div className="text-[11px] opacity-70 font-mono">
                    {darkpoolSnap
                      ? `${darkpoolSnap.session.label_zh} · ${darkpoolSnap.session.et_time} · FINRA ${darkpoolSnap.finra_as_of_date || "最新"}`
                      : pickLang(language, "正在连接本地 QTS 暗池与夜盘引擎...", "Connecting to QTS Dark Pool engine...")}
                  </div>
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={darkpoolLoading}
                  onClick={() => {
                    setDarkpoolLoading(true);
                    setDarkpoolError(null);
                    void fetchQtsDarkpoolOvernight(undefined, true)
                      .then((d) => {
                        if (d) setDarkpoolSnap(d);
                        else setDarkpoolError(pickLang(language, "刷新失败：本机 QTS 引擎暂不可达或接口异常", "Refresh failed: QTS engine unreachable"));
                      })
                      .finally(() => setDarkpoolLoading(false));
                  }}
                  className="px-2.5 py-1 rounded-lg bg-indigo-500/15 hover:bg-indigo-500/25 border border-indigo-400/45 text-indigo-200 text-xs font-mono flex items-center gap-1 cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw className={`w-3 h-3 ${darkpoolLoading ? "animate-spin" : ""}`} />
                  {darkpoolLoading ? pickLang(language, "同步中...", "Syncing...") : pickLang(language, "刷新", "Refresh")}
                </button>
                <button
                  type="button"
                  onClick={() => setShowDarkpoolModal(false)}
                  className="p-1.5 rounded-lg hover:bg-slate-800/60 opacity-75 hover:opacity-100 cursor-pointer"
                  aria-label="Close"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="p-4 overflow-y-auto flex-1 space-y-3 font-mono">
              {darkpoolSnap ? (
                <>
                  <div className="grid grid-cols-3 gap-2.5 text-xs">
                    <div className="rounded-xl bg-[#050B14]/75 border border-slate-700/70 p-3 space-y-1.5">
                      <div className="text-[11px] opacity-70">{pickLang(language, "全市场 FINRA DIX 代理", "Market FINRA DIX Proxy")}</div>
                      <div className="flex items-baseline gap-2">
                        <span className="text-lg font-bold text-indigo-300 tabular-nums">
                          {darkpoolSnap.market_dix.dix_pct != null ? `${darkpoolSnap.market_dix.dix_pct.toFixed(1)}%` : "—"}
                        </span>
                        <span className="text-[11px] opacity-80">{darkpoolSnap.market_dix.stance_zh}</span>
                      </div>
                      {darkpoolSnap.market_dix.history.length > 0 && (
                        <div className="flex items-end gap-1 h-7 pt-1">
                          {darkpoolSnap.market_dix.history.map((pt) => {
                            const hPct = Math.min(100, Math.max(18, ((pt.dix_pct - 34) / 22) * 100));
                            return (
                              <span
                                key={pt.date}
                                className={`flex-1 rounded-t ${pt.dix_pct >= 46.5 ? "bg-emerald-400" : pt.dix_pct <= 41 ? "bg-rose-400" : "bg-sky-400"}`}
                                style={{ height: `${hPct}%` }}
                                title={`${pt.date}: DIX ${pt.dix_pct.toFixed(2)}%`}
                              />
                            );
                          })}
                        </div>
                      )}
                    </div>

                    <div className="rounded-xl bg-[#050B14]/75 border border-slate-700/70 p-3 space-y-1.5">
                      <div className="text-[11px] opacity-70">{pickLang(language, "7×24 风险温度计（周末无缝衔接）", "24×7 Risk Thermometer")}</div>
                      <div className="space-y-1 text-xs">
                        {darkpoolSnap.crypto_24x7.map((c) => (
                          <div key={c.symbol} className="flex items-center justify-between">
                            <span className="font-bold">{c.symbol}</span>
                            <span className="tabular-nums">
                              ${c.last.toLocaleString("en-US", { maximumFractionDigits: 0 })}{" "}
                              <span className={(c.change_24h_pct ?? 0) >= 0 ? "text-emerald-400" : "text-rose-400"}>
                                {c.change_24h_pct != null ? `${c.change_24h_pct >= 0 ? "+" : ""}${c.change_24h_pct.toFixed(2)}%` : "—"}
                              </span>
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>

                    <div className="rounded-xl bg-[#050B14]/75 border border-slate-700/70 p-3 space-y-1">
                      <div className="text-[11px] opacity-70">{pickLang(language, "今日暗池吸筹 / 跳空异动", "Active Alerts")}</div>
                      <div className="text-lg font-bold text-emerald-400">{darkpoolSnap.alerts.length} {pickLang(language, "只标的", "alerts")}</div>
                      <div className="text-[11px] opacity-75 truncate">
                        {darkpoolSnap.alerts.slice(0, 4).map((a) => `$${a.symbol}`).join(" · ") || "暂无显著异动"}
                      </div>
                    </div>
                  </div>

                  <table className="w-full text-xs border-collapse">
                    <thead>
                      <tr className="border-b border-slate-700/60 text-left opacity-70 text-[11px]">
                        <th className="py-2 px-2">{pickLang(language, "标的", "Symbol")}</th>
                        <th className="py-2 px-2">{pickLang(language, "盘外价 · 跳空", "Ext / Gap")}</th>
                        <th className="py-2 px-2 w-44">{pickLang(language, "FINRA 暗池买压 (DPI)", "FINRA DPI %")}</th>
                        <th className="py-2 px-2">{pickLang(language, "5日均 / Z-Score", "5D Avg / Z")}</th>
                        <th className="py-2 px-2">{pickLang(language, "机构信号", "Signal")}</th>
                        <th className="py-2 px-2 text-right">{pickLang(language, "操作", "Actions")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {darkpoolSnap.items.map((it) => {
                        const isAcc = it.darkpool_signal === "ACCUMULATION";
                        const isDist = it.darkpool_signal === "DISTRIBUTION";
                        return (
                          <tr key={it.symbol} className="border-b border-slate-800/40 hover:bg-slate-800/25">
                            <td className="py-2 px-2">
                              <button
                                type="button"
                                onClick={() => {
                                  setShowDarkpoolModal(false);
                                  onClickTicker(it.symbol);
                                }}
                                className="font-bold text-[#00D9FF] hover:underline cursor-pointer"
                              >
                                ${it.symbol}
                              </button>
                            </td>
                            <td className="py-2 px-2 tabular-nums">
                              {it.extended_price != null ? `$${it.extended_price.toFixed(2)}` : "—"}{" "}
                              {it.overnight_gap_pct != null && (
                                <span className={it.overnight_gap_pct >= 0 ? "text-emerald-400" : "text-rose-400"}>
                                  {it.overnight_gap_pct >= 0 ? "+" : ""}{it.overnight_gap_pct.toFixed(2)}%
                                </span>
                              )}
                            </td>
                            <td className="py-2 px-2">
                              <div className="flex items-center gap-2">
                                <div className="flex-1 h-1.5 rounded-full bg-slate-800 overflow-hidden">
                                  <div
                                    className={`h-full rounded-full ${isAcc ? "bg-emerald-400" : isDist ? "bg-rose-400" : "bg-sky-400"}`}
                                    style={{ width: `${Math.min(100, Math.max(4, it.dpi_pct ?? 0))}%` }}
                                  />
                                </div>
                                <span className="w-11 text-right font-bold tabular-nums">
                                  {it.dpi_pct != null ? `${it.dpi_pct.toFixed(1)}%` : "—"}
                                </span>
                              </div>
                            </td>
                            <td className="py-2 px-2 tabular-nums opacity-80">
                              {it.dpi_5d_avg != null ? `${it.dpi_5d_avg.toFixed(1)}%` : "—"}
                              {it.dpi_zscore != null ? ` · Z=${it.dpi_zscore >= 0 ? "+" : ""}${it.dpi_zscore.toFixed(1)}` : ""}
                            </td>
                            <td className="py-2 px-2">
                              <span
                                className={`px-1.5 py-0.5 rounded text-[10px] border ${
                                  isAcc
                                    ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/40"
                                    : isDist
                                      ? "bg-rose-500/15 text-rose-300 border-rose-500/40"
                                      : "bg-slate-800/60 text-slate-300 border-slate-700"
                                }`}
                              >
                                {it.darkpool_signal_zh}
                              </span>
                            </td>
                            <td className="py-2 px-2 text-right">
                              <div className="inline-flex items-center gap-1">
                                <button
                                  type="button"
                                  onClick={() => {
                                    setShowDarkpoolModal(false);
                                    onClickTicker(it.symbol);
                                  }}
                                  className="px-2 py-0.5 rounded border border-cyan-500/40 text-cyan-300 hover:bg-cyan-500/15 text-[10px] cursor-pointer"
                                >
                                  档案
                                </button>
                                {onJumpQts && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setShowDarkpoolModal(false);
                                      onJumpQts("intel", it.symbol);
                                    }}
                                    className="px-2 py-0.5 rounded border border-slate-600 hover:border-cyan-400/50 text-[10px] cursor-pointer"
                                  >
                                    K线
                                  </button>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </>
              ) : (
                <div className="py-12 text-center text-xs opacity-75 space-y-1.5">
                  <div>
                    {darkpoolLoading
                      ? pickLang(language, "正在拉取 FINRA 官方暗池与美股夜盘数据...", "Fetching FINRA Dark Pool & Overnight data...")
                      : darkpoolError || pickLang(language, "暂未获取到暗池数据，请点击右上角「刷新」重试。", "No dark pool data yet — click Refresh.")}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
