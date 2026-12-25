import { useCallback, useEffect, useRef, useState } from "react";
import { RefreshCw, CheckCircle2, Loader2, ShieldCheck } from "lucide-react";
import { BridgeStatusInfo, saveTearSheetHtmlToDisk } from "../utils/qtsBridge";
import { AppLanguage, pickLang } from "../i18n/translations";

interface QtsWorkspaceHostProps {
  visible: boolean;
  bridgeReady: boolean;
  bridgeStatus: BridgeStatusInfo;
  reducedMotion: boolean;
  qtsTheme: "dark" | "light";
  uiMode?: "simple" | "expert";
  language: AppLanguage;
  autopilotEnabled?: boolean;
  onToggleAutopilot?: (next: boolean) => void;
  bridgeSyncSeq: number;
  navigateSignal: { seq: number; page: string; symbol?: string };
  startingApid: boolean;
  onStartApid: () => void;
  onRefreshBridge: () => void;
  onOpenTickerFromQts?: (ticker: string) => void;
  onNavigateFromQts?: (tab: string) => void;
  onShortcutFromQts?: (key: string) => void;
  onWatchlistRemovedFromQts?: (ticker: string) => void;
  onWatchlistAddedFromQts?: (ticker: string) => void;
  onPageChangeFromQts?: (page: string) => void;
  onToastFromQts?: (msg: string) => void;
}

/**
 * Unified Zero-Lag Keep-Alive Host for QTS.
 * - Eliminates the redundant 36px intermediate grey strip so QTS sits directly under the unified top bar.
 * - Keeps the live QTS SPA iframe permanently mounted (never unmounts on switch -> <16ms, zero WS drop).
 * - Uses decoupled postMessage channels (qts:theme / qts:lang / qts:motion) so toggling motion NEVER alters theme.
 * - Only mounts the offline Demo iframe on demand as a separate CSS-toggled layer if apid is offline.
 */
