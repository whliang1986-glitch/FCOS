import { useState } from "react";
import { Bell, CheckCircle2, PlusCircle, ShieldAlert, Sparkles, XCircle } from "lucide-react";
import { AppLanguage, pickLang } from "../i18n/translations";
import { formatInboxKind, localizeInboxTitle } from "../i18n/zhDisplay";
import type { QtsPendingInboxSnapshot } from "../utils/qtsBridge";
import type { OutsideUniverseOpportunity } from "../utils/universeLinkage";

interface PendingDecisionsPopoverProps {
  language: AppLanguage;
  headerDark: boolean;
  inbox: QtsPendingInboxSnapshot | null;
  outsideOpportunities?: OutsideUniverseOpportunity[];
  resolvingId: string | null;
  onResolve: (itemType: "approval" | "shadow", itemId: string, approve: boolean) => Promise<void>;
  onAcceptOutsideOpportunity?: (opp: OutsideUniverseOpportunity, tier: "T1" | "T2" | "T3") => Promise<void>;
  onDismissOutsideOpportunity?: (id: string) => void;
  onJumpQts: (page: string) => void;
}

/**
 * 顶栏统一「待拍板收件箱（Pending Decisions）」：
 * - 无待拍板事项时保持低噪声隐身；
 * - 有新通过十步门禁的因子、Shadow 胜出 Challenger 或高危风控告警时高亮提示，1 键批准/驳回（仅限 PAPER）。
 */
