import { useState } from "react";
import { Activity, AlertTriangle, RefreshCw, ShieldCheck, X } from "lucide-react";
import {
  BackendFullOverview,
  fetchBackendFullOverview,
  fetchQuantShadowDiagnostics,
  fetchQuantSpreadCheck,
  QuantShadowDiagnosticsResponse,
  SpreadDynamicsCheckResponse,
} from "../api/client";
import type { BriefingEntry, GraphRelationItem } from "../data/fcosData";
import { AppLanguage, pickLang } from "../i18n/translations";
import { evaluateBriefingReliability } from "../utils/quantReliability";

interface BriefingReliabilityCardProps {
  language?: AppLanguage;
  item: BriefingEntry;
  relations?: GraphRelationItem[];
}

/**
 * 嵌入 CommandCenterView 详情区：五维非聚合可信度与流动性代理诊断（不输出实盘仓位）。
 */
export function BriefingReliabilityCard({
  language = "zh-CN",
  item,
  relations = [],
}: BriefingReliabilityCardProps) {
  const profile = evaluateBriefingReliability(item, relations);
  const betaMethod = item.beta_estimate_method ?? "static";
  const betaStatus = item.beta_quality_status ?? "ok";

  const liqCls =
    profile.liquidity_risk === "high_low_liquidity"
      ? "bg-rose-500/15 text-rose-300 border-rose-500/40"
      : profile.liquidity_risk === "elevated"
        ? "bg-amber-500/15 text-amber-300 border-amber-500/40"
        : "bg-emerald-500/15 text-emerald-300 border-emerald-500/40";

  const liqLabel =
    profile.liquidity_risk === "high_low_liquidity"
      ? pickLang(language, "高（低流动性）", "High (Thin Liq)")
      : profile.liquidity_risk === "elevated"
        ? pickLang(language, "偏高（冲击预警）", "Elevated (Impact)")
        : pickLang(language, "正常", "Low");

  return (
    <div className="rounded-lg bg-slate-900/70 border border-indigo-500/30 p-3 space-y-2 text-xs">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <span className="font-mono font-bold text-indigo-300 flex items-center gap-1.5">
          <ShieldCheck className="w-3.5 h-3.5" />
          {pickLang(
            language,
            "五维可信度与微结构诊断（v2.1 · 纯研究非仓位）",
            "5D Reliability & Microstructure (v2.1 · Research Only)"
          )}
        </span>
        <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-800 border border-slate-700 text-slate-300">
          Beta: {betaMethod} ({betaStatus})
        </span>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-5 gap-1.5 font-mono text-[10px]">
        <div className="rounded bg-slate-950/60 border border-slate-700/60 px-2 py-1.5">
          <div className="text-slate-400">{pickLang(language, "校准状态", "Calibration")}</div>
          <div className="text-amber-300 font-bold mt-0.5">{profile.forecast_reliability}</div>
        </div>
        <div className="rounded bg-slate-950/60 border border-slate-700/60 px-2 py-1.5">
          <div className="text-slate-400">{pickLang(language, "收益基准", "Ret Quality")}</div>
          <div className="text-slate-200 font-bold mt-0.5">{profile.expected_return_quality}</div>
        </div>
        <div className={`rounded border px-2 py-1.5 ${liqCls}`}>
          <div className="opacity-80">{pickLang(language, "流动性风险", "Liquidity")}</div>
          <div className="font-bold mt-0.5">{liqLabel}</div>
        </div>
        <div className="rounded bg-slate-950/60 border border-slate-700/60 px-2 py-1.5">
          <div className="text-slate-400">{pickLang(language, "证据等级", "Evidence")}</div>
          <div className="text-cyan-300 font-bold mt-0.5">Tier {profile.evidence_quality}</div>
        </div>
        <div className="rounded bg-slate-950/60 border border-slate-700/60 px-2 py-1.5">
          <div className="text-slate-400">{pickLang(language, "体制熵", "Regime Ent")}</div>
          <div className="text-slate-200 font-bold mt-0.5">
            {profile.regime_uncertainty !== null
              ? profile.regime_uncertainty.toFixed(2)
              : pickLang(language, "待观测", "N/A")}
          </div>
        </div>
      </div>

      {profile.caveats.length > 0 && (
        <div className="space-y-0.5 pt-1 border-t border-slate-800/80 text-[10px] font-mono text-slate-400">
          {profile.caveats.slice(0, 3).map((note, idx) => (
            <div key={idx} className="flex items-start gap-1">
              <AlertTriangle className="w-3 h-3 text-amber-400 shrink-0 mt-0.5" />
              <span>{note}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

interface QuantShadowModalProps {
  open: boolean;
  onClose: () => void;
  language?: AppLanguage;
  onToast?: (msg: string) => void;
}

const DEFAULT_OFFLINE_DIAGNOSTICS: QuantShadowDiagnosticsResponse = {
  generated_at: "OFFLINE_PREVIEW",
  active_quant_config: {
    shadow_mode_enabled: true,
    beta_estimator: "static",
    beta_min_observations: 20,
    beta_rolling_window: 60,
    hmm_enabled_in_shadow: true,
    hmm_n_states: 3,
    calibration_min_ess: 60,
    calibration_min_total_samples: 150,
  },
  shadow_config_version: null,
  calibration_readiness: {
    is_ready: false,
    total_samples: 0,
    effective_sample_size: 0,
    min_total_samples: 150,
    min_ess: 60,
    positive_hits: 0,
    negative_misses: 0,
    distinct_regimes: [],
    blockers: [
      "当前处于桌面本地离线预览模式；点击右上角“同步本地 FCOS API”可拉取实时 PostgreSQL/SQLite Shadow 观测记录。",
    ],
  },
  latest_regimes: [],
  latest_beta_comparisons: [],
};

/**
 * 市场体制观测、四组 Beta Shadow 对比与校准器 ESS 就绪度弹窗（显式按需连接本地 API，零冷启动超时）。
 */
export function QuantShadowModal({
  open,
  onClose,
  language = "zh-CN",
  onToast,
}: QuantShadowModalProps) {
  const [apiBase, setApiBase] = useState("http://127.0.0.1:8000");
  const [loading, setLoading] = useState(false);
  const [liveMode, setLiveMode] = useState(false);
  const [data, setData] = useState<QuantShadowDiagnosticsResponse>(DEFAULT_OFFLINE_DIAGNOSTICS);
  const [spreadA, setSpreadA] = useState("NVDA");
  const [spreadB, setSpreadB] = useState("TSM");
  const [spreadLoading, setSpreadLoading] = useState(false);
  const [spreadResult, setSpreadResult] = useState<SpreadDynamicsCheckResponse | null>(null);
  const [spreadError, setSpreadError] = useState<string | null>(null);
  const [backendOverview, setBackendOverview] = useState<BackendFullOverview | null>(null);

  if (!open) return null;

  const handleSpreadCheck = async (customA?: string, customB?: string) => {
    const a = (customA ?? spreadA).trim().toUpperCase();
    const b = (customB ?? spreadB).trim().toUpperCase();
    if (!a || !b) return;
    if (customA) setSpreadA(a);
    if (customB) setSpreadB(b);
    setSpreadLoading(true);
    setSpreadError(null);
    try {
      const res = await fetchQuantSpreadCheck(a, b, apiBase);
      setSpreadResult(res);
    } catch (err) {
      setSpreadResult(null);
      setSpreadError(
        pickLang(
          language,
          `无法连接 ${apiBase}/api/quant/spread-check（${err instanceof Error ? err.message : "连接失败"}）`,
          `Cannot reach ${apiBase}/api/quant/spread-check`
        )
      );
    } finally {
      setSpreadLoading(false);
    }
  };

  const handleSync = async () => {
    setLoading(true);
    try {
      const [resp, overview] = await Promise.all([
        fetchQuantShadowDiagnostics(apiBase),
        fetchBackendFullOverview(apiBase),
      ]);
      setData(resp);
      setBackendOverview(overview);
      setLiveMode(true);
      onToast?.(
        pickLang(
          language,
          "已同步本地 FCOS FastAPI 全量概览与 v2.1 Shadow 量化诊断数据",
          "Synced FCOS FastAPI overview & v2.1 Shadow diagnostics"
        )
      );
    } catch (err) {
      setLiveMode(false);
      setBackendOverview(null);
      onToast?.(
        pickLang(
          language,
          `无法连接 ${apiBase}（${err instanceof Error ? err.message : "连接失败"}），保持本地安全预览模式`,
          `Cannot reach ${apiBase}; staying in offline preview`
        )
      );
    } finally {
      setLoading(false);
    }
  };

  const readiness = data.calibration_readiness;

  return (
    <div
      className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-4xl max-h-[85vh] overflow-y-auto rounded-xl bg-[var(--bg-panel)] border border-[#00D9FF]/40 shadow-2xl p-4 space-y-4 text-xs"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-2.5 flex-wrap">
          <div className="flex items-center gap-2">
            <Activity className="w-4 h-4 text-[var(--accent-cyan)]" />
            <span className="font-mono font-bold text-sm text-[var(--text-primary)]">
              {pickLang(
                language,
                "西蒙斯量化 Shadow 观测面板（v2.1 · 仅观测不控权）",
                "Quant Shadow Diagnostics (v2.1 · Observe-Only)"
              )}
            </span>
            <span
              className={`px-2 py-0.5 rounded font-mono text-[10px] border ${
                liveMode
                  ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/40"
                  : "bg-slate-700/40 text-slate-300 border-slate-600/50"
              }`}
            >
              {liveMode ? "LIVE API" : "OFFLINE PREVIEW"}
            </span>
          </div>

          <div className="flex items-center gap-2">
            <input
              type="text"
              value={apiBase}
              onChange={(e) => setApiBase(e.target.value)}
              className="w-44 px-2 py-1 rounded bg-[var(--bg-elevated)] border border-[var(--border-subtle)] text-[10px] font-mono text-[var(--text-primary)]"
              title="FCOS FastAPI 地址"
            />
            <button
              type="button"
              disabled={loading}
              onClick={handleSync}
              className="px-2.5 py-1 rounded bg-[#00D9FF]/15 hover:bg-[#00D9FF]/25 border border-[#00D9FF]/45 text-[var(--accent-cyan)] text-[10px] font-mono font-bold flex items-center gap-1 cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3 h-3 ${loading ? "animate-spin" : ""}`} />
              {pickLang(language, "同步本地 API", "Sync Local API")}
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-1 rounded hover:bg-[var(--bg-elevated)] text-[var(--text-secondary)] cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* 1. 校准器多维解锁门控（ESS + 总样本 + 体制覆盖） */}
        <div className="rounded-lg bg-[var(--bg-elevated)] border border-[var(--border-subtle)] p-3 space-y-2">
          <div className="flex items-center justify-between flex-wrap gap-2">
            <span className="font-mono font-bold text-[var(--accent-cyan)]">
              1. 统一信号融合与概率校准器多维准入门槛（Stage 3）
            </span>
            <span
              className={`px-2 py-0.5 rounded font-mono text-[10px] border ${
                readiness.is_ready
                  ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/40"
                  : "bg-amber-500/15 text-amber-300 border-amber-500/40"
              }`}
            >
              {readiness.is_ready ? "READY FOR SHADOW" : "LOCKED (UNCALIBRATED HEURISTIC)"}
            </span>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 font-mono text-[11px]">
            <div className="rounded bg-[var(--bg-panel)] border border-[var(--border-subtle)] p-2">
              <div className="text-[10px] text-[var(--text-muted)]">有效独立样本 (ESS)</div>
              <div className="font-bold text-[var(--text-primary)] mt-0.5">
                {readiness.effective_sample_size.toFixed(1)} / {readiness.min_ess}
              </div>
            </div>
            <div className="rounded bg-[var(--bg-panel)] border border-[var(--border-subtle)] p-2">
              <div className="text-[10px] text-[var(--text-muted)]">已结算总样本</div>
              <div className="font-bold text-[var(--text-primary)] mt-0.5">
                {readiness.total_samples} / {readiness.min_total_samples}
              </div>
            </div>
            <div className="rounded bg-[var(--bg-panel)] border border-[var(--border-subtle)] p-2">
              <div className="text-[10px] text-[var(--text-muted)]">命中 / 未命中</div>
              <div className="font-bold text-[var(--text-primary)] mt-0.5">
                {readiness.positive_hits} / {readiness.negative_misses}
              </div>
            </div>
            <div className="rounded bg-[var(--bg-panel)] border border-[var(--border-subtle)] p-2">
              <div className="text-[10px] text-[var(--text-muted)]">当前生产 Beta 估计器</div>
              <div className="font-bold text-[var(--accent-emerald)] mt-0.5">
                {data.active_quant_config.beta_estimator}
                {data.shadow_config_version ? ` (Shadow v${data.shadow_config_version})` : ""}
              </div>
            </div>
          </div>
          {readiness.blockers.length > 0 && (
            <div className="text-[10px] font-mono text-amber-300/90 space-y-0.5 pt-1">
              {readiness.blockers.map((b, i) => (
                <div key={i}>• {b}</div>
              ))}
            </div>
          )}
        </div>

        {/* 2. 市场体制基准 vs 因果前向 HMM */}
        <div className="rounded-lg bg-[var(--bg-elevated)] border border-[var(--border-subtle)] p-3 space-y-2">
          <div className="font-mono font-bold text-[var(--accent-cyan)]">
            2. 市场隐藏体制观测（滚动波动分位基准 vs 纯因果前向 HMM）
          </div>
          {data.latest_regimes.length === 0 ? (
            <div className="text-[11px] font-mono text-[var(--text-muted)]">
              暂无已入库的 Shadow 体制快照（运行 F1/F2 盘前预测后自动写入 predictions.shadow_outputs_json）。
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left font-mono text-[11px] border-collapse">
                <thead>
                  <tr className="border-b border-[var(--border-subtle)] text-[var(--text-muted)]">
                    <th className="py-1 pr-2">Ticker</th>
                    <th className="py-1 pr-2">波动分位基准</th>
                    <th className="py-1 pr-2">EWMA Vol</th>
                    <th className="py-1 pr-2">因果 HMM 主态</th>
                    <th className="py-1 pr-2">体制熵</th>
                    <th className="py-1">质量状态</th>
                  </tr>
                </thead>
                <tbody>
                  {data.latest_regimes.map((r) => (
                    <tr key={r.ticker} className="border-b border-[var(--border-subtle)]/40">
                      <td className="py-1.5 pr-2 font-bold text-[var(--accent-cyan)]">{r.ticker}</td>
                      <td className="py-1.5 pr-2">{r.vol_quantile_regime}</td>
                      <td className="py-1.5 pr-2">{(r.ewma_volatility * 100).toFixed(2)}%</td>
                      <td className="py-1.5 pr-2">{r.hmm_dominant_regime}</td>
                      <td className="py-1.5 pr-2">
                        {r.regime_uncertainty !== null ? r.regime_uncertainty.toFixed(2) : "—"}
                      </td>
                      <td className="py-1.5">{r.quality_status}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* 3. 四组 Beta Shadow 对比 */}
        <div className="rounded-lg bg-[var(--bg-elevated)] border border-[var(--border-subtle)] p-3 space-y-2">
          <div className="font-mono font-bold text-[var(--accent-cyan)]">
            3. 四组 Beta 估计器 Shadow 同台对照（Static / Rolling OLS / Vasicek 收缩 / 先验 Kalman）
          </div>
          {data.latest_beta_comparisons.length === 0 ? (
            <div className="text-[11px] font-mono text-[var(--text-muted)]">
              暂无已入库的 Beta 对比快照（短历史 IPO 标的将显式标记 insufficient_history，不静默回退 1.0）。
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left font-mono text-[11px] border-collapse">
                <thead>
                  <tr className="border-b border-[var(--border-subtle)] text-[var(--text-muted)]">
                    <th className="py-1 pr-2">Pair</th>
                    <th className="py-1 pr-2">对齐样本</th>
                    <th className="py-1 pr-2">Static</th>
                    <th className="py-1 pr-2">Rolling OLS</th>
                    <th className="py-1 pr-2">Vasicek 收缩</th>
                    <th className="py-1">Kalman 先验</th>
                  </tr>
                </thead>
                <tbody>
                  {data.latest_beta_comparisons.map((b) => {
                    const fmt = (m: "static" | "rolling_ols" | "vasicek_shrunk" | "kalman_prior") => {
                      const e = b.estimates[m];
                      if (!e) return "—";
                      if (e.quality_status !== "ok" || e.prior_beta === null) {
                        return e.quality_status;
                      }
                      return e.prior_beta.toFixed(3);
                    };
                    return (
                      <tr key={b.ticker} className="border-b border-[var(--border-subtle)]/40">
                        <td className="py-1.5 pr-2 font-bold text-[var(--accent-cyan)]">
                          {b.ticker}/{b.benchmark_ticker}
                        </td>
                        <td className="py-1.5 pr-2">{b.aligned_observations}d</td>
                        <td className="py-1.5 pr-2">{fmt("static")}</td>
                        <td className="py-1.5 pr-2">{fmt("rolling_ols")}</td>
                        <td className="py-1.5 pr-2">{fmt("vasicek_shrunk")}</td>
                        <td className="py-1.5">{fmt("kalman_prior")}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* 4. 经平稳性检验的价差动力学查验（与 SCIIE 业务时滞分列） */}
        <div className="rounded-lg bg-[var(--bg-elevated)] border border-[var(--border-subtle)] p-3 space-y-2.5">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <span className="font-mono font-bold text-[var(--accent-cyan)]">
              4. 经平稳性检验的价差动力学查验（ADF + OU 半衰期 · 独立于 SCIIE 业务时滞）
            </span>
            <div className="flex items-center gap-1 flex-wrap">
              {(
                [
                  ["NVDA", "TSM"],
                  ["ASML", "TSM"],
                  ["MU", "SKHYN"],
                  ["QQQ", "SPY"],
                ] as const
              ).map(([a, b]) => (
                <button
                  key={`${a}-${b}`}
                  type="button"
                  onClick={() => handleSpreadCheck(a, b)}
                  className="px-1.5 py-0.5 rounded bg-[var(--bg-panel)] hover:border-[#00D9FF]/50 border border-[var(--border-subtle)] text-[10px] font-mono text-[var(--text-secondary)] cursor-pointer"
                >
                  {a}/{b}
                </button>
              ))}
            </div>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            <input
              type="text"
              value={spreadA}
              onChange={(e) => setSpreadA(e.target.value.toUpperCase())}
              className="w-24 px-2 py-1 rounded bg-[var(--bg-panel)] border border-[var(--border-subtle)] font-mono text-[11px] text-[var(--text-primary)]"
              placeholder="Ticker A"
            />
            <span className="font-mono text-[var(--text-muted)]">vs</span>
            <input
              type="text"
              value={spreadB}
              onChange={(e) => setSpreadB(e.target.value.toUpperCase())}
              className="w-24 px-2 py-1 rounded bg-[var(--bg-panel)] border border-[var(--border-subtle)] font-mono text-[11px] text-[var(--text-primary)]"
              placeholder="Ticker B"
            />
            <button
              type="button"
              disabled={spreadLoading}
              onClick={() => handleSpreadCheck()}
              className="px-2.5 py-1 rounded bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/40 text-emerald-300 font-mono text-[10px] font-bold cursor-pointer disabled:opacity-50"
            >
              {spreadLoading ? "检验中..." : "检验平稳性与半衰期"}
            </button>
          </div>

          {spreadError && (
            <div className="text-[10px] font-mono text-amber-300">{spreadError}</div>
          )}

          {spreadResult && (
            <div className="rounded bg-[var(--bg-panel)] border border-[var(--border-subtle)] p-2.5 space-y-1.5 font-mono text-[11px]">
              <div className="flex items-center justify-between flex-wrap gap-2">
                <span className="font-bold text-[var(--text-primary)]">
                  {spreadResult.ticker_a} / {spreadResult.ticker_b}（{spreadResult.n_observations} 交易日）
                </span>
                <span
                  className={`px-2 py-0.5 rounded text-[10px] border ${
                    spreadResult.status === "estimable"
                      ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/40"
                      : "bg-amber-500/15 text-amber-300 border-amber-500/40"
                  }`}
                >
                  {spreadResult.status}
                </span>
              </div>
              {spreadResult.status === "estimable" ? (
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[10px]">
                  <div>
                    <span className="text-[var(--text-muted)]">对冲比率: </span>
                    <strong>{spreadResult.hedge_ratio?.toFixed(3) ?? "—"}</strong>
                  </div>
                  <div>
                    <span className="text-[var(--text-muted)]">ADF t / 5%临界: </span>
                    <strong>
                      {spreadResult.adf_t_stat?.toFixed(2) ?? "—"} /{" "}
                      {spreadResult.adf_critical_5pct?.toFixed(2) ?? "—"}
                    </strong>
                  </div>
                  <div>
                    <span className="text-[var(--text-muted)]">统计半衰期: </span>
                    <strong className="text-emerald-300">
                      {spreadResult.half_life_days !== null
                        ? `${spreadResult.half_life_days.toFixed(1)} 日`
                        : "—"}
                    </strong>
                  </div>
                  <div>
                    <span className="text-[var(--text-muted)]">当前价差 Z: </span>
                    <strong>
                      {spreadResult.current_spread_zscore !== null
                        ? `${spreadResult.current_spread_zscore.toFixed(2)} σ`
                        : "—"}
                    </strong>
                  </div>
                </div>
              ) : (
                <div className="text-[10px] text-amber-300">
                  原因：{spreadResult.not_estimable_reason ?? "不满足平稳性或稳定性条件"}
                </div>
              )}
              <div className="text-[10px] text-[var(--text-muted)]">
                注：{spreadResult.interpretation_note}
              </div>
            </div>
          )}
        </div>

        {/* 5. 本地 FastAPI 全量只读状态总览（显式按需同步） */}
        {backendOverview && (
          <div className="rounded-lg bg-[var(--bg-elevated)] border border-[var(--border-subtle)] p-3 space-y-2">
            <div className="flex items-center justify-between flex-wrap gap-2">
              <span className="font-mono font-bold text-[var(--accent-cyan)]">
                5. 本地 FastAPI 全库运行概览（实时同步）
              </span>
              {backendOverview.health && (
                <span className="text-[10px] font-mono text-emerald-300">
                  ENV: {backendOverview.health.env} · 预算已用 $
                  {backendOverview.health.budget.spent_today_usd.toFixed(2)} / $
                  {backendOverview.health.budget.daily_limit_usd.toFixed(2)}
                </span>
              )}
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 font-mono text-[11px]">
              <div className="rounded bg-[var(--bg-panel)] border border-[var(--border-subtle)] p-2">
                <div className="text-[10px] text-[var(--text-muted)]">研究资产宇宙</div>
                <div className="font-bold text-[var(--text-primary)] mt-0.5">
                  {backendOverview.universeTotal}
                </div>
              </div>
              <div className="rounded bg-[var(--bg-panel)] border border-[var(--border-subtle)] p-2">
                <div className="text-[10px] text-[var(--text-muted)]">行业标签树</div>
                <div className="font-bold text-[var(--text-primary)] mt-0.5">
                  {backendOverview.tagTotal}
                </div>
              </div>
              <div className="rounded bg-[var(--bg-panel)] border border-[var(--border-subtle)] p-2">
                <div className="text-[10px] text-[var(--text-muted)]">供应链关系图</div>
                <div className="font-bold text-[var(--text-primary)] mt-0.5">
                  {backendOverview.relationTotal}
                </div>
              </div>
              <div className="rounded bg-[var(--bg-panel)] border border-[var(--border-subtle)] p-2">
                <div className="text-[10px] text-[var(--text-muted)]">预测 / 已结算</div>
                <div className="font-bold text-[var(--text-primary)] mt-0.5">
                  {backendOverview.predictionTotal} /{" "}
                  {backendOverview.evaluations?.settled_count ?? 0}
                </div>
              </div>
              <div className="rounded bg-[var(--bg-panel)] border border-[var(--border-subtle)] p-2">
                <div className="text-[10px] text-[var(--text-muted)]">配置版本数</div>
                <div className="font-bold text-[var(--text-primary)] mt-0.5">
                  {backendOverview.configs.length}
                </div>
              </div>
            </div>
            {backendOverview.latestBriefingTitle && (
              <div className="text-[10px] font-mono text-[var(--text-muted)]">
                最新入库简报：{backendOverview.latestBriefingTitle}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