export function QtsWorkspaceHost({
  visible,
  bridgeReady,
  bridgeStatus,
  reducedMotion,
  qtsTheme,
  uiMode = "simple",
  language,
  autopilotEnabled = true,
  onToggleAutopilot,
  bridgeSyncSeq,
  navigateSignal,
  startingApid,
  onStartApid,
  onRefreshBridge,
  onOpenTickerFromQts,
  onNavigateFromQts,
  onShortcutFromQts,
  onWatchlistRemovedFromQts,
  onWatchlistAddedFromQts,
  onPageChangeFromQts,
  onToastFromQts,
}: QtsWorkspaceHostProps) {
  const prodIframeRef = useRef<HTMLIFrameElement | null>(null);
  const [prodReloadNonce, setProdReloadNonce] = useState(0);
  const lastNavRef = useRef(navigateSignal);
  lastNavRef.current = navigateSignal;
  const lastDispatchedNavSeqRef = useRef(0);
  const consumedNavSeqRef = useRef(0);
  const qtsReadyRef = useRef(false);
  const onStartApidRef = useRef(onStartApid);
  onStartApidRef.current = onStartApid;
  const apidOnlineRef = useRef(bridgeStatus.qts_apid_online);
  apidOnlineRef.current = bridgeStatus.qts_apid_online;
  const startingApidRef = useRef(startingApid);
  startingApidRef.current = startingApid;

  const onOpenTickerRef = useRef(onOpenTickerFromQts);
  onOpenTickerRef.current = onOpenTickerFromQts;
  const onNavigateRef = useRef(onNavigateFromQts);
  onNavigateRef.current = onNavigateFromQts;
  const onShortcutRef = useRef(onShortcutFromQts);
  onShortcutRef.current = onShortcutFromQts;
  const onWatchlistRemovedRef = useRef(onWatchlistRemovedFromQts);
  onWatchlistRemovedRef.current = onWatchlistRemovedFromQts;
  const onWatchlistAddedRef = useRef(onWatchlistAddedFromQts);
  onWatchlistAddedRef.current = onWatchlistAddedFromQts;
  const onPageChangeRef = useRef(onPageChangeFromQts);
  onPageChangeRef.current = onPageChangeFromQts;
  const onToastRef = useRef(onToastFromQts);
  onToastRef.current = onToastFromQts;
  const onToggleAutopilotRef = useRef(onToggleAutopilot);
  onToggleAutopilotRef.current = onToggleAutopilot;

  const prodTargetOrigin = (() => {
    try {
      const u = new URL(bridgeStatus.qts_proxy_url, window.location.href);
      if (u.hostname === "127.0.0.1" || u.hostname === "localhost") return u.origin;
      return "http://127.0.0.1:18730";
    } catch {
      return "http://127.0.0.1:18730";
    }
  })();
  const qtsLang: "zh" | "en" = language === "en" || language === "ja" ? "en" : "zh";

  const postToTargets = useCallback((payload: Record<string, unknown>, _includeDemo = true) => {
    try {
      prodIframeRef.current?.contentWindow?.postMessage(payload, prodTargetOrigin);
    } catch {
      // ignore
    }
  }, [prodTargetOrigin]);

  // Initial full preference push + in-memory session token + pending navigate replay on iframe load / qts:ready
  const pushPrefsToQts = useCallback(() => {
    if (bridgeStatus.qts_session_token) {
      postToTargets({ type: "qts:session", token: bridgeStatus.qts_session_token }, false);
    }
    postToTargets({
      type: "qts:prefs",
      theme: qtsTheme,
      lang: qtsLang,
      motion: !reducedMotion,
      uiMode,
    });
    postToTargets({ type: "qts:visibility", visible });
    postToTargets({ type: "qts:autopilot-state", enabled: autopilotEnabled }, false);
    if (lastNavRef.current.seq > 0 && lastNavRef.current.seq > consumedNavSeqRef.current) {
      postToTargets(
        {
          type: "qts:navigate",
          seq: lastNavRef.current.seq,
          page: lastNavRef.current.page,
          symbol: lastNavRef.current.symbol,
        },
        false
      );
    }
  }, [bridgeStatus.qts_session_token, qtsTheme, qtsLang, reducedMotion, uiMode, visible, autopilotEnabled, postToTargets]);
  const pushPrefsRef = useRef(pushPrefsToQts);
  pushPrefsRef.current = pushPrefsToQts;

  useEffect(() => {
    postToTargets({ type: "qts:autopilot-state", enabled: autopilotEnabled }, false);
  }, [autopilotEnabled, postToTargets]);

  // Decoupled per-preference pushes so toggling motion NEVER overwrites theme or language
  useEffect(() => {
    postToTargets({ type: "qts:theme", theme: qtsTheme });
  }, [qtsTheme, postToTargets]);

  useEffect(() => {
    postToTargets({ type: "qts:lang", lang: qtsLang });
  }, [qtsLang, postToTargets]);

  useEffect(() => {
    postToTargets({ type: "qts:motion", motion: !reducedMotion });
  }, [reducedMotion, postToTargets]);

  useEffect(() => {
    postToTargets({ type: "qts:ui-mode", mode: uiMode });
  }, [uiMode, postToTargets]);

  // Broadcast visibility so QTS pauses non-critical polling when hidden behind FCOS Keep-Alive layer
  useEffect(() => {
    postToTargets({ type: "qts:visibility", visible });
  }, [visible, postToTargets]);

  // Instant 0ms in-SPA navigation inside QTS — strictly keyed by navigateSignal.seq so parent re-renders NEVER replay old jumps
  useEffect(() => {
    if (navigateSignal.seq <= 0 || navigateSignal.seq <= lastDispatchedNavSeqRef.current) return;
    lastDispatchedNavSeqRef.current = navigateSignal.seq;
    if (!apidOnlineRef.current && !startingApidRef.current) {
      onStartApidRef.current();
    }
    postToTargets(
      {
        type: "qts:navigate",
        seq: navigateSignal.seq,
        page: navigateSignal.page,
        symbol: navigateSignal.symbol,
      },
      false
    );
  }, [navigateSignal.seq, navigateSignal.page, navigateSignal.symbol, postToTargets]);

  // Notify QTS SPA to refresh bridge signals/watchlist ONLY when visible AND bridgeSyncSeq actually advanced
  const lastSentBridgeSeqRef = useRef(0);
  useEffect(() => {
    if (!visible) return;
    if (bridgeSyncSeq <= lastSentBridgeSeqRef.current) return;
    lastSentBridgeSeqRef.current = bridgeSyncSeq;
    postToTargets({ type: "qts:bridge-updated" }, false);
  }, [bridgeSyncSeq, visible, postToTargets]);

  // Listen for QTS -> FCOS cross-system jump, shortcuts, bidirectional watchlist removal & nav-ack
  useEffect(() => {
    const onMessage = (ev: MessageEvent<unknown>) => {
      if (typeof ev.data !== "object" || ev.data === null) return;
      const fromProd = Boolean(prodIframeRef.current?.contentWindow) && ev.source === prodIframeRef.current?.contentWindow;
      if (!fromProd) return;
      // 严禁接受 opaque "null" origin
      if (!ev.origin || ev.origin === "null") return;
      if (prodTargetOrigin !== "*" && ev.origin !== prodTargetOrigin) return;
      const msg = ev.data as { type?: unknown; ticker?: unknown; tab?: unknown; key?: unknown; seq?: unknown; page?: unknown; enabled?: unknown; filename?: unknown; html?: unknown };
      if (msg.type === "qts:ready") {
        qtsReadyRef.current = true;
        pushPrefsRef.current();
      } else if (msg.type === "fcos:v3-updated") {
        window.dispatchEvent(new Event("fcos-v3-updated"));
      } else if (
        msg.type === "fcos:export-tearsheet-html" &&
        typeof msg.filename === "string" &&
        typeof msg.html === "string"
      ) {
        void saveTearSheetHtmlToDisk(msg.filename, msg.html).then((r) => {
          if (r.ok) {
            onToastRef.current?.(`Tear Sheet 报告已归档至：${r.path}`);
          } else {
            onToastRef.current?.(`Tear Sheet 导出失败：${r.error ?? "未知错误"}`);
          }
        });
      } else if (msg.type === "fcos:toggle-autopilot" && typeof msg.enabled === "boolean") {
        onToggleAutopilotRef.current?.(msg.enabled);
      } else if (msg.type === "qts:nav-ack" && typeof msg.seq === "number") {
        consumedNavSeqRef.current = Math.max(consumedNavSeqRef.current, msg.seq);
      } else if (msg.type === "qts:page-changed" && typeof msg.page === "string" && msg.page.trim()) {
        onPageChangeRef.current?.(msg.page.trim());
      } else if (msg.type === "fcos:open-ticker" && typeof msg.ticker === "string" && msg.ticker.trim()) {
        onOpenTickerRef.current?.(msg.ticker.trim().toUpperCase());
      } else if (msg.type === "fcos:navigate" && typeof msg.tab === "string" && msg.tab.trim()) {
        onNavigateRef.current?.(msg.tab.trim());
      } else if (msg.type === "fcos:shortcut" && typeof msg.key === "string") {
        onShortcutRef.current?.(msg.key.toLowerCase());
      } else if (msg.type === "fcos:watchlist-removed" && typeof msg.ticker === "string" && msg.ticker.trim()) {
        onWatchlistRemovedRef.current?.(msg.ticker.trim().toUpperCase());
      } else if (msg.type === "fcos:watchlist-added" && typeof msg.ticker === "string" && msg.ticker.trim()) {
        onWatchlistAddedRef.current?.(msg.ticker.trim().toUpperCase());
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [prodTargetOrigin]);

  // Notify QTS SPA immediately when apid comes online so embedded zero-login re-probes without waiting or getting stuck on <Login>
  const prevOnlineRef = useRef(bridgeStatus.qts_apid_online);
  useEffect(() => {
    if (!prevOnlineRef.current && bridgeStatus.qts_apid_online) {
      if (qtsReadyRef.current) {
        if (bridgeStatus.qts_session_token) {
          postToTargets({ type: "qts:session", token: bridgeStatus.qts_session_token }, false);
        }
        postToTargets({ type: "qts:apid-online" }, false);
      } else {
        setProdReloadNonce((n) => n + 1);
      }
    }
    prevOnlineRef.current = bridgeStatus.qts_apid_online;
  }, [bridgeStatus.qts_apid_online, bridgeStatus.qts_session_token, postToTargets]);

  const [hasEverBeenReady, setHasEverBeenReady] = useState(false);
  const [bootElapsedSec, setBootElapsedSec] = useState(0);
  const isProdReady = bridgeReady && bridgeStatus.qts_apid_online && bridgeStatus.qts_auto_auth_ready;

  useEffect(() => {
    if (isProdReady) {
      setHasEverBeenReady(true);
      setBootElapsedSec(0);
      return;
    }
    // 隐藏在 FCOS 后台时不空转 1Hz 定时器，也不提前误报 20s 超时恢复条
    if (!visible) {
      setBootElapsedSec(0);
      return;
    }
    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      setBootElapsedSec(Math.floor((Date.now() - startedAt) / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [isProdReady, visible]);

  const prodSrc = (() => {
    const base = bridgeStatus.qts_auth_url || bridgeStatus.qts_proxy_url;
    if (!prodReloadNonce) return base;
    try {
      const u = new URL(base, window.location.href);
      u.searchParams.set("r", String(prodReloadNonce));
      return u.toString();
    } catch {
      const sep = base.includes("?") ? "&" : "?";
      return `${base}${sep}r=${prodReloadNonce}`;
    }
  })();

  useEffect(() => {
    qtsReadyRef.current = false;
  }, [prodSrc]);
  const isQtsLight = qtsTheme === "light";
  const bgCls = isQtsLight ? "bg-[#f5f7fa]" : "bg-[#0b101b]";
  const showBootOverlay = !isProdReady;
  const showTimeoutRecovery = showBootOverlay && bootElapsedSec >= 20;

  return (
    <div
      aria-hidden={!visible}
      className={`fcos-keep-color absolute inset-0 flex flex-col ${bgCls} ${
        isQtsLight ? "text-slate-800" : "text-[#e2e8f0]"
      } ${
        visible
          ? "z-20 pointer-events-auto visible opacity-100"
          : "z-0 pointer-events-none invisible opacity-0"
      }`}
    >
      {/* Keep-Alive Production Iframe: only mounted once DPAPI auto-auth is ready so raw token login NEVER flashes */}
      <div className="relative flex-1 min-h-0">
        {(hasEverBeenReady || isProdReady) && (
          <iframe
            ref={prodIframeRef}
            src={prodSrc}
            onLoad={() => pushPrefsToQts()}
            title="QTS Quant Workspace"
            className={`absolute inset-0 w-full h-full border-0 ${bgCls} transition-opacity duration-150 ${
              visible && isProdReady
                ? "opacity-100 z-10 pointer-events-auto visible"
                : "opacity-0 z-0 pointer-events-none invisible"
            }`}
          />
        )}

        {/* 自动启动与免密握手过渡画面（彻底隐藏底层令牌输入框与多余的手动启动条） */}
        {showBootOverlay && (
          <div
            className={`absolute inset-0 z-20 flex items-center justify-center p-6 ${bgCls}`}
          >
            <div
              className={`w-full max-w-md rounded-2xl border p-6 shadow-xl space-y-5 ${
                isQtsLight
                  ? "bg-white border-slate-200 text-slate-800 shadow-slate-200/70"
                  : "bg-[#111827] border-slate-700/80 text-slate-100 shadow-black/50"
              }`}
            >
              <div className="flex items-center gap-3">
                <div
                  className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${
                    isQtsLight
                      ? "bg-sky-50 text-sky-600 border border-sky-200"
                      : "bg-sky-500/15 text-sky-400 border border-sky-500/30"
                  }`}
                >
                  <Loader2 className="w-5 h-5 animate-spin" />
                </div>
                <div className="min-w-0">
                  <div className="text-sm font-bold tracking-tight">
                    {pickLang(
                      language,
                      "正在自动启动量化引擎并完成免密登录…",
                      "Starting QTS Quant Engine & Auto-Signing In…"
                    )}
                  </div>
                  <div
                    className={`text-xs mt-0.5 ${
                      isQtsLight ? "text-slate-500" : "text-slate-400"
                    }`}
                  >
                    {pickLang(
                      language,
                      "全程由 FCOS 自动托管，无需手动输入任何访问令牌",
                      "Fully managed by FCOS via Windows DPAPI — no manual token required"
                    )}
                  </div>
                </div>
              </div>

              <div
                className={`rounded-xl border p-3.5 space-y-2.5 text-xs ${
                  isQtsLight
                    ? "bg-slate-50/90 border-slate-200/80"
                    : "bg-[#0b1220] border-slate-800"
                }`}
              >
                {[
                  {
                    done: bridgeReady,
                    label: pickLang(
                      language,
                      "1. 校验单实例隔离容器与安全空账本",
                      "1. Verify isolated container & clean paper ledger"
                    ),
                  },
                  {
                    done: bridgeStatus.qts_apid_online,
                    label: pickLang(
                      language,
                      "2. 自动拉起本机 QTS 量化内核 (:8730)",
                      "2. Launch local QTS quant engine (:8730)"
                    ),
                  },
                  {
                    done: bridgeStatus.qts_auto_auth_ready,
                    label: pickLang(
                      language,
                      "3. Windows DPAPI 免密会话握手与数据湖预热",
                      "3. DPAPI silent handshake & market lake warm-up"
                    ),
                  },
                ].map((step) => (
                  <div key={step.label} className="flex items-center gap-2.5">
                    {step.done ? (
                      <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0" />
                    ) : (
                      <Loader2
                        className={`w-4 h-4 animate-spin shrink-0 ${
                          isQtsLight ? "text-sky-500" : "text-sky-400"
                        }`}
                      />
                    )}
                    <span
                      className={
                        step.done
                          ? isQtsLight
                            ? "text-emerald-700 font-medium"
                            : "text-emerald-300 font-medium"
                          : isQtsLight
                            ? "text-slate-700"
                            : "text-slate-300"
                      }
                    >
                      {step.label}
                    </span>
                  </div>
                ))}
              </div>

              <div
                className={`flex items-center justify-between text-[11px] ${
                  isQtsLight ? "text-slate-500" : "text-slate-400"
                }`}
              >
                <span className="inline-flex items-center gap-1.5">
                  <ShieldCheck className="w-3.5 h-3.5 text-emerald-500" />
                  {pickLang(
                    language,
                    "实盘下单硬锁保护 · 仅限本机回环托管",
                    "LIVE orders hard-locked · Loopback managed only"
                  )}
                </span>
                <span className="font-mono tabular-nums">{bootElapsedSec}s</span>
              </div>

              {showTimeoutRecovery && (
                <div
                  className={`pt-3 border-t flex items-center justify-between gap-2 flex-wrap ${
                    isQtsLight ? "border-slate-200" : "border-slate-700/80"
                  }`}
                >
                  <span
                    className={`text-[11px] ${
                      isQtsLight ? "text-amber-700" : "text-amber-300"
                    }`}
                  >
                    {pickLang(
                      language,
                      "冷启动耗时较长，可点击重试拉起或刷新状态",
                      "Cold start taking longer than usual"
                    )}
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={startingApid}
                      onClick={onStartApid}
                      className="px-3 py-1 rounded-lg bg-sky-600 hover:bg-sky-500 text-white text-xs font-medium cursor-pointer disabled:opacity-50"
                    >
                      {startingApid
                        ? pickLang(language, "正在拉起...", "Starting...")
                        : pickLang(language, "重新拉起引擎", "Retry Launch")}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        onRefreshBridge();
                        qtsReadyRef.current = false;
                        setProdReloadNonce((n) => n + 1);
                      }}
                      className={`px-2.5 py-1 rounded-lg border text-xs flex items-center gap-1 cursor-pointer ${
                        isQtsLight
                          ? "bg-white hover:bg-slate-50 border-slate-300 text-slate-700"
                          : "bg-slate-800 hover:bg-slate-700 border-slate-600 text-slate-200"
                      }`}
                    >
                      <RefreshCw className="w-3 h-3" />
                      {pickLang(language, "刷新", "Refresh")}
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
