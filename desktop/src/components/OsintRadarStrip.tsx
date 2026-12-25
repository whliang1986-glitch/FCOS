import { useCallback, useEffect, useState } from "react";
import { Activity, ExternalLink, Radar, RefreshCw, TrendingUp } from "lucide-react";
import { fetchOsintRadarSnapshot, OsintRadarSnapshot } from "../utils/qtsBridge";
import { openSafeExternalUrl } from "../utils/urlSafety";

interface OsintRadarStripProps {
  symbols: string[];
  onClickTicker: (ticker: string) => void;
  onAlertCountChange?: (count: number) => void;
}

function fmtUsdCompact(v: number): string {
  if (!Number.isFinite(v) || v <= 0) return "$0";
  if (v >= 1_000_000) return `$${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 1_000) return `$${(v / 1_000).toFixed(0)}K`;
  return `$${v.toFixed(0)}`;
}

export function OsintRadarStrip({
  symbols,
  onClickTicker,
  onAlertCountChange,
}: OsintRadarStripProps) {
  const [snap, setSnap] = useState<OsintRadarSnapshot | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(
    async (force = false) => {
      setLoading(true);
      try {
        const res = await fetchOsintRadarSnapshot(symbols.slice(0, 6), force);
        if (res) {
          setSnap(res);
          try {
            sessionStorage.setItem("fcos_osint_radar_cache_v1", JSON.stringify(res));
          } catch {
            // ignore quota
          }
          const alerts =
            res.polymarket.filter((p) => p.is_alert).length +
            res.gdelt_pulses.filter((g) => g.spike_level === "SURGE").length;
          onAlertCountChange?.(alerts);
        }
      } finally {
        setLoading(false);
      }
    },
    [symbols, onAlertCountChange]
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  const polyList = snap?.polymarket ?? [];
  const gdeltList = snap?.gdelt_pulses ?? [];

  return (
    <div className="hud-panel rounded-xl p-3 border border-cyan-500/25 shrink-0">
      <div className="flex items-center justify-between gap-2 mb-2.5">
        <div className="flex items-center gap-2 text-xs font-mono">
          <Radar className="w-3.5 h-3.5 text-cyan-400" />
          <span className="font-bold text-cyan-200">
            开源情报雷达 · Polymarket 预测赔率 & GDELT 2.0 叙事脉冲
          </span>
          {snap?.sources && snap.sources.length > 0 && (
            <span className="text-[10px] text-slate-400">
              （{snap.sources.join(" · ")} · 异动自动参与多源共振评分）
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={() => void load(true)}
          disabled={loading}
          className="px-2 py-0.5 rounded bg-slate-900/80 hover:bg-slate-800 border border-slate-700 text-[11px] font-mono text-cyan-300 flex items-center gap-1 cursor-pointer disabled:opacity-50"
        >
          <RefreshCw className={`w-3 h-3 ${loading ? "animate-spin" : ""}`} />
          {loading ? "拉取中..." : "刷新雷达"}
        </button>
      </div>

      <div className="grid grid-cols-12 gap-3">
        {/* Left: Polymarket Prediction Market Odds */}
        <div className="col-span-7 rounded-lg bg-slate-950/60 border border-slate-800/80 p-2.5">
          <div className="flex items-center justify-between text-[11px] font-mono text-slate-400 mb-2">
            <span className="flex items-center gap-1 text-violet-300 font-semibold">
              <TrendingUp className="w-3 h-3" /> Polymarket 宏观/政策实时赔率 ({polyList.length})
            </span>
            <span>24h 赔率 Δ ≥ 5% 自动标红预警</span>
          </div>
          {polyList.length === 0 ? (
            <div className="text-[11px] font-mono text-slate-500 py-3 text-center">
              {loading ? "正在连接 Polymarket Gamma 公共接口..." : snap?.error || "暂无高流动性宏观预测合约"}
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-2 max-h-44 overflow-y-auto pr-1">
              {polyList.slice(0, 6).map((pm) => {
                const deltaUp = pm.change_24h_pct >= 0;
                return (
                  <div
                    key={pm.id}
                    className={`rounded-md p-2 border text-[11px] transition ${
                      pm.is_alert
                        ? "bg-amber-950/25 border-amber-500/45"
                        : "bg-slate-900/60 border-slate-800"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1 font-mono text-[10px] mb-1">
                      <span className="px-1.5 py-0.2 rounded bg-violet-500/15 text-violet-300 border border-violet-500/30">
                        {pm.category}
                      </span>
                      <span className="text-slate-400">24h量 {fmtUsdCompact(pm.volume_24h_usd)}</span>
                    </div>
                    <div
                      className="text-slate-200 font-medium line-clamp-2 leading-snug mb-1.5 cursor-pointer hover:text-cyan-300"
                      title={pm.question}
                      onClick={() => openSafeExternalUrl(pm.url)}
                    >
                      {pm.question}
                    </div>
                    <div className="flex items-center justify-between gap-2 font-mono">
                      <div className="flex items-center gap-1.5">
                        <span className="text-cyan-300 font-bold">Yes {pm.yes_prob_pct.toFixed(1)}%</span>
                        <span
                          className={`px-1 rounded text-[10px] ${
                            pm.is_alert
                              ? deltaUp
                                ? "bg-emerald-500/20 text-emerald-300 font-bold"
                                : "bg-rose-500/20 text-rose-300 font-bold"
                              : "text-slate-400"
                          }`}
                        >
                          {deltaUp ? "+" : ""}
                          {pm.change_24h_pct.toFixed(1)}%
                        </span>
                      </div>
                      <div className="flex items-center gap-1">
                        {pm.related_tickers.slice(0, 2).map((tk) => (
                          <button
                            key={tk}
                            type="button"
                            onClick={() => onClickTicker(tk)}
                            className="px-1 py-0.2 rounded bg-cyan-500/10 hover:bg-cyan-500/25 text-cyan-300 text-[10px] cursor-pointer"
                          >
                            ${tk}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Right: GDELT 2.0 Global Narrative Velocity & Tone Pulse */}
        <div className="col-span-5 rounded-lg bg-slate-950/60 border border-slate-800/80 p-2.5">
          <div className="flex items-center justify-between text-[11px] font-mono text-slate-400 mb-2">
            <span className="flex items-center gap-1 text-emerald-300 font-semibold">
              <Activity className="w-3 h-3" /> GDELT 2.0 资产宇宙报道脉冲 ({gdeltList.length})
            </span>
            <span>近 24h 全球媒体量能</span>
          </div>
          {gdeltList.length === 0 ? (
            <div className="text-[11px] font-mono text-slate-500 py-3 text-center">
              {loading ? "正在查询 GDELT DOC 2.0 媒体脉冲..." : "暂无 GDELT 报道量脉冲数据"}
            </div>
          ) : (
            <div className="space-y-1.5 max-h-44 overflow-y-auto pr-1">
              {gdeltList.map((gp) => (
                <div
                  key={gp.ticker}
                  className="rounded-md p-2 bg-slate-900/60 border border-slate-800 text-[11px] flex flex-col gap-1"
                >
                  <div className="flex items-center justify-between gap-2 font-mono">
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => onClickTicker(gp.ticker)}
                        className="font-bold text-cyan-300 hover:underline cursor-pointer"
                      >
                        ${gp.ticker}
                      </button>
                      <span
                        className={`px-1.5 py-0.2 rounded text-[10px] border ${
                          gp.spike_level === "SURGE"
                            ? "bg-rose-500/20 border-rose-400/50 text-rose-300 font-bold"
                            : gp.spike_level === "ELEVATED"
                            ? "bg-amber-500/20 border-amber-400/50 text-amber-300"
                            : "bg-slate-800 border-slate-700 text-slate-400"
                        }`}
                      >
                        {gp.spike_level === "SURGE"
                          ? `激增 ${gp.article_count_24h}篇`
                          : gp.spike_level === "ELEVATED"
                          ? `活跃 ${gp.article_count_24h}篇`
                          : `常规 ${gp.article_count_24h}篇`}
                      </span>
                      <span
                        className={`text-[10px] ${
                          gp.sentiment_bias === "BULLISH"
                            ? "text-emerald-400"
                            : gp.sentiment_bias === "BEARISH"
                            ? "text-rose-400"
                            : "text-slate-400"
                        }`}
                      >
                        {gp.sentiment_bias === "BULLISH"
                          ? "偏多"
                          : gp.sentiment_bias === "BEARISH"
                          ? "偏空"
                          : "中性"}
                      </span>
                    </div>
                    {gp.top_url && (
                      <button
                        type="button"
                        onClick={() => openSafeExternalUrl(gp.top_url)}
                        className="text-slate-400 hover:text-cyan-300 cursor-pointer"
                        title="查看 GDELT 最新来源"
                      >
                        <ExternalLink className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                  <div className="text-slate-300 truncate text-[11px]" title={gp.top_headline}>
                    {gp.top_headline}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
