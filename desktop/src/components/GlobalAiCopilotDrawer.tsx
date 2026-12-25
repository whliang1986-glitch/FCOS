import { useEffect, useRef, useState } from "react";
import {
  Bot,
  Maximize2,
  Radar,
  Send,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { SubscriptionEngineId } from "../views/SubscriptionAgentHubView";
import { AppLanguage, pickLang } from "../i18n/translations";
import { buildAgentPromptWithMemory } from "../utils/agentLearning";
import {
  dispatchByTaskType,
  dispatchDirectEngine,
  loadMultiModelConfig,
  runAllModelsCompare,
  saveMultiModelConfig,
} from "../utils/multiModelOrchestrator";
import { ModelEffortPicker } from "./ModelEffortPicker";
import type { ThinkingEffort } from "../utils/llmDispatcher";
import { tryExecuteMarketChatCommand } from "../utils/marketChatCommands";
import { getCachedQtsResearchContext, publishDailyForecastToBridge } from "../utils/qtsBridge";
import { appendIntradayCorrectionToTodayNote, getTodayEtDate } from "../utils/autopilotSop";
import { CustomAgent, DEFAULT_AGENTS, normalizeAgentsPipeline } from "../data/agentsData";
import { GraphRelationItem, INITIAL_UNIVERSE, IndustryTagItem, UniverseAsset } from "../data/fcosData";
import {
  appendSharedAiTurn,
  clearSharedAiThread,
  loadSharedAiThread,
  SharedAiTurn,
  subscribeSharedAiThread,
} from "../utils/sharedAiSession";
import { recordEditLog } from "../utils/editHistory";
import {
  CliDetectResult,
  CliEngineId,
  CliModelOption,
  detectCliEngines,
  fetchCliModels,
  getCachedCliStatus,
  getEngineReadiness,
  installCliEngine,
  launchCliOAuthLogin,
  subscribeCliStatus,
} from "../utils/cliStatus";

interface GlobalAiCopilotDrawerProps {
  open: boolean;
  language: AppLanguage;
  isLight: boolean;
  activeSystem: "fcos" | "qts";
  activeEngine: SubscriptionEngineId;
  inspectSeq?: number;
  inspecting?: boolean;
  onRunJointInspection?: () => Promise<string>;
  onChangeEngine: (eng: SubscriptionEngineId) => void;
  onClose: () => void;
  onExpandFullCockpit: () => void;
  onOpenApiConfig?: () => void;
  onOpenTicker: (ticker: string) => void;
  onNavigateFcosTab: (tab: string) => void;
  onJumpQts: (page: string, symbol?: string) => void;
  onAddAsset?: (asset: UniverseAsset) => void;
  onAddTag?: (tag: IndustryTagItem, tickers?: string[]) => void;
  onAddRelation?: (rel: Omit<GraphRelationItem, "id">) => void;
  onToast: (msg: string) => void;
}

const ENGINE_OPTS: { id: SubscriptionEngineId; label: string }[] = [
  { id: "agy", label: "Antigravity" },
  { id: "claude", label: "Claude" },
  { id: "codex", label: "Codex" },
  { id: "api", label: "API" },
];

// 显式操作动词门控：普通问答绝不劫持页面跳转；仅用户明确说“打开/跳转/切换/查看K线/定位”才执行导航
const EXPLICIT_NAV_RE = /(打开|跳转|切换|进入|去看|定位|open|go to|switch to|show chart|show kline)/i;
// 显式智能体巡检口令
const INSPECT_CMD_RE = /^(一键)?(智能体)?巡检$|(执行|开始|运行|发起)(一次)?(双端)?(智能体)?巡检|^(agent\s*)?inspect(ion)?$|^run\s+(agent\s+)?inspect(ion)?$/i;

export function GlobalAiCopilotDrawer({
  open,
  language,
  isLight,
  activeSystem,
  activeEngine,
  inspectSeq = 0,
  inspecting = false,
  onRunJointInspection,
  onChangeEngine,
  onClose,
  onExpandFullCockpit,
  onOpenApiConfig,
  onOpenTicker,
  onNavigateFcosTab,
  onJumpQts,
  onAddAsset,
  onAddTag,
  onAddRelation,
  onToast,
}: GlobalAiCopilotDrawerProps) {
  const [turns, setTurns] = useState<SharedAiTurn[]>(() => loadSharedAiThread(40));
  const [input, setInput] = useState("");
  const [running, setRunning] = useState(false);
  const [localInspecting, setLocalInspecting] = useState(false);
  const [cliStatus, setCliStatus] = useState<CliDetectResult | null>(() => getCachedCliStatus());
  const [cliActionBusy, setCliActionBusy] = useState(false);
  const [mmConfig, setMmConfig] = useState(() => loadMultiModelConfig());
  const [cliModelsMap, setCliModelsMap] = useState<Partial<Record<CliEngineId, CliModelOption[]>>>({});
  const userPickedEngineRef = useRef(false);
  const listRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const lastInspectSeqRef = useRef(inspectSeq);
  const inspectBusy = inspecting || localInspecting;

  useEffect(() => {
    const unsub = subscribeCliStatus((next) => setCliStatus(next));
    if (open && !getCachedCliStatus()) {
      void detectCliEngines(false).then((res) => {
        if (res) setCliStatus(res);
      });
    }
    return unsub;
  }, [open]);

  useEffect(() => {
    if (!open || activeEngine === "api") return;
    if (cliModelsMap[activeEngine] && (cliModelsMap[activeEngine]?.length ?? 0) > 0) return;
    let alive = true;
    void fetchCliModels(activeEngine).then((list) => {
      if (!alive || !list || list.length === 0) return;
      setCliModelsMap((prev) => ({ ...prev, [activeEngine]: list }));
    });
    return () => {
      alive = false;
    };
  }, [open, activeEngine, cliModelsMap]);

  const activeReadiness = getEngineReadiness(activeEngine, cliStatus);

  const handleRunInspection = async (skipUserTurn = false) => {
    if (!onRunJointInspection || inspectBusy || running) return;
    setLocalInspecting(true);
    if (!skipUserTurn) {
      appendSharedAiTurn({
        source: "copilot",
        role: "user",
        text: pickLang(language, "🔍 执行 FCOS × QTS 双端联合智能体巡检", "🔍 Run FCOS × QTS Dual-System Agent Inspection"),
      });
    }
    try {
      const report = await onRunJointInspection();
      appendSharedAiTurn({
        source: "copilot",
        role: "assistant",
        via: pickLang(language, "总管 · 双端联合巡检", "Lead Agent · Joint Inspection"),
        text: report,
      });
    } catch (err) {
      appendSharedAiTurn({
        source: "copilot",
        role: "assistant",
        via: pickLang(language, "巡检异常", "Inspection Error"),
        text: pickLang(
          language,
          `巡检执行异常：${err instanceof Error ? err.message : String(err)}`,
          `Inspection failed: ${err instanceof Error ? err.message : String(err)}`
        ),
      });
    } finally {
      setLocalInspecting(false);
    }
  };

  useEffect(() => {
    if (inspectSeq > 0 && inspectSeq > lastInspectSeqRef.current) {
      lastInspectSeqRef.current = inspectSeq;
      void handleRunInspection(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inspectSeq]);

  useEffect(() => {
    const sync = () => setTurns(loadSharedAiThread(40));
    sync();
    const onModSync = () => setMmConfig(loadMultiModelConfig());
    window.addEventListener("fcos-module-sync", onModSync);
    const unsub = subscribeSharedAiThread(sync);
    return () => {
      window.removeEventListener("fcos-module-sync", onModSync);
      unsub();
    };
  }, []);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const t = window.setTimeout(() => inputRef.current?.focus(), 60);
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        // 顶层悬浮抽屉消费 Esc，避免误把底层企业研究抽屉同时关闭
        ev.stopImmediatePropagation();
        onCloseRef.current();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.clearTimeout(t);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  useEffect(() => {
    if (open && listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight;
    }
  }, [turns, open]);

const STOP_TICKERS = new Set([
  "QTS", "FCOS", "AI", "ETF", "USD", "CNY", "API", "CLI", "LLM", "PDF", "CSV", "JSON",
  "OPEN", "SHOW", "GO", "VIEW", "CHART", "KLINE", "JUMP", "TO", "IN", "ON", "AT", "THE",
  "AND", "FOR", "WITH", "FROM", "CHECK", "RUN", "ALL", "ME", "MY", "PROFILE", "DRAWER",
  "HALT", "LAKE", "MARKET", "SCIIE", "UNIVERSE", "FACTORS", "STRATEGIES", "GOVERNANCE",
  "AGY", "CLAUDE", "CODEX", "GEMINI", "TODAY", "NOW", "STATUS", "SYNC", "DATA", "DAILY", "BARS",
]);

function extractExplicitTickers(text: string): string[] {
  const found = new Set<string>();
  const dollarMatches = text.match(/\$([A-Za-z]{1,5}(?:\.[A-Za-z])?)\b/g) || [];
  for (const m of dollarMatches) {
    const sym = m.slice(1).toUpperCase();
    if (!STOP_TICKERS.has(sym)) found.add(sym);
  }
  const bareMatches = text.match(/(?:^|[^A-Za-z0-9_])([A-Z]{2,5}(?:\.[A-Z])?)(?![A-Za-z0-9_])/g) || [];
  for (const raw of bareMatches) {
    const sym = raw.replace(/^[^A-Z]+/, "");
    if (!STOP_TICKERS.has(sym)) found.add(sym);
  }
  return Array.from(found);
}

  const tryExplicitNavigation = (text: string): string | null => {
    if (!EXPLICIT_NAV_RE.test(text)) return null;
    const sym = extractExplicitTickers(text)[0];

    if (/(k线|走势|chart|kline)/i.test(text) && sym) {
      onJumpQts("intel", sym);
      return `已跳转至 QTS 情报与自选并定位 $${sym} 多周期 K 线。`;
    }
    if (/(数据湖|历史行情|market\s*lake)/i.test(text)) {
      onJumpQts("marketLake");
      return "已跳转至 QTS 历史行情数据湖中心。";
    }
    if (/(急停|halt|风控急停)/i.test(text)) {
      onJumpQts("emergency");
      return "已直达 QTS 四级急停面板。";
    }
    if (/(策略中心|策略库|strategies)/i.test(text)) {
      onJumpQts("strategies");
      return "已跳转至 QTS 策略中心。";
    }
    if (/(因子库|factors)/i.test(text)) {
      onJumpQts("factors");
      return "已跳转至 QTS 因子实验室。";
    }
    if (/(供应链|图谱|sciie)/i.test(text)) {
      onNavigateFcosTab("sciie");
      return "已打开 FCOS SCIIE 供应链图谱。";
    }
    if (/(资产宇宙|自选管理|universe)/i.test(text)) {
      onNavigateFcosTab("universe");
      return "已打开 FCOS 资产宇宙。";
    }
    if (/(行情复盘|每日复盘|market)/i.test(text)) {
      onNavigateFcosTab("market");
      return "已打开 FCOS 每日行情复盘。";
    }
    if (/(系统治理|凭证库|设置|governance)/i.test(text)) {
      onNavigateFcosTab("governance");
      return "已打开 FCOS 系统治理中心。";
    }
    if (/(档案|详情|研报|profile|drawer)/i.test(text) && sym) {
      onClose();
      onOpenTicker(sym);
      return `已打开 $${sym} 企业全景档案抽屉。`;
    }
    return null;
  };

  const handleSend = async (rawOverride?: string) => {
    const promptText = (rawOverride ?? input).trim();
    if (!promptText || running || inspectBusy) return;
    setInput("");
    setRunning(true);

    appendSharedAiTurn({
      source: "copilot",
      role: "user",
      text: promptText,
    });

    try {
      // 0. 优先拦截自然语言巡检口令，直接执行 FCOS × QTS 双端联合智能体巡检
      if (onRunJointInspection && INSPECT_CMD_RE.test(promptText)) {
        setRunning(false);
        await handleRunInspection(true);
        return;
      }

      // 1. 优先拦截历史行情数据湖自然语言命令（下载日线/分钟线、查看本地库、修改自动更新时间）
      const marketCmd = await tryExecuteMarketChatCommand(promptText);
      if (marketCmd.handled) {
        recordEditLog("AI 伴随抽屉", marketCmd.reply.split("\n")[0]);
        appendSharedAiTurn({
          source: "copilot",
          role: "assistant",
          via: "QTS 数据湖直连",
          text: marketCmd.reply,
          actions: [marketCmd.reply.split("\n")[0]],
        });
        onToast(marketCmd.reply.split("\n")[0]);
        return;
      }

      // 2. 显式导航意图（带明确动作词，普通问答绝不误触跳页）
      const navMsg = tryExplicitNavigation(promptText);
      if (navMsg) {
        appendSharedAiTurn({
          source: "copilot",
          role: "assistant",
          via: "跨端指令直达",
          text: navMsg,
          actions: [navMsg],
        });
        onToast(navMsg);
        return;
      }

      // 2.5 显式 FCOS 业务写操作（严格排除普通提问句，避免误拦截问答为写操作）
      const isQuestionForm =
        /[?？]\s*$/.test(promptText) ||
        /^(how|why|what|should|can|could|would|is|are|do|does|是否|如何|怎么|为什么|能不能|要不要|帮我分析|请分析|分析一下)/i.test(
          promptText.trim()
        );
      const writeIntent =
        !isQuestionForm &&
        /(添加|加入|新增|建立|保存|记录|写入|归档|add|create|save|record)/i.test(promptText);
      if (writeIntent) {
        const tickersFound = extractExplicitTickers(promptText);
        const writeSummaries: string[] = [];
        if (onAddAsset && /(自选|资产|标的|watchlist|universe)/i.test(promptText) && tickersFound.length > 0) {
          for (const tk of tickersFound.slice(0, 4)) {
            const ref = INITIAL_UNIVERSE.find((u) => u.ticker === tk);
            onAddAsset(
              ref ?? {
                ticker: tk,
                issuer: `${tk} Corp.`,
                group: "AI 伴随助手录入",
                tier: "T2",
                status: "active",
                exchange: "NASDAQ",
                asset_type: "equity",
                currency: "USD",
                filing_regime: "US_SEC",
              }
            );
            writeSummaries.push(`已添加 $${tk} 至资产宇宙`);
          }
        }
        if (onAddRelation && /(关系|供应链|传导|上游|下游|relation|supply)/i.test(promptText) && tickersFound.length >= 2) {
          onAddRelation({
            source_ticker: tickersFound[0],
            target_ticker: tickersFound[1],
            relation_type: "AI 伴随助手录入传导",
            evidence_tier: "C",
            status: "pending_review",
            mechanism: promptText.slice(0, 120),
          });
          writeSummaries.push(`已添加候选供应链边 ${tickersFound[0]} → ${tickersFound[1]} (待审核)`);
        }
        if (onAddTag && /(标签|主题|行业|tag)/i.test(promptText)) {
          const m = promptText.match(/[「“"']([^」”"']{2,20})[」”"']/);
          if (m && m[1]) {
            const slug = `tag-${Date.now().toString(36)}`;
            onAddTag(
              {
                slug,
                name: m[1].trim(),
                tag_type: "theme",
                parent_slug: null,
                description: "由全局 AI 伴随助手创建",
              },
              tickersFound
            );
            writeSummaries.push(`已创建行业/主题标签「${m[1].trim()}」`);
          }
        }
        if (/(预判|复盘|行情日志|forecast)/i.test(promptText)) {
          try {
            const etToday = getTodayEtDate();
            const tks = tickersFound.length > 0 ? tickersFound.join(", ") : "SPY, QQQ";
            const master = appendIntradayCorrectionToTodayNote({
              id: `copilot-note-${Date.now()}`,
              source: "AI 伴随助手",
              tickers: tks,
              summary: promptText.slice(0, 140),
              detail: `由全局 AI 伴随助手 (Ctrl+J) 按显式指令记入盘中修正：${promptText}`,
              pushedToQts: true,
            });
            void publishDailyForecastToBridge({ ...master, date: etToday, tickers: tks, prediction: promptText.slice(0, 120) });
            writeSummaries.push(`已记入今日主档盘中修正 (${tks}) 并推送 QTS Bridge`);
          } catch {
            // ignore storage error
          }
        }
        if (writeSummaries.length > 0) {
          const msg = writeSummaries.map((s) => `✓ ${s}`).join("\n");
          recordEditLog("AI 伴随助手写操作", writeSummaries[0]);
          appendSharedAiTurn({
            source: "copilot",
            role: "assistant",
            via: "FCOS 业务直写",
            text: msg,
            actions: writeSummaries,
          });
          onToast(writeSummaries[0]);
          return;
        }
      }

      // 3. 统一多模型编排（支持 @all / @agy / @claude / @codex / @api + QTS 实时只读上下文 + 共享线程记忆）
      const qtsCtx = await getCachedQtsResearchContext();
      const explicitEngineMatch = promptText.match(/^@(agy|claude|codex|api)\b/i);
      const strippedPrompt = explicitEngineMatch
        ? promptText.replace(/^@(agy|claude|codex|api)\s*/i, "").trim() || promptText
        : promptText;
      const tickers = extractExplicitTickers(strippedPrompt);
      const primaryAgent: CustomAgent | undefined = (() => {
        try {
          const raw = localStorage.getItem("fcos_custom_agents");
          const list = normalizeAgentsPipeline(raw ? (JSON.parse(raw) as CustomAgent[]) : DEFAULT_AGENTS);
          return list.find((a) => a.isPrimary && a.enabled) ?? list.find((a) => a.enabled);
        } catch {
          return undefined;
        }
      })();
      const enriched = buildAgentPromptWithMemory(
        `[当前所在端: ${activeSystem.toUpperCase()}]\n${qtsCtx.summaryText}\n\n用户指令：${strippedPrompt}`,
        { tickers, agent: primaryAgent }
      );

      if (/^@all\b/i.test(promptText)) {
        const cleanQ = promptText.replace(/^@all\s*/i, "").trim() || promptText;
        const multiPrompt = buildAgentPromptWithMemory(
          `[当前所在端: ${activeSystem.toUpperCase()}]\n${qtsCtx.summaryText}\n\n用户指令：${cleanQ}`,
          { tickers }
        );
        const multiRes = await runAllModelsCompare(multiPrompt);
        const merged =
          multiRes.finalText ||
          multiRes.steps
            .map((s) => `【${s.engineLabel} · ${s.via}】\n${s.output || (s.authRequired ? "⚠️ 尚未登录授权" : "无返回")}`)
            .join("\n\n---\n\n");
        appendSharedAiTurn({
          source: "copilot",
          role: "assistant",
          via: multiRes.via || "@all 多模型对比",
          text: merged || pickLang(language, "多模型均未返回有效内容。", "No model returned output."),
        });
        return;
      }

      // 若用户在抽屉顶栏手动点选了推理引擎，严格尊从用户本次选择，不被 primaryAgent.engineOverride 静默覆盖
      const hasAgentOverride =
        !explicitEngineMatch &&
        !userPickedEngineRef.current &&
        primaryAgent?.engineOverride &&
        primaryAgent.engineOverride !== "default";
      const targetEngine: SubscriptionEngineId = explicitEngineMatch
        ? (explicitEngineMatch[1].toLowerCase() as SubscriptionEngineId)
        : hasAgentOverride
        ? (primaryAgent.engineOverride as SubscriptionEngineId)
        : activeEngine;
      const engSlot = mmConfig.slots[targetEngine];
      const modelOverrideOpt =
        hasAgentOverride && primaryAgent?.modelOverride && primaryAgent.modelOverride !== "auto"
          ? { model: primaryAgent.modelOverride, effort: engSlot?.effort }
          : engSlot
          ? { model: engSlot.model, effort: engSlot.effort }
          : undefined;

      let reply = await dispatchDirectEngine(targetEngine, enriched, modelOverrideOpt);
      if (!reply.finalText && !explicitEngineMatch) {
        reply = await dispatchByTaskType("general", enriched);
      }

      appendSharedAiTurn({
        source: "copilot",
        role: "assistant",
        via: reply.via,
        text:
          reply.finalText ||
          (reply.authRequired
            ? pickLang(
                language,
                `⚠️ ${targetEngine.toUpperCase()} 尚未完成账号授权！请点击上方黄色提示栏中的授权按钮，或点击「API配置」切换直连 Key。`,
                `⚠️ ${targetEngine.toUpperCase()} requires login authorization. Click the auth button above or configure an API key.`
              )
            : pickLang(language, "模型未返回有效文本，请检查 AI 引擎配置。", "No response returned by AI engine.")),
      });
    } catch (err) {
      appendSharedAiTurn({
        source: "copilot",
        role: "assistant",
        via: "错误提示",
        text: `执行异常：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setRunning(false);
    }
  };

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-[70] pointer-events-none flex justify-end">
      {/* Semi-transparent click-to-dismiss backdrop */}
      <div
        className="absolute inset-0 bg-black/35 pointer-events-auto"
        onClick={onClose}
        aria-hidden="true"
      />
      <aside
        role="dialog"
        aria-modal="true"
        aria-label={pickLang(language, "全局 AI 伴随助手", "Global AI Copilot")}
        className={`relative pointer-events-auto w-[min(460px,92vw)] h-full flex flex-col border-l shadow-2xl ${
          isLight
            ? "bg-white border-slate-200 text-slate-900"
            : "bg-[#0A1322] border-[#00D9FF]/30 text-[#D7E2EC]"
        }`}
      >
        {/* Header */}
        <div
          className={`px-4 py-3 border-b flex items-center justify-between gap-2 shrink-0 ${
            isLight ? "border-slate-200 bg-slate-50" : "border-[#00D9FF]/20 bg-[#0E1A2E]"
          }`}
        >
          <div className="flex items-center gap-2 min-w-0">
            <Sparkles className={`w-4 h-4 shrink-0 ${isLight ? "text-sky-600" : "text-[#00D9FF]"}`} />
            <div className="min-w-0">
              <div className="text-xs font-mono font-bold truncate">
                {pickLang(language, "全局 AI 伴随助手 (Ctrl+J)", "Global AI Copilot (Ctrl+J)")}
              </div>
              <div className="text-[10px] font-mono opacity-70 truncate">
                {pickLang(
                  language,
                  `跨 FCOS × QTS 共享主线程 · 当前：${activeSystem.toUpperCase()}`,
                  `Shared FCOS × QTS thread · Active: ${activeSystem.toUpperCase()}`
                )}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() => {
                onClose();
                onExpandFullCockpit();
              }}
              className={`px-2 py-1 rounded-md border text-[10px] font-mono flex items-center gap-1 cursor-pointer transition ${
                isLight
                  ? "bg-white hover:bg-slate-100 border-slate-300 text-slate-700"
                  : "bg-[#050B14] hover:bg-[#102235] border-[#00D9FF]/35 text-[#00D9FF]"
              }`}
              title={pickLang(language, "展开全屏 AI 投研驾驶舱", "Open Full-Screen AI Cockpit")}
            >
              <Maximize2 className="w-3 h-3" />
              {pickLang(language, "全屏驾驶舱", "Full Cockpit")}
            </button>
            <button
              type="button"
              onClick={() => {
                clearSharedAiThread();
                setTurns([]);
                onToast(pickLang(language, "已清空统一 AI 对话历史", "Cleared shared AI thread"));
              }}
              className="p-1.5 rounded-md opacity-70 hover:opacity-100 cursor-pointer"
              title={pickLang(language, "清空对话", "Clear thread")}
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-md opacity-70 hover:opacity-100 cursor-pointer"
              aria-label={pickLang(language, "关闭", "Close")}
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Engine selector + One-Click Dual-System Agent Inspection */}
        <div
          className={`px-3 py-2 border-b flex items-center justify-between gap-2 text-[11px] font-mono shrink-0 ${
            isLight ? "border-slate-200 bg-white" : "border-slate-800 bg-[#08101D]"
          }`}
        >
          <div className="flex items-center gap-1">
            {ENGINE_OPTS.map((eng) => {
              const r = getEngineReadiness(eng.id, cliStatus);
              const dotClass =
                r.state === "ready"
                  ? "bg-emerald-400"
                  : r.state === "not_logged_in"
                  ? "bg-amber-400"
                  : r.state === "not_installed"
                  ? "bg-slate-400"
                  : "bg-slate-500/60";
              return (
                <button
                  key={eng.id}
                  type="button"
                  onClick={() => {
                    userPickedEngineRef.current = true;
                    onChangeEngine(eng.id);
                  }}
                  title={`${eng.label} · ${r.label}`}
                  className={`px-2 py-0.5 rounded border cursor-pointer transition flex items-center gap-1 ${
                    activeEngine === eng.id
                      ? isLight
                        ? "bg-sky-600 text-white border-sky-600 font-bold"
                        : "bg-[#00D9FF]/20 text-[#00D9FF] border-[#00D9FF]/60 font-bold"
                      : isLight
                      ? "bg-slate-50 border-slate-200 text-slate-600 hover:bg-slate-100"
                      : "bg-slate-900/60 border-slate-700 text-slate-400 hover:text-slate-200"
                  }`}
                >
                  <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${dotClass}`} />
                  <span>{eng.label}</span>
                </button>
              );
            })}
          </div>
          {onRunJointInspection ? (
            <button
              type="button"
              disabled={inspectBusy || running}
              onClick={() => void handleRunInspection(false)}
              className={`px-2 py-0.5 rounded-md border font-bold flex items-center gap-1 cursor-pointer disabled:opacity-50 transition ${
                isLight
                  ? "bg-emerald-50 hover:bg-emerald-100 border-emerald-300 text-emerald-700"
                  : "bg-emerald-500/15 hover:bg-emerald-500/25 border-emerald-400/50 text-emerald-300"
              }`}
              title={pickLang(
                language,
                "并行执行 FCOS 情报哨兵扫描 + QTS 风控/告警/数据湖联检，生成巡检简报（全局快捷键 Ctrl+Shift+S）",
                "Run FCOS Intel Sentinel + QTS Telemetry Joint Inspection (Ctrl+Shift+S)"
              )}
            >
              <Radar className={`w-3 h-3 shrink-0 ${inspectBusy ? "animate-spin" : ""}`} />
              <span>
                {inspectBusy
                  ? pickLang(language, "巡检中...", "Inspecting...")
                  : pickLang(language, "一键巡检", "Inspect")}
              </span>
              <kbd className="hidden sm:inline text-[9px] px-1 rounded bg-black/15 border border-current/25 opacity-80">
                ⇧S
              </kbd>
            </button>
          ) : (
            <span className="text-[10px] opacity-65">
              {pickLang(language, "支持 @all 并行对比", "Supports @all compare")}
            </span>
          )}
        </div>

        {/* Inline Auth / Install Notice inside Copilot Drawer */}
        {cliStatus &&
          (activeReadiness.state === "not_logged_in" || activeReadiness.state === "not_installed") && (
            <div
              className={`px-3 py-1.5 border-b flex flex-wrap items-center justify-between gap-1.5 text-[11px] font-mono shrink-0 ${
                isLight
                  ? "bg-amber-50 border-amber-200 text-amber-950"
                  : "bg-amber-500/10 border-amber-500/35 text-amber-200"
              }`}
            >
              <span className="truncate">
                ⚠️ {activeEngine.toUpperCase()} · {activeReadiness.label}
              </span>
              <div className="flex items-center gap-1 shrink-0">
                {activeEngine !== "api" && activeReadiness.canInstall && (
                  <button
                    type="button"
                    disabled={cliActionBusy}
                    onClick={() => {
                      setCliActionBusy(true);
                      onToast(`正在后台静默安装 ${activeEngine.toUpperCase()} CLI...`);
                      void installCliEngine(activeEngine as CliEngineId)
                        .then((res) => {
                          if (res.output) onToast(res.output);
                        })
                        .finally(() => setCliActionBusy(false));
                    }}
                    className={`px-2 py-0.5 rounded font-bold cursor-pointer disabled:opacity-50 ${
                      isLight
                        ? "bg-sky-600 text-white"
                        : "bg-sky-500/25 border border-sky-400/50 text-sky-200"
                    }`}
                  >
                    {cliActionBusy ? "安装中..." : "一键安装"}
                  </button>
                )}
                {activeEngine !== "api" && activeReadiness.canLogin && (
                  <button
                    type="button"
                    disabled={cliActionBusy}
                    onClick={() => {
                      setCliActionBusy(true);
                      onToast(`正在核验并拉起 ${activeEngine.toUpperCase()} 授权...`);
                      void launchCliOAuthLogin(activeEngine as CliEngineId)
                        .then((res) => {
                          if (res.output) onToast(res.output);
                        })
                        .finally(() => setCliActionBusy(false));
                    }}
                    className={`px-2 py-0.5 rounded font-bold cursor-pointer disabled:opacity-50 ${
                      isLight
                        ? "bg-amber-600 text-white"
                        : "bg-amber-500/25 border border-amber-400/60 text-amber-100"
                    }`}
                  >
                    {cliActionBusy ? "拉起中..." : activeReadiness.loginBtnLabel}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    if (onOpenApiConfig) {
                      onOpenApiConfig();
                    } else {
                      onExpandFullCockpit();
                    }
                  }}
                  className={`px-1.5 py-0.5 rounded border cursor-pointer ${
                    isLight
                      ? "border-amber-400 text-amber-900"
                      : "border-amber-400/50 text-amber-200"
                  }`}
                >
                  API配置
                </button>
              </div>
            </div>
          )}

        {/* Message List */}
        <div ref={listRef} className="flex-1 overflow-y-auto p-3 space-y-2.5">
          {turns.length === 0 ? (
            <div className="space-y-3 py-4">
              <div
                className={`rounded-xl p-3.5 border text-xs leading-relaxed ${
                  isLight
                    ? "bg-sky-50/70 border-sky-200 text-slate-700"
                    : "bg-[#0F1D32] border-[#00D9FF]/25 text-slate-200"
                }`}
              >
                <div className="font-mono font-bold mb-1 flex items-center gap-1.5">
                  <Bot className="w-4 h-4 text-[#00D9FF]" />
                  {pickLang(language, "统一 AI 投研伴随助手已就绪", "Unified AI Copilot Ready")}
                </div>
                <p className="opacity-85">
                  {pickLang(
                    language,
                    "在 FCOS 或 QTS 任意页面按 Ctrl+J 均可随时唤起，切页绝不丢失上下文。支持自然语言拉取历史行情数据湖、多模型 @all 对比与显式跨端跳转。",
                    "Press Ctrl+J from any FCOS or QTS view without losing context. Supports natural-language Market Lake commands, @all multi-model comparisons, and explicit cross-app navigation."
                  )}
                </p>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {[
                  pickLang(language, "查看本地行情库状态", "Check local Market Lake status"),
                  pickLang(language, "下载 NVDA 近 5 年日线", "Download NVDA 5y daily bars"),
                  pickLang(language, "打开 NVDA K线", "Open NVDA chart"),
                  pickLang(language, "@all 分析今日美股半导体主线", "@all Analyze US semiconductor catalysts"),
                ].map((sample) => (
                  <button
                    key={sample}
                    type="button"
                    onClick={() => void handleSend(sample)}
                    className={`px-2.5 py-1 rounded-lg border text-[11px] font-mono cursor-pointer transition ${
                      isLight
                        ? "bg-slate-50 hover:bg-sky-50 border-slate-200 text-slate-700"
                        : "bg-[#050B14] hover:bg-[#102235] border-slate-700 text-slate-300"
                    }`}
                  >
                    {sample}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            turns.map((m) => (
              <div
                key={m.id}
                className={`rounded-xl p-3 border text-xs whitespace-pre-wrap leading-relaxed ${
                  m.role === "user"
                    ? isLight
                      ? "bg-sky-600 text-white border-sky-600 ml-8"
                      : "bg-[#00D9FF]/15 border-[#00D9FF]/40 text-[#E6F1FF] ml-8"
                    : isLight
                    ? "bg-slate-50 border-slate-200 text-slate-800 mr-4"
                    : "bg-[#0E192B] border-slate-700/80 text-slate-200 mr-4"
                }`}
              >
                <div className="flex items-center justify-between gap-2 text-[10px] font-mono opacity-70 mb-1">
                  <span>
                    {m.role === "user"
                      ? pickLang(language, "你", "You")
                      : m.via || "AI Copilot"}
                  </span>
                  <span>{m.time}</span>
                </div>
                <div>{m.text}</div>
              </div>
            ))
          )}
          {(running || inspectBusy) && (
            <div className="text-xs font-mono opacity-75 px-2">
              {inspectBusy
                ? pickLang(language, "正在执行 FCOS 情报哨兵 × QTS 风控/数据湖联合巡检...", "Running FCOS Intel × QTS Telemetry joint inspection...")
                : pickLang(language, "正在编排模型并注入 QTS 实时只读上下文...", "Orchestrating models with QTS live context...")}
            </div>
          )}
        </div>

        {/* Input Composer */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void handleSend();
          }}
          className={`p-3 border-t flex flex-col gap-2 shrink-0 ${
            isLight ? "border-slate-200 bg-slate-50" : "border-slate-800 bg-[#08101D]"
          }`}
        >
          <textarea
            ref={inputRef}
            rows={2}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void handleSend();
              }
            }}
            placeholder={pickLang(
              language,
              "输入投研问题、@all 多模型对比、或指令（如：下载 AAPL 近 5 年日线 / 打开 NVDA K线）…",
              "Ask a research question, use @all, or run commands (e.g. Open NVDA chart)..."
            )}
            className={`w-full rounded-lg border px-3 py-2 text-xs resize-none focus:outline-none ${
              isLight
                ? "bg-white border-slate-300 text-slate-900 focus:border-sky-500"
                : "bg-[#050B14] border-slate-700 text-[#D7E2EC] focus:border-[#00D9FF]"
            }`}
          />
          <div className="flex items-center justify-between text-[10px] font-mono">
            <div className="flex items-center gap-2 min-w-0">
              <ModelEffortPicker
                engine={activeEngine}
                model={mmConfig.slots[activeEngine]?.model ?? "auto"}
                effort={(mmConfig.slots[activeEngine]?.effort ?? "medium") as ThinkingEffort}
                options={activeEngine === "api" ? [] : cliModelsMap[activeEngine] ?? []}
                compact
                dropUp
                onSelect={(nextModel, nextEffort) => {
                  const cur = loadMultiModelConfig();
                  const nextCfg = {
                    ...cur,
                    slots: {
                      ...cur.slots,
                      [activeEngine]: {
                        ...cur.slots[activeEngine],
                        model: nextModel,
                        effort: nextEffort,
                      },
                    },
                  };
                  saveMultiModelConfig(nextCfg);
                  setMmConfig(nextCfg);
                  window.dispatchEvent(new Event("fcos-module-sync"));
                }}
              />
            </div>
            <button
              type="submit"
              disabled={running || inspectBusy || !input.trim()}
              className={`px-3 py-1 rounded-lg font-bold flex items-center gap-1 cursor-pointer disabled:opacity-45 transition ${
                isLight
                  ? "bg-sky-600 hover:bg-sky-700 text-white"
                  : "bg-[#00D9FF]/20 hover:bg-[#00D9FF]/30 border border-[#00D9FF]/60 text-[#00D9FF]"
              }`}
            >
              <Send className="w-3 h-3" />
              {running
                ? pickLang(language, "执行中...", "Running...")
                : pickLang(language, "发送", "Send")}
            </button>
          </div>
        </form>
      </aside>
    </div>
  );
}
