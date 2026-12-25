import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowUpRight, Lock, RefreshCw, ShieldAlert, ShieldCheck } from "lucide-react";
import { pickLang, type AppLanguage } from "../i18n/translations";
import {
  fetchQtsForwardSim,
  fetchQtsSpyDailyBars,
  fetchQtsV3Snapshot,
  type QtsForwardSimSnapshot,
  type QtsV3SnapshotBrief,
} from "../utils/qtsBridge";

type RangeKey = "1W" | "1M" | "3M" | "1Y" | "ALL";
const RANGE_DAYS: Record<RangeKey, number> = { "1W": 7, "1M": 22, "3M": 66, "1Y": 252, ALL: 9999 };

export function CombatWorkbenchDeck({
  language,
  isLight,
  active,
  onOpenQts,
  onClickTicker,
}: {
  language: AppLanguage;
  isLight: boolean;
  active: boolean;
  onOpenQts?: () => void;
  onClickTicker?: (ticker: string) => void;
}) {
  const [v3, setV3] = useState<QtsV3SnapshotBrief | null>(null);
  const [sim, setSim] = useState<QtsForwardSimSnapshot | null>(null);
  const [spyBars, setSpyBars] = useState<{ date: string; close: number }[]>([]);
  const [range, setRange] = useState<RangeKey>("3M");
  const [selectedNode, setSelectedNode] = useState<number>(1);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);

  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadAll = useCallback(async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    if (mountedRef.current) setBusy(true);
    try {
      // 不写死 tier，自动同步 QTS 持久化的双档账户配置（$1M 模拟盘或几千美金初期实盘）
      const [v3Snap, simSnap, spy] = await Promise.all([
        fetchQtsV3Snapshot(),
        fetchQtsForwardSim(),
        fetchQtsSpyDailyBars(),
      ]);
      if (!mountedRef.current) return;
      if (v3Snap) setV3(v3Snap);
      if (simSnap) setSim(simSnap);
      if (spy.length > 0) setSpyBars(spy);
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    void loadAll();
    const onV3Updated = () => {
      void loadAll();
    };
    window.addEventListener("fcos-v3-updated", onV3Updated);
    const timer = window.setInterval(() => {
      void loadAll();
    }, 30000);
    return () => {
      window.removeEventListener("fcos-v3-updated", onV3Updated);
      window.clearInterval(timer);
    };
  }, [active, loadAll]);

  const chartData = useMemo(() => {
    const spyEntries = [...spyBars]
      .filter((b) => b.date.length === 10 && Number.isFinite(b.close) && b.close > 0)
      .sort((a, b) => a.date.localeCompare(b.date));
    const spyMap = new Map<string, number>();
    for (const b of spyEntries) spyMap.set(b.date, b.close);

    const simCurve = (sim?.daily_curve ?? [])
      .map((p) => ({ date: String(p?.day ?? "").slice(0, 10), equity: Number(p?.equity) }))
      .filter((p) => p.date.length === 10 && Number.isFinite(p.equity) && p.equity > 0)
      .sort((a, b) => a.date.localeCompare(b.date));
    const simMap = new Map<string, number>();
    for (const p of simCurve) simMap.set(p.date, p.equity);

    const limit = RANGE_DAYS[range];
    // 始终以真实交易日时间轴（SPY 基准 + 最新前向仿真日期）按所选 1W/1M/3M/ALL 切片，确保切档立即响应且 SPY 虚线不中途断档
    if (spyEntries.length >= 2) {
      const latestSpyDate = spyEntries[spyEntries.length - 1].date;
      const extraSimDates = simCurve
        .map((p) => p.date)
        .filter((d) => d > latestSpyDate);
      const allDates = [...spyEntries.map((b) => b.date), ...extraSimDates];
      const slicedDates = allDates.slice(-limit);
      if (slicedDates.length < 2) return { mode: "empty" as const, simDays: 0, pts: [] };

      let lastSpyClose = spyMap.get(slicedDates[0]) ?? spyEntries[0].close;
      const baseSpy = lastSpyClose;

      // 找到当前时间窗口内第一个前向仿真点作为策略收益锚点
      let baseEq: number | null = null;
      let simDaysInWin = 0;
      for (const d of slicedDates) {
        const eq = simMap.get(d);
        if (eq !== undefined) {
          if (baseEq === null) baseEq = eq;
          simDaysInWin += 1;
        }
      }

      return {
        mode: simDaysInWin >= 2 ? ("sim" as const) : ("bench" as const),
        simDays: simDaysInWin,
        pts: slicedDates.map((d) => {
          const sv = spyMap.get(d);
          if (sv !== undefined) lastSpyClose = sv;
          const eq = simMap.get(d);
          const stratPct = eq !== undefined && baseEq ? ((eq / baseEq) - 1) * 100 : null;
          const displayNavBase = v3?.config.nav_usd ?? 1000000;
          return {
            date: d,
            strat: stratPct,
            bench: ((lastSpyClose / baseSpy) - 1) * 100,
            eq: stratPct !== null ? displayNavBase * (1 + stratPct / 100) : displayNavBase,
          };
        }),
      };
    }

    if (simCurve.length >= 2) {
      const sliced = simCurve.slice(-limit);
      const baseEq = sliced[0].equity;
      return {
        mode: "sim" as const,
        simDays: sliced.length,
        pts: sliced.map((p) => ({
          date: p.date,
          strat: ((p.equity / baseEq) - 1) * 100,
          bench: null as number | null,
          eq: p.equity,
        })),
      };
    }
    return { mode: "empty" as const, simDays: 0, pts: [] };
  }, [sim, spyBars, range, v3]);

  const svgGeom = useMemo(() => {
    const W = 820;
    const H = 165;
    const pad = { l: 48, r: 14, t: 10, b: 22 };
    const cw = W - pad.l - pad.r;
    const ch = H - pad.t - pad.b;
    const pts = chartData.pts;
    if (pts.length < 2) {
      return { W, H, pad, cw, ch, lo: -2, hi: 2, sPath: "", bPath: "", coords: [] as { x: number; sy: number | null; by: number | null }[] };
    }
    const vals: number[] = [];
    for (const p of pts) {
      if (p.strat !== null) vals.push(p.strat);
      if (p.bench !== null) vals.push(p.bench);
    }
    let lo = vals.length ? Math.min(...vals, 0) : -2;
    let hi = vals.length ? Math.max(...vals, 0) : 2;
    const span = Math.max(1.5, hi - lo);
    lo -= span * 0.1;
    hi += span * 0.1;
    const toX = (i: number) => pad.l + (i / (pts.length - 1)) * cw;
    const toY = (v: number) => pad.t + ch - ((v - lo) / (hi - lo)) * ch;
    const makePath = (fn: (p: (typeof pts)[number]) => number | null) => {
      let d = "";
      let pen = false;
      for (let i = 0; i < pts.length; i++) {
        const v = fn(pts[i]);
        if (v === null || !Number.isFinite(v)) {
          pen = false;
          continue;
        }
        d += `${pen ? "L" : "M"}${toX(i).toFixed(1)},${toY(v).toFixed(1)} `;
        pen = true;
      }
      return d.trim();
    };
    return {
      W,
      H,
      pad,
      cw,
      ch,
      lo,
      hi,
      sPath: makePath((p) => p.strat),
      bPath: makePath((p) => p.bench),
      coords: pts.map((p, i) => ({
        x: toX(i),
        sy: p.strat !== null ? toY(p.strat) : null,
        by: p.bench !== null ? toY(p.bench) : null,
      })),
    };
  }, [chartData.pts]);

  const alloc = useMemo(() => {
    let s1 = 0;
    let s2 = 0;
    let s3 = 0;
    for (const sig of v3?.approved_signals ?? []) {
      if (sig.direction === 0 || sig.legs.every((l) => l.asset_class === "cash_tbill")) continue;
      const w = Math.abs(sig.target_weight);
      if (sig.strategy === "s1_kalman_cta") s1 += w;
      else if (sig.strategy === "s2_sector_crowding") s2 += w;
      else if (sig.strategy === "s3_options_vrp") s3 += w;
    }
    const cash = Math.max(0, v3?.residual_cash_weight ?? Math.max(0, 1 - s1 - s2 - s3));
    const tot = Math.max(1e-6, s1 + s2 + s3 + cash);
    const items = [
      { label: pickLang(language, "S1 趋势 CTA", "S1 Kalman CTA"), pct: (s1 / tot) * 100, color: "#438CE8" },
      { label: pickLang(language, "S2 行业轮动", "S2 Sector Rot."), pct: (s2 / tot) * 100, color: "#28B8C7" },
      { label: pickLang(language, "S3 VRP 期权", "S3 VRP Options"), pct: (s3 / tot) * 100, color: "#9B7BEA" },
      { label: pickLang(language, "现金 / SGOV", "Cash / SGOV"), pct: (cash / tot) * 100, color: "#20C997" },
    ];
    let acc = 0;
    const stops = items.map((it) => {
      const st = acc;
      acc += it.pct;
      return `${it.color} ${st.toFixed(1)}% ${acc.toFixed(1)}%`;
    });
    return { items, gradient: `conic-gradient(${stops.join(", ")})` };
  }, [v3, language]);

  const posText = isLight ? "text-emerald-700" : "text-emerald-400";
  const warnText = isLight ? "text-amber-700" : "text-amber-400";
  const negText = isLight ? "text-rose-700" : "text-rose-400";

  const l2Level = v3?.regime.level ?? "GREEN";
  const l2BadgeClass =
    l2Level === "RED"
      ? `bg-rose-500/15 ${negText} border-rose-500/40`
      : l2Level === "YELLOW"
      ? `bg-amber-500/15 ${warnText} border-amber-500/40`
      : `bg-emerald-500/15 ${posText} border-emerald-500/40`;

  const l2Text =
    l2Level === "RED"
      ? pickLang(language, "红档 · 高Beta熔断", "RED · Halt Longs")
      : l2Level === "YELLOW"
      ? pickLang(language, "黄档 · 降杠停卖波", "YELLOW · Caution")
      : pickLang(language, "绿档 · 正常执行", "GREEN · Normal");

  const diag = v3?.risk_gate.diagnostics ?? {};
  const dailyLoss = Math.max(0, -(diag.daily_pnl_pct ?? 0));
  const dailyCap = diag.daily_loss_limit_pct ?? 0.025;
  const dd = Math.max(0, diag.drawdown_from_hwm ?? 0);
  const ddCap = diag.drawdown_hard_limit_pct ?? 0.12;
  const marginRatio = v3?.risk_gate.margin_ratio ?? 0.78;
  const marginUsed = Math.max(0, Math.min(1, 1 - marginRatio));
  const optLoss = Math.max(0, diag.cum_option_loss_nav ?? 0);
  const optCap = diag.option_total_limit_pct ?? 0.05;

  const limitRows = [
    {
      label: pickLang(language, "日亏限额 (-2.5%)", "Daily Loss (-2.5%)"),
      pct: Math.min(100, (dailyLoss / dailyCap) * 100),
      val: `-${(dailyLoss * 100).toFixed(2)}% / -${(dailyCap * 100).toFixed(1)}%`,
    },
    {
      label: pickLang(language, "高水位回撤 (-12%)", "HWM Drawdown (-12%)"),
      pct: Math.min(100, (dd / ddCap) * 100),
      val: `-${(dd * 100).toFixed(2)}% / -${(ddCap * 100).toFixed(0)}%`,
    },
    {
      label: pickLang(language, "保证金安全余量", "Margin Buffer"),
      pct: Math.min(100, (marginUsed / 0.7) * 100),
      val: `${pickLang(language, "余量", "Free")} ${(marginRatio * 100).toFixed(1)}%`,
    },
    {
      label: pickLang(language, "期权总风险 (≤5%)", "Option Risk (<=5%)"),
      pct: Math.min(100, (optLoss / optCap) * 100),
      val: `${(optLoss * 100).toFixed(2)}% / ${(optCap * 100).toFixed(1)}%`,
    },
  ];

  const tierLabel =
    v3?.config.tier === "micro_live"
      ? pickLang(language, "小资金档", "Micro Live")
      : pickLang(language, "模拟盘", "PAPER");

  const pipelineNodes = [
    {
      step: pickLang(language, "L1 数据湖", "L1 Lake"),
      title: `${v3?.data_coverage.ready_count ?? 0}/${v3?.data_coverage.required_total ?? 0} ${pickLang(language, "标的", "Syms")}`,
      sub: pickLang(language, `日历 ${v3?.calendar_event_count ?? 0} 条`, `${v3?.calendar_event_count ?? 0} events`),
      ok: (v3?.data_coverage.ready_count ?? 0) > 0,
      detail: v3
        ? pickLang(
            language,
            `本地数据湖已就绪 ${v3.data_coverage.ready_count} 只资产宇宙标的，FCOS 实时日历桥接${v3.calendar_bridge_connected ? `已连通（${v3.calendar_event_count} 条预告）` : "后台自动同步中"}。`,
            `DataLake ready: ${v3.data_coverage.ready_count} universe symbols; FCOS calendar bridge ${v3.calendar_bridge_connected ? `connected (${v3.calendar_event_count} events)` : "syncing in background"}.`
          )
        : pickLang(language, "正在连接本机 QTS 引擎获取实时数据湖覆盖状态…", "Connecting to local QTS engine…"),
    },
    {
      step: pickLang(language, "L2 风险开关", "L2 Switch"),
      title:
        l2Level === "RED"
          ? pickLang(language, "红档熔断", "RED Halt")
          : l2Level === "YELLOW"
          ? pickLang(language, "黄档预警", "YELLOW")
          : pickLang(language, "绿档畅通", "GREEN"),
      sub: pickLang(language, `树偏离 ${(v3?.regime.z_ntl ?? 0).toFixed(2)}`, `z_NTL ${(v3?.regime.z_ntl ?? 0).toFixed(2)}`),
      ok: l2Level === "GREEN",
      detail: v3
        ? pickLang(
            language,
            `跨资产风险开关：${l2Text}（均相关 ${v3.regime.rho_bar.toFixed(2)}，降档滞回 ${v3.regime.downgrade_streak_days}/3 交易日）；宏观事件黑窗：${v3.event_mask.macro_blackout ? "禁开新仓" : "畅通"}。`,
            `Cross-Asset Switch: ${l2Text} (rho ${v3.regime.rho_bar.toFixed(2)}, hysteresis ${v3.regime.downgrade_streak_days}/3d); Macro window: ${v3.event_mask.macro_blackout ? "Blackout" : "Clear"}.`
          )
        : pickLang(language, "等待 L2 跨资产状态引擎返回…", "Awaiting L2 regime engine…"),
    },
    {
      step: pickLang(language, "L3 三策略", "L3 Pillars"),
      title: `S1:${v3?.strategy_summary.s1_kalman_cta.approved_count ?? 0} S2:${v3?.strategy_summary.s2_sector_crowding.approved_count ?? 0} S3:${v3?.strategy_summary.s3_options_vrp.approved_count ?? 0}`,
      sub: pickLang(language, "先验预算并行", "Prior Budgets"),
      ok: true,
      detail: v3
        ? pickLang(
            language,
            `S1 趋势 CTA（${Math.round(v3.config.budget_s1 * 100)}%）+ S2 11行业拥挤度（${Math.round(v3.config.budget_s2 * 100)}%）+ S3 欧式 ${v3.strategy_summary.s3_options_vrp.underlying} VRP（${Math.round(v3.config.budget_s3 * 100)}%），由 L2 自动调度。`,
            `S1 CTA (${Math.round(v3.config.budget_s1 * 100)}%) + S2 Sector (${Math.round(v3.config.budget_s2 * 100)}%) + S3 ${v3.strategy_summary.s3_options_vrp.underlying} VRP (${Math.round(v3.config.budget_s3 * 100)}%).`
          )
        : pickLang(language, "等待三策略信号汇总…", "Awaiting strategy signals…"),
    },
    {
      step: pickLang(language, "L4 硬风控", "L4 Risk"),
      title:
        v3?.risk_gate.mode === "NORMAL"
          ? pickLang(language, "正常放行", "NORMAL")
          : v3?.risk_gate.mode ?? pickLang(language, "待连", "Standby"),
      sub: pickLang(
        language,
        `放行 ${v3?.risk_gate.approved_count ?? 0} · 拦 ${v3?.risk_gate.rejected_count ?? 0}`,
        `OK ${v3?.risk_gate.approved_count ?? 0} · Blk ${v3?.risk_gate.rejected_count ?? 0}`
      ),
      ok: v3?.risk_gate.mode === "NORMAL",
      detail: v3
        ? pickLang(
            language,
            `Fail-Closed 独立硬风控：放行 ${v3.risk_gate.approved_count} 笔，拦截 ${v3.risk_gate.rejected_count} 笔，剩余现金/短债防御 ${((v3.residual_cash_weight ?? 0) * 100).toFixed(1)}%。`,
            `Fail-Closed Risk Gate: ${v3.risk_gate.approved_count} approved, ${v3.risk_gate.rejected_count} blocked, residual cash ${((v3.residual_cash_weight ?? 0) * 100).toFixed(1)}%.`
          )
        : pickLang(language, "等待硬风控评估…", "Awaiting risk gate…"),
    },
    {
      step: pickLang(language, "L5 执行层", "L5 Exec"),
      title: v3?.kill_switch_active
        ? pickLang(language, "急停停机", "HALTED")
        : pickLang(language, "PAPER 自动", "PAPER Auto"),
      sub: pickLang(language, "LIVE 物理硬锁", "LIVE Locked"),
      ok: !v3?.kill_switch_active,
      detail: pickLang(
        language,
        "所有实盘下单通道物理硬锁，仅允许在 IBKR 模拟盘与零券商前向仿真账本全自动运行。",
        "LIVE order routing is permanently hardware-locked; execution runs autonomously in PAPER & forward-sim only."
      ),
    },
  ];

  const cardBg = isLight
    ? "bg-white border-slate-200/90"
    : "bg-[#142235]/95 border-[#263A50]";
  const insetBg = isLight
    ? "bg-slate-50 border-slate-200"
    : "bg-[#0E1928] border-[#263A50]";

  const activePt =
    hoverIdx !== null && chartData.pts[hoverIdx]
      ? chartData.pts[hoverIdx]
      : chartData.pts[chartData.pts.length - 1] ?? null;

  return (
    <div className="flex-1 flex flex-col gap-2 overflow-y-auto pr-0.5 min-h-0">
      {/* Row 1: Compact 5-Node Real v3.0 Decision Pipeline */}
      <div className={`rounded-lg border p-2.5 ${cardBg}`}>
        <div className="flex items-center justify-between gap-2 mb-2 flex-wrap">
          <div className="flex items-center gap-2">
            <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[10px] font-semibold ${l2BadgeClass}`}>
              {l2Level === "RED" ? <ShieldAlert className="w-3 h-3" /> : <ShieldCheck className="w-3 h-3" />}
              {l2Text}
            </span>
            <span className={`text-[11px] font-semibold ${isLight ? "text-slate-700" : "text-[#F2F6FA]"}`}>
              {pickLang(language, "v3.0 实时自动决策链路", "v3.0 Live Decision Pipeline")}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => void loadAll()}
              disabled={busy}
              className={`px-2 py-0.5 rounded border text-[10px] inline-flex items-center gap-1 cursor-pointer transition ${
                isLight
                  ? "bg-slate-100 hover:bg-slate-200 border-slate-300 text-slate-700"
                  : "bg-[#192B40] hover:bg-[#1D3046] border-[#3B5874] text-[#A7B5C5]"
              }`}
            >
              <RefreshCw className={`w-3 h-3 ${busy ? "animate-spin" : ""}`} />
              {pickLang(language, "刷新", "Sync")}
            </button>
            {onOpenQts && (
              <button
                type="button"
                onClick={onOpenQts}
                className="px-2 py-0.5 rounded bg-[#438CE8] hover:bg-[#347DD7] text-white fcos-keep-color text-[10px] font-medium inline-flex items-center gap-1 cursor-pointer transition"
              >
                {pickLang(language, "进入 QTS v3.0", "Open QTS v3.0")}
                <ArrowUpRight className="w-3 h-3" />
              </button>
            )}
          </div>
        </div>

        <div className="grid grid-cols-5 gap-1.5">
          {pipelineNodes.map((n, i) => (
            <button
              key={n.step}
              type="button"
              onClick={() => setSelectedNode(i)}
              className={`rounded-md border px-2 py-1.5 text-left cursor-pointer transition ${
                selectedNode === i
                  ? isLight
                    ? "bg-blue-50 border-blue-500 shadow-sm"
                    : "bg-[#192B40] border-[#28B8C7] shadow-[inset_3px_0_0_#28B8C7]"
                  : insetBg
              }`}
            >
              <div className={`text-[9px] font-mono ${isLight ? "text-slate-500" : "text-[#718398]"}`}>{n.step}</div>
              <div className={`text-[11px] font-bold truncate ${isLight ? "text-slate-900" : "text-[#F2F6FA]"}`}>{n.title}</div>
              <div className={`text-[9px] font-mono truncate ${n.ok ? posText : warnText}`}>{n.sub}</div>
            </button>
          ))}
        </div>
        <div className={`mt-1.5 px-2.5 py-1.5 rounded border text-[11px] ${insetBg} ${isLight ? "text-slate-600" : "text-[#A7B5C5]"}`}>
          {pipelineNodes[selectedNode]?.detail}
        </div>
      </div>

      {/* Row 2: Cumulative Equity Curve vs SPY Dashed Benchmark */}
      <div className={`rounded-lg border p-2.5 ${cardBg}`}>
        <div className="flex items-center justify-between gap-2 mb-1.5 flex-wrap">
          <div>
            <span className={`text-xs font-semibold ${isLight ? "text-slate-800" : "text-[#F2F6FA]"}`}>
              {pickLang(language, "累计收益曲线 vs SPY 基准", "Cumulative Equity vs SPY")}
            </span>
            <span className={`ml-2 text-[10px] ${isLight ? "text-slate-500" : "text-[#718398]"}`}>
              {chartData.mode === "sim"
                ? pickLang(
                    language,
                    `窗口 ${chartData.pts.length} 交易日 · 前向仿真 ${chartData.simDays} 日`,
                    `${chartData.pts.length}d Window · ${chartData.simDays}d Sim`
                  )
                : chartData.mode === "bench"
                ? pickLang(language, `SPY 真实基准（${chartData.pts.length} 交易日 · 仿真积累中）`, `SPY Real Benchmark (${chartData.pts.length}d)`)
                : pickLang(language, "等待 QTS 数据湖", "Awaiting DataLake")}
            </span>
          </div>
          <div className="flex items-center gap-2.5 flex-wrap">
            <span className="inline-flex items-center gap-3 text-[10px] font-mono">
              <span className="inline-flex items-center gap-1">
                <i className="inline-block w-3 h-[2px] bg-[#20C997] rounded" />
                <span className={isLight ? "text-slate-600" : "text-[#A7B5C5]"}>{pickLang(language, "策略净值", "Strategy")}</span>
              </span>
              <span className="inline-flex items-center gap-1">
                <i className="inline-block w-3 h-0 border-t-[2px] border-dashed border-[#438CE8]" />
                <span className={isLight ? "text-slate-600" : "text-[#A7B5C5]"}>SPY</span>
              </span>
            </span>
            {activePt && (
              <span className="text-[10px] font-mono tabular-nums flex items-center gap-2">
                <span className={isLight ? "text-slate-500" : "text-[#718398]"}>{activePt.date}</span>
                {activePt.strat !== null && (
                  <span className={activePt.strat >= 0 ? `${posText} font-semibold` : `${negText} font-semibold`}>
                    {pickLang(language, "策略", "Strat")} {activePt.strat >= 0 ? "+" : ""}{activePt.strat.toFixed(2)}%
                    {" "}
                    (${Math.round(activePt.eq).toLocaleString("en-US")})
                  </span>
                )}
                {activePt.bench !== null && (
                  <span className="text-[#438CE8] font-semibold">
                    SPY {activePt.bench >= 0 ? "+" : ""}{activePt.bench.toFixed(2)}%
                  </span>
                )}
              </span>
            )}
            <div className={`inline-flex rounded border p-0.5 ${insetBg}`}>
              {(["1W", "1M", "3M", "1Y", "ALL"] as const).map((rk) => (
                <button
                  key={rk}
                  type="button"
                  onClick={() => {
                    setHoverIdx(null);
                    setRange(rk);
                  }}
                  className={`px-1.5 py-0.5 rounded text-[10px] font-mono cursor-pointer transition ${
                    range === rk
                      ? "bg-[#438CE8] text-white fcos-keep-color font-semibold"
                      : isLight
                      ? "text-slate-500 hover:text-slate-800"
                      : "text-[#718398] hover:text-[#F2F6FA]"
                  }`}
                >
                  {rk}
                </button>
              ))}
            </div>
          </div>
        </div>

        {chartData.pts.length >= 2 ? (
          <svg
            viewBox={`0 0 ${svgGeom.W} ${svgGeom.H}`}
            className="w-full h-[155px] block"
            onMouseLeave={() => setHoverIdx(null)}
            onMouseMove={(e) => {
              const svg = e.currentTarget;
              const ctm = svg.getScreenCTM();
              let rx: number;
              if (ctm && ctm.a !== 0) {
                rx = (e.clientX - ctm.e) / ctm.a;
              } else {
                const rect = svg.getBoundingClientRect();
                rx = ((e.clientX - rect.left) / Math.max(1, rect.width)) * svgGeom.W;
              }
              const frac = Math.max(0, Math.min(1, (rx - svgGeom.pad.l) / Math.max(1, svgGeom.cw)));
              setHoverIdx(Math.round(frac * (chartData.pts.length - 1)));
            }}
          >
            {[0, 0.25, 0.5, 0.75, 1].map((f) => {
              const y = svgGeom.pad.t + f * svgGeom.ch;
              const v = svgGeom.hi - f * (svgGeom.hi - svgGeom.lo);
              return (
                <g key={f}>
                  <line
                    x1={svgGeom.pad.l}
                    y1={y}
                    x2={svgGeom.W - svgGeom.pad.r}
                    y2={y}
                    stroke={isLight ? "#e2e8f0" : "#263A50"}
                    strokeWidth="1"
                  />
                  <text x={3} y={y + 3} fill={isLight ? "#64748b" : "#718398"} fontSize="9.5">
                    {v >= 0 ? "+" : ""}{v.toFixed(1)}%
                  </text>
                </g>
              );
            })}
            {svgGeom.bPath && <path d={svgGeom.bPath} fill="none" stroke="#438CE8" strokeWidth="1.8" strokeDasharray="5 4" />}
            {svgGeom.sPath && <path d={svgGeom.sPath} fill="none" stroke="#20C997" strokeWidth="2.3" />}
            {chartData.pts.length >= 2 && (
              <>
                <text x={svgGeom.pad.l} y={svgGeom.H - 4} fill={isLight ? "#64748b" : "#718398"} fontSize="9">
                  {chartData.pts[0].date}
                </text>
                <text
                  x={svgGeom.pad.l + svgGeom.cw / 2}
                  y={svgGeom.H - 4}
                  textAnchor="middle"
                  fill={isLight ? "#64748b" : "#718398"}
                  fontSize="9"
                >
                  {chartData.pts[Math.floor(chartData.pts.length / 2)].date}
                </text>
                <text
                  x={svgGeom.W - svgGeom.pad.r}
                  y={svgGeom.H - 4}
                  textAnchor="end"
                  fill={isLight ? "#64748b" : "#718398"}
                  fontSize="9"
                >
                  {chartData.pts[chartData.pts.length - 1].date}
                </text>
              </>
            )}
            {hoverIdx !== null && svgGeom.coords[hoverIdx] && (
              <g>
                <line
                  x1={svgGeom.coords[hoverIdx].x}
                  y1={svgGeom.pad.t}
                  x2={svgGeom.coords[hoverIdx].x}
                  y2={svgGeom.H - svgGeom.pad.b}
                  stroke={isLight ? "#94a3b8" : "#3B5874"}
                  strokeDasharray="3 3"
                />
                {svgGeom.coords[hoverIdx].sy !== null && (
                  <circle cx={svgGeom.coords[hoverIdx].x} cy={svgGeom.coords[hoverIdx].sy!} r="3.5" fill="#20C997" />
                )}
                {svgGeom.coords[hoverIdx].by !== null && (
                  <circle cx={svgGeom.coords[hoverIdx].x} cy={svgGeom.coords[hoverIdx].by!} r="3" fill="#438CE8" />
                )}
              </g>
            )}
          </svg>
        ) : (
          <div className={`h-[120px] flex items-center justify-center text-xs ${isLight ? "text-slate-400" : "text-[#718398]"}`}>
            {pickLang(language, "QTS 正在后台自动同步资产宇宙历史日线，稍候片刻即可展示真实曲线…", "Syncing Asset Universe history in background…")}
          </div>
        )}
      </div>

      {/* Row 3: Risk Limit Utilization Bars + Target Allocation Donut & Active Signals */}
      <div className="grid grid-cols-12 gap-2 flex-1 min-h-0">
        <div className={`col-span-6 rounded-lg border p-2.5 flex flex-col justify-between ${cardBg}`}>
          <div>
            <div className="flex items-center justify-between mb-2">
              <span className={`text-xs font-semibold ${isLight ? "text-slate-800" : "text-[#F2F6FA]"}`}>
                {pickLang(language, "风险限额安全余量", "Risk Limit Headroom")}
              </span>
              <span className={`inline-flex items-center gap-1 text-[10px] font-mono ${posText}`}>
                <Lock className="w-3 h-3" /> {pickLang(language, "后端硬风控只读锁定", "Server-Enforced")}
              </span>
            </div>
            <div className="space-y-2">
              {limitRows.map((r) => (
                <div key={r.label}>
                  <div className="flex items-center justify-between text-[10px] mb-1 font-mono tabular-nums">
                    <span className={isLight ? "text-slate-700" : "text-[#A7B5C5]"}>{r.label}</span>
                    <span className={isLight ? "text-slate-500" : "text-[#718398]"}>{r.val}</span>
                  </div>
                  <div className={`h-2 rounded-full overflow-hidden border ${insetBg}`}>
                    <div
                      className="h-full rounded-full transition-all duration-200"
                      style={{
                        width: `${Math.max(3, r.pct).toFixed(1)}%`,
                        background:
                          r.pct >= 80
                            ? "linear-gradient(90deg,#e86b4a,#F05B63)"
                            : r.pct >= 55
                            ? "linear-gradient(90deg,#F2B84B,#e88b3a)"
                            : "linear-gradient(90deg,#20C997,#438CE8)",
                      }}
                    />
                  </div>
                </div>
              ))}
            </div>
          </div>
          <div className={`mt-2 pt-2 border-t flex items-center justify-between text-[10px] ${isLight ? "border-slate-200 text-slate-500" : "border-[#263A50] text-[#718398]"}`}>
            <span>{pickLang(language, "严禁裸卖期权 · 单笔 ≤ 1.5% NAV", "Zero Naked Options · <=1.5% NAV")}</span>
            <span className={`${warnText} font-mono`}>{pickLang(language, "LIVE 物理硬锁", "LIVE Locked")}</span>
          </div>
        </div>

        <div className={`col-span-6 rounded-lg border p-2.5 flex flex-col justify-between ${cardBg}`}>
          <div className="flex items-center justify-between mb-1.5">
            <span className={`text-xs font-semibold ${isLight ? "text-slate-800" : "text-[#F2F6FA]"}`}>
              {pickLang(language, "当前放行仓位与现金防御", "Approved Weights & Cash")}
            </span>
            <span className={`text-[10px] font-mono ${isLight ? "text-slate-500" : "text-[#718398]"}`}>
              {pickLang(language, `放行 ${v3?.risk_gate.approved_count ?? 0} 笔`, `${v3?.risk_gate.approved_count ?? 0} active`)}
            </span>
          </div>

          <div className="flex items-center gap-4">
            <div className="w-[96px] h-[96px] rounded-full relative shrink-0" style={{ background: alloc.gradient }}>
              <div
                className={`absolute inset-[18px] rounded-full flex flex-col items-center justify-center font-mono tabular-nums ${
                  isLight ? "bg-white text-slate-900" : "bg-[#142235] text-[#F2F6FA]"
                }`}
              >
                <span className="text-xs font-bold">
                  {v3?.config.nav_usd
                    ? v3.config.nav_usd >= 100000
                      ? `$${(v3.config.nav_usd / 1000).toFixed(0)}K`
                      : `$${v3.config.nav_usd.toLocaleString()}`
                    : "$1M"}
                </span>
                <span className="text-[9px] opacity-60">{tierLabel}</span>
              </div>
            </div>
            <div className="flex-1 space-y-1 text-[11px] font-mono tabular-nums">
              {alloc.items.map((it) => (
                <div key={it.label} className="flex items-center justify-between">
                  <span className={isLight ? "text-slate-600" : "text-[#A7B5C5]"}>
                    <span className="inline-block w-2 h-2 rounded-full mr-1.5" style={{ background: it.color }} />
                    {it.label}
                  </span>
                  <strong className={isLight ? "text-slate-900" : "text-[#F2F6FA]"}>{it.pct.toFixed(1)}%</strong>
                </div>
              ))}
            </div>
          </div>

          <div className={`mt-2 pt-2 border-t flex items-center gap-1.5 flex-wrap ${isLight ? "border-slate-200" : "border-[#263A50]"}`}>
            {(v3?.approved_signals ?? []).filter((s) => s.direction !== 0).slice(0, 6).map((sig, i) => {
              const sym = sig.legs[0]?.instrument ?? "ETF";
              return (
                <button
                  key={`${sym}-${i}`}
                  type="button"
                  onClick={() => onClickTicker?.(sym)}
                  className={`px-1.5 py-0.5 rounded border text-[10px] font-mono cursor-pointer transition ${
                    sig.direction > 0
                      ? `bg-emerald-500/10 border-emerald-500/30 ${posText} hover:bg-emerald-500/20`
                      : `bg-rose-500/10 border-rose-500/30 ${negText} hover:bg-rose-500/20`
                  }`}
                >
                  {sig.direction > 0 ? "▲" : "▼"} {sym} {(Math.abs(sig.target_weight) * 100).toFixed(1)}%
                </button>
              );
            })}
            {(v3?.approved_signals ?? []).filter((s) => s.direction !== 0).length === 0 && (
              <span className={`text-[10px] ${isLight ? "text-slate-400" : "text-[#718398]"}`}>
                {pickLang(language, "当前为现金/短债防御状态（无新增高风险敞口）", "Defensive cash/SGOV posture")}
              </span>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