export function PendingDecisionsPopover({
  language,
  headerDark,
  inbox,
  outsideOpportunities = [],
  resolvingId,
  onResolve,
  onAcceptOutsideOpportunity,
  onDismissOutsideOpportunity,
  onJumpQts,
}: PendingDecisionsPopoverProps) {
  const [open, setOpen] = useState(false);
  const [busyOppIds, setBusyOppIds] = useState<Set<string>>(() => new Set());
  const qtsCount = inbox?.total_pending ?? 0;
  const oppCount = outsideOpportunities.length;
  const count = qtsCount + oppCount;
  const hasCritical = Boolean(inbox?.items.some((i) => i.severity === "critical"));

  if (count === 0 && !open) {
    return null;
  }

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className={`fcos-keep-color px-2 py-1 rounded-lg border flex items-center gap-1 cursor-pointer whitespace-nowrap transition ${
          hasCritical
            ? "bg-rose-600 border-rose-400 text-white font-bold animate-pulse"
            : headerDark
            ? "bg-amber-500/20 border-amber-400/55 text-amber-200 hover:bg-amber-500/30 font-bold"
            : "bg-amber-50 border-amber-400 text-amber-900 hover:bg-amber-100 font-bold"
        }`}
        title={pickLang(
          language,
          "统一通知与拍板信箱：聚合池外极高确定性机会通知 + QTS 因子/策略待拍板与高危告警",
          "Unified Notification & Decisions Inbox (Out-of-Universe S1 opportunities + QTS decisions)"
        )}
      >
        <Bell className="w-3.5 h-3.5 shrink-0" />
        <span className="text-[11px]">{count}</span>
      </button>

      {open && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
          <div
            className={`${headerDark ? "fcos-keep-color" : ""} absolute right-0 mt-1.5 w-96 max-w-[92vw] rounded-xl border p-3.5 shadow-2xl z-50 space-y-2.5 text-xs ${
              headerDark
                ? "bg-[#0C1628] border-amber-400/40 text-[#D7E2EC]"
                : "bg-white border-slate-200 text-slate-800"
            }`}
          >
            <div className="flex items-center justify-between border-b border-slate-700/20 pb-2">
              <span className="font-bold flex items-center gap-1.5">
                <Sparkles className="w-3.5 h-3.5 text-amber-500" />
                {pickLang(language, `通知与拍板信箱 (${count})`, `Notifications & Decisions (${count})`)}
              </span>
              <span className="text-[10px] opacity-70">
                {pickLang(language, "模拟盘", "PAPER")}
              </span>
            </div>

            {count === 0 ? (
              <div className="py-4 text-center text-[11px] opacity-70">
                {pickLang(language, "全部自动运行良好，暂无需要人工拍板的事项", "All clear — zero manual actions required.")}
              </div>
            ) : (
              <div className="max-h-96 overflow-y-auto space-y-2 pr-0.5">
                {oppCount > 0 && (
                  <div className="space-y-1.5 pb-1">
                    <div className="text-[10px] font-bold uppercase tracking-wider text-cyan-400">
                      {pickLang(
                        language,
                        `池外极高确定性机会 (${oppCount}) · 常规未入库噪音已自动静默过滤`,
                        `High-Conviction Outside-Universe Opportunities (${oppCount})`
                      )}
                    </div>
                    {outsideOpportunities.map((opp) => {
                      const busy = busyOppIds.has(opp.id);
                      return (
                        <div
                          key={opp.id}
                          className={`rounded-lg border p-2.5 space-y-1.5 ${
                            headerDark
                              ? "bg-cyan-950/35 border-cyan-500/40"
                              : "bg-cyan-50/70 border-cyan-200"
                          }`}
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div className="font-bold leading-snug">
                              <span className="text-cyan-400 mr-1.5">${opp.ticker}</span>
                              <span>{opp.title}</span>
                            </div>
                            <span className="text-[10px] px-1.5 py-0.5 rounded bg-rose-500/20 border border-rose-400/40 text-rose-400 shrink-0 font-bold">
                              {opp.tier} · {(opp.confidence * 100).toFixed(0)}%
                            </span>
                          </div>
                          <p className="text-[11px] opacity-80 leading-relaxed line-clamp-2">{opp.summary}</p>
                          <div className="flex items-center justify-between gap-1.5 pt-0.5 flex-wrap">
                            <span className="text-[10px] opacity-65">{opp.source}</span>
                            <div className="flex items-center gap-1">
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => onDismissOutsideOpportunity?.(opp.id)}
                                className={`px-2 py-0.5 rounded border text-[10px] cursor-pointer ${
                                  headerDark
                                    ? "border-slate-600 text-slate-300 hover:bg-slate-800"
                                    : "border-slate-300 text-slate-600 hover:bg-slate-100"
                                }`}
                              >
                                {pickLang(language, "忽略", "Dismiss")}
                              </button>
                              {(["T1", "T2", "T3"] as const).map((tier) => (
                                <button
                                  key={tier}
                                  type="button"
                                  disabled={busy}
                                  onClick={async () => {
                                    if (!onAcceptOutsideOpportunity || busyOppIds.has(opp.id)) return;
                                    setBusyOppIds((prev) => {
                                      const next = new Set(prev);
                                      next.add(opp.id);
                                      return next;
                                    });
                                    try {
                                      await onAcceptOutsideOpportunity(opp, tier);
                                    } finally {
                                      setBusyOppIds((prev) => {
                                        const next = new Set(prev);
                                        next.delete(opp.id);
                                        return next;
                                      });
                                    }
                                  }}
                                  className="fcos-keep-color px-2 py-0.5 rounded bg-cyan-600 hover:bg-cyan-500 text-white font-bold text-[10px] flex items-center gap-0.5 cursor-pointer disabled:opacity-50"
                                >
                                  <PlusCircle className="w-3 h-3" />
                                  {pickLang(language, `纳${tier}`, `+${tier}`)}
                                </button>
                              ))}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
                {(inbox?.items ?? []).map((it) => {
                  const busy = resolvingId !== null;
                  return (
                    <div
                      key={`${it.item_type}:${it.item_id}`}
                      className={`rounded-lg border p-2.5 space-y-1.5 ${
                        it.severity === "critical"
                          ? headerDark
                            ? "bg-rose-950/50 border-rose-500/50"
                            : "bg-rose-50 border-rose-300"
                          : headerDark
                          ? "bg-slate-900/80 border-slate-700"
                          : "bg-slate-50 border-slate-200"
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="font-bold leading-snug flex items-center gap-1">
                          {it.severity === "critical" && (
                            <ShieldAlert className="w-3.5 h-3.5 text-rose-500 shrink-0" />
                          )}
                          <span>{localizeInboxTitle(language, it.title)}</span>
                        </div>
                        <span className="text-[10px] px-1.5 py-0.5 rounded border border-current/25 opacity-75 shrink-0">
                          {formatInboxKind(language, it.kind)}
                        </span>
                      </div>
                      <p className="text-[11px] opacity-80 leading-relaxed">{localizeInboxTitle(language, it.summary)}</p>
                      <div className="flex items-center justify-end gap-1.5 pt-0.5">
                        {it.can_approve && (it.item_type === "approval" || it.item_type === "shadow") ? (
                          <>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void onResolve(it.item_type as "approval" | "shadow", it.item_id, false)}
                              className={`px-2 py-0.5 rounded border text-[11px] flex items-center gap-1 cursor-pointer disabled:opacity-50 ${
                                headerDark
                                  ? "border-slate-600 hover:bg-slate-800 text-slate-300"
                                  : "border-slate-300 hover:bg-slate-100 text-slate-600"
                              }`}
                            >
                              <XCircle className="w-3 h-3" />
                              {pickLang(language, "忽略", "Dismiss")}
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void onResolve(it.item_type as "approval" | "shadow", it.item_id, true)}
                              className="fcos-keep-color px-2.5 py-0.5 rounded bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-[11px] flex items-center gap-1 cursor-pointer disabled:opacity-50"
                            >
                              <CheckCircle2 className="w-3 h-3" />
                              {busy ? "..." : pickLang(language, "一键批准（模拟盘）", "Approve (PAPER)")}
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            onClick={() => {
                              setOpen(false);
                              onJumpQts("alerts");
                            }}
                            className="fcos-keep-color px-2.5 py-0.5 rounded bg-rose-600 hover:bg-rose-500 text-white font-bold text-[11px] cursor-pointer"
                          >
                            {pickLang(language, "前往处理告警 →", "Inspect Alert →")}
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
