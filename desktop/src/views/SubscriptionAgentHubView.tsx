import { useEffect, useRef, useState } from "react";
import {
  Terminal,
  Sparkles,
  RefreshCw,
  Send,
  Bot,
  CheckCircle2,
  Database,
  Radar,
  GitBranch,
  BarChart3,
  BookOpen,
  Settings2,
  HelpCircle,
  ArrowUpRight,
  PanelRightClose,
  Trash2,
  ArrowUpToLine,
  ArrowDownToLine,
  GripHorizontal,
  Crown,
  MessageSquare,
  SlidersHorizontal,
  Users,
  AlertTriangle,
  Download,
  Globe,
  KeyRound,
} from "lucide-react";
import {
  GraphRelationItem,
  INITIAL_UNIVERSE,
  IndustryTagItem,
  UniverseAsset,
} from "../data/fcosData";
import { CustomAgent, getAgentDisplayName } from "../data/agentsData";
import { AppLanguage, pickLang } from "../i18n/translations";
import { getTodayEtDate } from "../utils/autopilotSop";
import { recordEditLog } from "../utils/editHistory";
import { decryptSecret, vaultDeleteSecret, vaultGetSecret, vaultSetSecret } from "../utils/secretCrypto";
import { lookupTickerProfile, publishDailyForecastToBridge } from "../utils/qtsBridge";
import {
  buildAgentPromptWithMemory,
  distillAgentPlaybook,
  loadCalibrationPlaybook,
  SUBSCRIPTION_MODEL_PRESETS,
} from "../utils/agentLearning";
import {
  dispatchDirectEngine,
  ENGINE_META,
  getEnabledEngines,
  loadMultiModelConfig,
  ModelStepTrace,
  ModelTaskType,
  MultiModelConfig,
  runAllModelsCompare,
  runMultiModelOrchestration,
  saveMultiModelConfig,
  TASK_TYPE_LABELS,
  TaskRouteTarget,
} from "../utils/multiModelOrchestrator";
import { tryExecuteMarketChatCommand } from "../utils/marketChatCommands";
import { getCachedQtsResearchContext } from "../utils/qtsBridge";
import { appendSharedAiTurn, loadSharedAiThread, subscribeSharedAiThread } from "../utils/sharedAiSession";
import {
  CliDetectResult,
  CliEngineId,
  CliModelOption,
  detectCliEngines,
  fetchCliModels,
  findFirstReadyCliEngine,
  getCachedCliStatus,
  getEngineReadiness,
  installCliEngine,
  launchCliOAuthLogin,
  SUB_CUSTOM_API_KEY_MARKER,
  subscribeCliStatus,
} from "../utils/cliStatus";
import { ModelEffortPicker } from "../components/ModelEffortPicker";
import type { ThinkingEffort } from "../utils/llmDispatcher";

export type SubscriptionEngineId = "claude" | "codex" | "agy" | "api";
type ChatChannelId = "orchestrator" | SubscriptionEngineId;

interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  engine: SubscriptionEngineId | "orchestrator";
  viaLabel?: string;
  text: string;
  actions: { label: string; targetTab: string }[];
  traces?: ModelStepTrace[];
  time: string;
}

interface SubscriptionAgentHubViewProps {
  language: AppLanguage;
  activeEngine: SubscriptionEngineId;
  onChangeEngine: (eng: SubscriptionEngineId) => void;
  openApiConfigSeq?: number;
  agents: CustomAgent[];
  assets: UniverseAsset[];
  onAddAsset: (asset: UniverseAsset) => void;
  onClearAssets: () => void;
  onAddTag: (tag: IndustryTagItem, tickers?: string[]) => void;
  onAddRelation: (rel: Omit<GraphRelationItem, "id">) => void;
  onNavigateTab: (tab: any) => void;
  onToast: (msg: string) => void;
}

const CHANNELS_STORAGE_KEY = "fcos_ai_terminal_channels_v2";

const DEFAULT_CLI_STATUS: CliDetectResult = {
  claude_installed: false,
  claude_logged_in: false,
  claude_version: "检测中...",
  codex_installed: false,
  codex_logged_in: false,
  codex_version: "检测中...",
  agy_installed: false,
  agy_logged_in: false,
  agy_version: "检测中...",
  ollama_installed: false,
  ollama_version: "检测中...",
};

const API_PROVIDER_PRESETS = [
  { label: "OpenAI", url: "https://api.openai.com/v1/chat/completions", model: "gpt-4o-mini" },
  { label: "Anthropic", url: "https://api.anthropic.com/v1/messages", model: "claude-sonnet-4-5" },
  { label: "Gemini", url: "https://generativelanguage.googleapis.com/v1beta", model: "gemini-2.5-flash" },
  { label: "DeepSeek", url: "https://api.deepseek.com/v1/chat/completions", model: "deepseek-chat" },
  { label: "本地 Ollama", url: "http://localhost:11434/v1/chat/completions", model: "qwen2.5:14b" },
] as const;

function makeWelcomeMessage(channel: ChatChannelId): ChatMessage {
  const time = new Date().toTimeString().slice(0, 8);
  if (channel === "orchestrator") {
    return {
      id: `welcome-orch-${Date.now()}`,
      role: "assistant",
      engine: "orchestrator",
      viaLabel: "👑 主控多模型协同引擎",
      time,
      text:
        "欢迎进入 **FCOS 多订阅模型协同指挥台**！\n\n" +
        "• **默认全自动后台托管**：已安装并登录 Antigravity CLI (`agy`) / Claude / Codex 后，FCOS 会直接在后台无窗口自动调用，无需手动打开终端。\n" +
        "• **按任务分配模型**：点击右侧「任务分配」可自由设定盘前预判、盘后复盘、情报核验、供应链深研分别调用哪个订阅模型。\n" +
        "• **单独聊天 & 点名对比**：点击上方频道标签可与任意模型一对一私聊；也可在此频道输入 `@agy` / `@claude` / `@codex` 临时点名，或输入 `@all` 让多模型并行作答对比！",
      actions: [],
    };
  }
  return {
    id: `welcome-${channel}-${Date.now()}`,
    role: "assistant",
    engine: channel,
    viaLabel: `${ENGINE_META[channel].name} · 一对一私聊`,
    time,
    text: `已进入与 **${ENGINE_META[channel].name}** 的独立对话频道。\n本频道所有提问均直接发送给 ${ENGINE_META[channel].short}（已自动挂载复盘经验记忆库），聊天记录独立保存，不与其他频道混淆。`,
    actions: [],
  };
}

export function SubscriptionAgentHubView({
  language,
  activeEngine,
  onChangeEngine,
  openApiConfigSeq = 0,
  agents,
  assets,
  onAddAsset,
  onClearAssets: _onClearAssets,
  onAddTag,
  onAddRelation,
  onNavigateTab,
  onToast,
}: SubscriptionAgentHubViewProps) {
  const [multiCfg, setMultiCfg] = useState<MultiModelConfig>(() => loadMultiModelConfig());
  const [activeChannel, setActiveChannel] = useState<ChatChannelId>("orchestrator");
  const [expandedTraceMsgId, setExpandedTraceMsgId] = useState<string | null>(null);

  const [cliStatus, setCliStatus] = useState<CliDetectResult | null>(() => getCachedCliStatus());
  const effectiveCliStatus: CliDetectResult = cliStatus ?? DEFAULT_CLI_STATUS;
  const [detecting, setDetecting] = useState(false);
  const [liveCliModels, setLiveCliModels] = useState<
    Partial<Record<SubscriptionEngineId, CliModelOption[]>>
  >({});

  useEffect(() => {
    let alive = true;
    const loadModels = async () => {
      const [agyM, claudeM, codexM] = await Promise.all([
        fetchCliModels("agy"),
        fetchCliModels("claude"),
        fetchCliModels("codex"),
      ]);
      if (!alive) return;
      setLiveCliModels({
        ...(agyM ? { agy: agyM } : {}),
        ...(claudeM ? { claude: claudeM } : {}),
        ...(codexM ? { codex: codexM } : {}),
      });
    };
    void loadModels();
    return () => {
      alive = false;
    };
  }, []);
  const [activatingEngine, setActivatingEngine] = useState<string | null>(null);
  const [installingEngine, setInstallingEngine] = useState<string | null>(null);
  const [showTaskRouting, setShowTaskRouting] = useState(false);
  const [showSetupGuide, setShowSetupGuide] = useState(false);
  const [showApiConfig, setShowApiConfig] = useState(false);
  const [apiKeySavedHint, setApiKeySavedHint] = useState(
    () => localStorage.getItem(SUB_CUSTOM_API_KEY_MARKER) === "1"
  );
  const lastApiSeqRef = useRef(openApiConfigSeq);

  useEffect(() => {
    if (openApiConfigSeq > 0 && openApiConfigSeq !== lastApiSeqRef.current) {
      lastApiSeqRef.current = openApiConfigSeq;
      setEngineCollapsed(false);
      try {
        localStorage.setItem("fcos_sub_engine_collapsed_v2", "0");
      } catch {
        // ignore
      }
      setShowApiConfig(true);
    }
  }, [openApiConfigSeq]);

  const [apiBaseUrl, setApiBaseUrl] = useState(
    () => localStorage.getItem("fcos_sub_api_url") || "http://localhost:11434/v1/chat/completions"
  );
  const [apiKey, setApiKey] = useState("");
  useEffect(() => {
    let active = true;
    const inTauri = Boolean(
      (window as unknown as { __TAURI_INTERNALS__?: { invoke?: unknown } }).__TAURI_INTERNALS__?.invoke
    );
    (async () => {
      // 迁移历史明文/旧密文到 DPAPI 保险库；桌面端绝不将已存 DPAPI 密钥拉回 JS 明文状态，避免绕过 rust_llm_dispatch
      const enc = localStorage.getItem("fcos_sub_api_key_enc");
      const legacyPlain = localStorage.getItem("fcos_sub_api_key");
      if (enc || legacyPlain) {
        const recovered = enc ? await decryptSecret(enc) : legacyPlain || "";
        if (recovered) {
          await vaultSetSecret("sub_custom_api_key", recovered);
          localStorage.removeItem("fcos_sub_api_key_enc");
          localStorage.removeItem("fcos_sub_api_key");
          if (!inTauri && active) setApiKey(recovered);
        }
        return;
      }
      if (!inTauri) {
        const vaultVal = await vaultGetSecret("sub_custom_api_key");
        if (vaultVal && active) setApiKey(vaultVal);
      }
    })();
    return () => {
      active = false;
    };
  }, []);
  const [apiModel, setApiModel] = useState(
    () => localStorage.getItem("fcos_sub_api_model") || "claude-sonnet-4-5"
  );

  const [playbookCount, setPlaybookCount] = useState(() => loadCalibrationPlaybook().learnedCount);
  const [learningBusy, setLearningBusy] = useState(false);
  const [selectedAgentId, setSelectedAgentId] = useState<string>(agents[0]?.id ?? "ag-9");
  const [input, setInput] = useState("");
  const [running, setRunning] = useState(false);

  // Keep multiCfg synced if external modules update engine
  useEffect(() => {
    const syncAll = () => {
      setPlaybookCount(loadCalibrationPlaybook().learnedCount);
      setMultiCfg(loadMultiModelConfig());
    };
    window.addEventListener("fcos-module-sync", syncAll);
    return () => window.removeEventListener("fcos-module-sync", syncAll);
  }, []);

  // Sync external activeEngine prop into leadEngine if changed externally
  useEffect(() => {
    if (activeEngine && activeEngine !== multiCfg.leadEngine) {
      const next: MultiModelConfig = {
        ...multiCfg,
        leadEngine: activeEngine,
        slots: {
          ...multiCfg.slots,
          [activeEngine]: { ...multiCfg.slots[activeEngine], enabled: true },
        },
      };
      setMultiCfg(next);
      saveMultiModelConfig(next);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeEngine]);

  const updateMultiCfg = (updater: (prev: MultiModelConfig) => MultiModelConfig) => {
    const next = updater(multiCfg);
    saveMultiModelConfig(next);
    setMultiCfg(next);
    if (next.leadEngine !== activeEngine) {
      onChangeEngine(next.leadEngine);
    }
  };

  // Right-side LLM Subscription Engine drawer collapse state (OPEN by default so users immediately see real auth status & 1-click login)
  const [engineCollapsed, setEngineCollapsed] = useState<boolean>(
    () => localStorage.getItem("fcos_sub_engine_collapsed_v2") === "1"
  );

  // Persisted user-dragged chat input height (dragging UP increases height)
  const [inputHeight, setInputHeight] = useState<number>(() => {
    const saved = Number(localStorage.getItem("fcos_ai_terminal_input_h_v1"));
    return saved >= 42 && saved <= 320 ? saved : 68;
  });

  const chatListRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const resizeInputRef = useRef<{ startY: number; startH: number } | null>(null);

  // Per-channel persisted chat history (auto-migrating v1 messages into "orchestrator")
  const [channelMessages, setChannelMessages] = useState<Record<ChatChannelId, ChatMessage[]>>(
    () => {
      try {
        const savedV2 = localStorage.getItem(CHANNELS_STORAGE_KEY);
        if (savedV2) {
          const parsed = JSON.parse(savedV2) as Partial<Record<ChatChannelId | "gemini", ChatMessage[]>>;
          const agyMsgs = parsed.agy?.length ? parsed.agy : parsed.gemini?.length ? parsed.gemini : [makeWelcomeMessage("agy")];
          return {
            orchestrator: parsed.orchestrator?.length
              ? parsed.orchestrator
              : [makeWelcomeMessage("orchestrator")],
            agy: agyMsgs,
            claude: parsed.claude?.length ? parsed.claude : [makeWelcomeMessage("claude")],
            codex: parsed.codex?.length ? parsed.codex : [makeWelcomeMessage("codex")],
            api: parsed.api?.length ? parsed.api : [makeWelcomeMessage("api")],
          };
        }
        const legacy = localStorage.getItem("fcos_sub_agent_chat_v1");
        if (legacy) {
          const parsedLegacy = JSON.parse(legacy) as ChatMessage[];
          if (Array.isArray(parsedLegacy) && parsedLegacy.length > 0) {
            return {
              orchestrator: parsedLegacy,
              agy: [makeWelcomeMessage("agy")],
              claude: [makeWelcomeMessage("claude")],
              codex: [makeWelcomeMessage("codex")],
              api: [makeWelcomeMessage("api")],
            };
          }
        }
      } catch {
        // fallback below
      }
      return {
        orchestrator: [makeWelcomeMessage("orchestrator")],
        agy: [makeWelcomeMessage("agy")],
        claude: [makeWelcomeMessage("claude")],
        codex: [makeWelcomeMessage("codex")],
        api: [makeWelcomeMessage("api")],
      };
    }
  );

  const messages = channelMessages[activeChannel] ?? [];

  const updateChannelMessages = (
    ch: ChatChannelId,
    updater: (prev: ChatMessage[]) => ChatMessage[]
  ) => {
    setChannelMessages((all) => {
      const updatedList = updater(all[ch] ?? []).slice(-180);
      const nextAll = { ...all, [ch]: updatedList };
      try {
        localStorage.setItem(CHANNELS_STORAGE_KEY, JSON.stringify(nextAll));
      } catch {
        // ignore quota
      }
      return nextAll;
    });
  };

  // 记录主控频道已手动清空或单条删除的 shared ID / 水位时间戳，彻底杜绝已删伴随抽屉消息复活
  const dismissedSharedRef = useRef<{ clearedBeforeTs: number; deletedIds: Set<string> }>(
    (() => {
      try {
        const raw = localStorage.getItem("fcos_ai_hub_dismissed_shared_v1");
        if (raw) {
          const p = JSON.parse(raw) as { clearedBeforeTs?: number; deletedIds?: string[] };
          return {
            clearedBeforeTs: Number(p.clearedBeforeTs) || 0,
            deletedIds: new Set(Array.isArray(p.deletedIds) ? p.deletedIds : []),
          };
        }
      } catch {
        // ignore
      }
      return { clearedBeforeTs: 0, deletedIds: new Set<string>() };
    })()
  );

  const persistDismissedShared = () => {
    try {
      localStorage.setItem(
        "fcos_ai_hub_dismissed_shared_v1",
        JSON.stringify({
          clearedBeforeTs: dismissedSharedRef.current.clearedBeforeTs,
          deletedIds: Array.from(dismissedSharedRef.current.deletedIds).slice(-200),
        })
      );
    } catch {
      // ignore quota
    }
  };

  // Subscribe to shared AI thread so turns sent from GlobalAiCopilotDrawer appear live in Orchestrator channel
  useEffect(() => {
    const syncShared = () => {
      const shared = loadSharedAiThread(40).filter(
        (t) =>
          t.source === "copilot" &&
          t.ts > dismissedSharedRef.current.clearedBeforeTs &&
          !dismissedSharedRef.current.deletedIds.has(`shared-${t.id}`) &&
          !dismissedSharedRef.current.deletedIds.has(t.id)
      );
      if (shared.length === 0) return;
      setChannelMessages((all) => {
        const existing = all.orchestrator ?? [];
        const existingIds = new Set(existing.map((m) => m.id));
        const additions: ChatMessage[] = [];
        for (const t of shared) {
          const cid = `shared-${t.id}`;
          if (!existingIds.has(cid) && !existingIds.has(t.id)) {
            additions.push({
              id: cid,
              role: t.role,
              engine: "orchestrator",
              viaLabel: t.via ? `伴随抽屉 · ${t.via}` : "AI 伴随抽屉",
              text: t.text,
              actions: [],
              time: t.time,
            });
          }
        }
        if (additions.length === 0) return all;
        const merged = [...existing, ...additions].slice(-180);
        const nextAll = { ...all, orchestrator: merged };
        try {
          localStorage.setItem(CHANNELS_STORAGE_KEY, JSON.stringify(nextAll));
        } catch {
          // ignore quota
        }
        return nextAll;
      });
    };
    syncShared();
    return subscribeSharedAiThread(syncShared);
  }, []);

  const inputHeightRef = useRef(inputHeight);
  inputHeightRef.current = inputHeight;

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      if (!resizeInputRef.current) return;
      const dyUp = resizeInputRef.current.startY - e.clientY;
      const nextH = Math.max(42, Math.min(300, resizeInputRef.current.startH + dyUp));
      inputHeightRef.current = nextH;
      setInputHeight(nextH);
    };
    const onUp = () => {
      if (!resizeInputRef.current) return;
      resizeInputRef.current = null;
      try {
        localStorage.setItem("fcos_ai_terminal_input_h_v1", String(inputHeightRef.current));
      } catch {
        // ignore storage errors
      }
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
  }, []);

  const handleDeleteMessage = (id: string) => {
    if (activeChannel === "orchestrator" && id.startsWith("shared-")) {
      dismissedSharedRef.current.deletedIds.add(id);
      persistDismissedShared();
    }
    updateChannelMessages(activeChannel, (list) => {
      const filtered = list.filter((m) => m.id !== id);
      return filtered.length > 0 ? filtered : [makeWelcomeMessage(activeChannel)];
    });
  };

  const handleClearMessages = () => {
    if (activeChannel === "orchestrator") {
      dismissedSharedRef.current.clearedBeforeTs = Date.now();
      dismissedSharedRef.current.deletedIds.clear();
      persistDismissedShared();
    }
    updateChannelMessages(activeChannel, () => [makeWelcomeMessage(activeChannel)]);
    recordEditLog("AI 终端", `清空频道 [${activeChannel}] 聊天记录`);
    onToast("已清空当前频道聊天记录");
  };

  const scrollToTop = () => {
    if (chatListRef.current) chatListRef.current.scrollTop = 0;
  };
  const scrollToBottom = () => {
    if (chatListRef.current) {
      chatListRef.current.scrollTop = chatListRef.current.scrollHeight;
    }
  };

  useEffect(() => {
    if (chatListRef.current) {
      chatListRef.current.scrollTop = chatListRef.current.scrollHeight;
    }
  }, [messages.length, activeChannel]);

  const probeAllCli = async (force = true) => {
    setDetecting(true);
    try {
      const res = await detectCliEngines(force);
      if (res) {
        setCliStatus(res);
      }
    } finally {
      setDetecting(false);
    }
  };

  const handleActivateCliInBackground = async (engId: SubscriptionEngineId) => {
    if (engId === "api" || activatingEngine || installingEngine) return;
    setActivatingEngine(engId);
    onToast(`正在核验并拉起 ${ENGINE_META[engId].short} 授权...`);
    try {
      const res = await launchCliOAuthLogin(engId as CliEngineId);
      if (res?.output) {
        onToast(res.output);
      } else {
        onToast(`已尝试从 FCOS 后台拉起 ${ENGINE_META[engId].short} 授权`);
      }
    } finally {
      setActivatingEngine(null);
    }
  };

  const handleInstallCli = async (engId: SubscriptionEngineId) => {
    if (engId === "api" || installingEngine || activatingEngine) return;
    setInstallingEngine(engId);
    onToast(`正在后台静默安装 ${ENGINE_META[engId].short} CLI（无需打开终端，请稍候）...`);
    try {
      const res = await installCliEngine(engId as CliEngineId);
      if (res?.output) {
        onToast(res.output);
      }
    } finally {
      setInstallingEngine(null);
    }
  };

  useEffect(() => {
    const unsub = subscribeCliStatus((next) => setCliStatus(next));
    if (!getCachedCliStatus()) {
      void probeAllCli(false);
    }
    return () => {
      unsub();
    };
  }, []);

  const handleTriggerLearn = async () => {
    setLearningBusy(true);
    try {
      const pb = await distillAgentPlaybook();
      setPlaybookCount(pb.learnedCount);
      recordEditLog(
        "多模型协同 · 经验学习",
        `已完成 ${pb.learnedCount} 条复盘经验蒸馏学习 (${pb.learnedVia})`
      );
      onToast(`已通过「${pb.learnedVia}」内化学习 ${pb.learnedCount} 条复盘经验`);
    } catch {
      onToast("经验蒸馏学习失败（请检查本地存储空间或模型配置）");
    } finally {
      setLearningBusy(false);
    }
  };

  const executeSystemOperations = (rawPrompt: string, executorLabel: string) => {
    const summaryLines: string[] = [];
    const actions: { label: string; targetTab: string }[] = [];

    const tickers = Array.from(
      new Set(
        (rawPrompt.toUpperCase().match(/\b[A-Z]{2,5}\b/g) || []).filter(
          (tk) =>
            !["ADD", "CLI", "API", "AI", "ETF", "USD", "IPO", "SEC", "EUV", "HBM", "ALL", "CLAUDE", "CODEX", "AGY"].includes(
              tk
            )
        )
      )
    );

    // 严格门控：仅在用户明确下达写入/创建动作指令时才修改业务库，避免普通投研问答误污染资产、标签、图谱或复盘日志
    const explicitWriteIntent = /(?:添加|新增|新建|创建|录入|写入|保存|归档|建立|记录|\badd\b|\bcreate\b|\bsave\b|\barchive\b|\blink\b)/i.test(
      rawPrompt
    );

    if (
      (rawPrompt.includes("清空") || rawPrompt.toUpperCase().includes("CLEAR")) &&
      (rawPrompt.includes("资产") || rawPrompt.includes("宇宙"))
    ) {
      summaryLines.push("⚠ 安全保护：为防止误删，资产宇宙已禁止免密清空；如需全量清零请前往「治理与托管 → 外观与备份」输入保护密码执行。");
      actions.push({ label: "前往治理中心", targetTab: "governance" });
    } else if (
      explicitWriteIntent &&
      tickers.length > 0 &&
      (rawPrompt.includes("加") || rawPrompt.includes("添加") || rawPrompt.includes("录入") || rawPrompt.includes("宇宙") || rawPrompt.includes("跟踪"))
    ) {
      const toLookup = tickers.filter((tk) => !assets.some((a) => a.ticker === tk));
      if (toLookup.length > 0) {
        void Promise.all(
          toLookup.map(async (tk) => {
            const ref = INITIAL_UNIVERSE.find((u) => u.ticker === tk);
            if (ref) {
              onAddAsset(ref);
              return;
            }
            const prof = await lookupTickerProfile(tk);
            onAddAsset({
              ticker: tk,
              issuer: prof?.found && prof.issuer ? prof.issuer : `${tk} Corp.`,
              group: prof?.found && prof.group ? prof.group : "美股核心研究标的",
              tier: "T2",
              status: "active",
              exchange: prof?.found && prof.exchange ? prof.exchange : "NASDAQ",
              asset_type: prof?.found ? prof.asset_type : "EQUITY",
              currency: "USD",
              filing_regime: prof?.asset_type === "ETF" ? "ETF" : "10-K/8-K",
            });
          })
        );
        summaryLines.push(`✓ 已自动查档并向「资产宇宙」添加 ${toLookup.length} 个标的：${toLookup.map((t) => `$${t}`).join("、")}`);
        actions.push({ label: "查看资产宇宙", targetTab: "universe" });
      }
    }

    if (explicitWriteIntent && (rawPrompt.includes("行业") || rawPrompt.includes("标签") || rawPrompt.includes("板块"))) {
      const matchName =
        rawPrompt.match(/(?:创建|新建|添加)\s*([^\s，。；]+?)\s*(?:行业|标签|板块)/)?.[1] ||
        "AI 算力与先进封装";
      const slug = `sub-${Date.now().toString().slice(-4)}`;
      const targetTickers = tickers.length > 0 ? tickers : ["NVDA", "TSM", "ASML"];
      onAddTag(
        {
          slug,
          name: matchName,
          tag_type: "theme",
          parent_slug: null,
          description: `由 ${executorLabel} 自动创建并映射`,
        },
        targetTickers
      );
      summaryLines.push(`✓ 已在「多维行业」创建标签「${matchName}」并关联 ${targetTickers.map((t) => `$${t}`).join("、")}`);
      actions.push({ label: "查看多维行业", targetTab: "industry" });
    }

    if (
      explicitWriteIntent &&
      (rawPrompt.includes("连接") || rawPrompt.includes("供应链") || rawPrompt.includes("上下游") || rawPrompt.includes("图谱")) &&
      tickers.length >= 2
    ) {
      const s = tickers[0];
      const t = tickers[1];
      onAddRelation({
        source_ticker: s,
        target_ticker: t,
        relation_type: "候选供应链传导",
        evidence_tier: "C",
        status: "pending_review",
        mechanism: `由 ${executorLabel} 依据指令录入候选关系（待人工审核晋升）`,
      });
      summaryLines.push(`✓ 已在「供应链图谱」录入候选连接：$${s} → $${t}（C 级待审）`);
      actions.push({ label: "查看供应链图谱", targetTab: "sciie" });
    }

    if (
      explicitWriteIntent &&
      (rawPrompt.includes("写入预判") ||
        rawPrompt.includes("保存预判") ||
        rawPrompt.includes("记录预判") ||
        rawPrompt.includes("保存行情") ||
        ((rawPrompt.includes("预判") || rawPrompt.includes("复盘")) && rawPrompt.includes("每日行情分析")))
    ) {
      try {
        const key = "fcos_daily_market_journal_v1";
        const prev = JSON.parse(localStorage.getItem(key) || "[]");
        const etToday = getTodayEtDate();
        const newNote = {
          id: `note-${Date.now()}`,
          date: etToday,
          author: executorLabel,
          authorType: "agent" as const,
          tickers: tickers.length > 0 ? tickers.join(", ") : "SPY, QQQ",
          prediction: rawPrompt.slice(0, 100),
          analysis: `由 ${executorLabel} 根据显式记录指令保存。`,
        };
        localStorage.setItem(key, JSON.stringify([newNote, ...prev]));
        void publishDailyForecastToBridge(newNote);
        window.dispatchEvent(new Event("fcos-module-sync"));
        recordEditLog("AI 终端 · 每日行情分析", `记录每日行情预判 (${newNote.tickers})`);
        summaryLines.push(`✓ 已在「每日行情分析」保存预判日志 (${newNote.tickers})`);
        actions.push({ label: "查看每日行情分析", targetTab: "market" });
      } catch {
        // ignore
      }
    }

    if (explicitWriteIntent && (rawPrompt.includes("知识") || rawPrompt.includes("归档") || rawPrompt.includes("纪要") || rawPrompt.includes("资料"))) {
      try {
        const key = "fcos_knowledge_items_v2";
        const prev = JSON.parse(localStorage.getItem(key) || "[]");
        const tk = tickers[0] ?? "SPY";
        const etToday = getTodayEtDate();
        const newDoc = {
          id: `doc-${Date.now()}`,
          title: rawPrompt.slice(0, 36),
          ticker: tk,
          category: "产业链调研",
          date: etToday,
          summary: `由 ${executorLabel} 按显式指令归档的研究资料。`,
        };
        localStorage.setItem(key, JSON.stringify([newDoc, ...prev]));
        localStorage.setItem("fcos_kv_active_folder", "research_docs");
        window.dispatchEvent(new Event("fcos-module-sync"));
        recordEditLog("AI 终端 · 知识库", `归档资料「${newDoc.title}」`);
        summaryLines.push(`✓ 已将研究资料归档至「知识资料库」($${tk})`);
        actions.push({ label: "查看知识资料库", targetTab: "knowledge" });
      } catch {
        // ignore
      }
    }

    return { summaryLines, actions, tickers };
  };

  const handleSendPrompt = async (customPrompt?: string) => {
    const q = (customPrompt ?? input).trim();
    if (!q || running) return;
    if (!customPrompt) setInput("");

    const targetChannel = activeChannel;
    const nowStr = new Date().toTimeString().slice(0, 8);
    const userMsg: ChatMessage = {
      id: `u-${Date.now()}`,
      role: "user",
      engine: targetChannel,
      text: q,
      actions: [],
      time: nowStr,
    };
    updateChannelMessages(targetChannel, (prev) => [...prev, userMsg]);
    setRunning(true);

    try {
      const chosenAgent = agents.find((a) => a.id === selectedAgentId) ?? agents[0];
      const agentName = chosenAgent ? getAgentDisplayName(chosenAgent, language) : "研究总管";
      const enabledEngines = getEnabledEngines(multiCfg);
      const executorLabel =
        targetChannel === "orchestrator"
          ? `👑 主导协同 (${ENGINE_META[multiCfg.leadEngine].short} 统筹 ${enabledEngines.length} 模型)`
          : ENGINE_META[targetChannel].name;

      // 0. 优先拦截自然语言历史行情入湖 / 数据湖目录 / 每日自动更新调度指令（避免误入每日预判模板）
      const cleanQ = q.replace(/^@(agy|claude|codex|api|all)\s*/i, "").trim() || q;
      const marketCmd = await tryExecuteMarketChatCommand(cleanQ);
      if (marketCmd.handled) {
        recordEditLog("AI 终端 · 历史行情数据湖", q.slice(0, 36));
        appendSharedAiTurn({ role: "user", source: "cockpit", text: q });
        appendSharedAiTurn({ role: "assistant", source: "cockpit", via: "QTS DataLake", text: marketCmd.reply });
        updateChannelMessages(targetChannel, (prev) => [
          ...prev,
          {
            id: `a-${Date.now()}`,
            role: "assistant",
            engine: targetChannel,
            viaLabel: "QTS 历史行情数据湖引擎",
            text: marketCmd.reply,
            actions: [{ label: "查看历史行情调度设置", targetTab: "governance" }],
            time: new Date().toTimeString().slice(0, 8),
          },
        ]);
        return;
      }

      // 1. Execute FCOS live actions
      const { summaryLines, actions, tickers } = executeSystemOperations(q, executorLabel);

      if (q.includes("学习") && (q.includes("经验") || q.includes("复盘"))) {
        const pb = await distillAgentPlaybook();
        setPlaybookCount(pb.learnedCount);
        localStorage.setItem("fcos_kv_active_folder", "exp_bank");
        summaryLines.push(`✓ 已调度多模型完成 ${pb.learnedCount} 条复盘经验蒸馏学习`);
        actions.push({ label: "查看知识资料库·经验集中库", targetTab: "knowledge" });
      }

      // 2. Build memory + QTS real research/anti-overfitting context injected prompt
      const qtsCtx = await getCachedQtsResearchContext();
      const enrichedPrompt =
        buildAgentPromptWithMemory(cleanQ, {
          agent: chosenAgent,
          tickers,
        }) + `\n\n${qtsCtx.summaryText}`;
      const inTauri = Boolean(
        (window as unknown as { __TAURI_INTERNALS__?: { invoke?: unknown } }).__TAURI_INTERNALS__?.invoke
      );
      // 桌面端始终走 Rust DPAPI 代理；仅当用户显式保存过自定义 URL/Key 时覆盖 baseUrl，避免默认 localhost:11434 覆盖治理页云端数据源
      const savedCustomUrl = (localStorage.getItem("fcos_sub_api_url") || "").trim();
      const hasCustomApi =
        Boolean(savedCustomUrl) || localStorage.getItem(SUB_CUSTOM_API_KEY_MARKER) === "1";
      const apiOpts = inTauri
        ? hasCustomApi
          ? { baseUrl: savedCustomUrl || apiBaseUrl, model: apiModel }
          : { model: apiModel }
        : { baseUrl: apiBaseUrl, model: apiModel, apiKey };

      // 3. Route according to active channel or @mention syntax
      let dispatchRes;
      const mentionMatch = q.match(/^@(agy|claude|codex|api|all)\b/i);
      const mentionTag = mentionMatch ? mentionMatch[1].toLowerCase() : null;

      if (targetChannel !== "orchestrator") {
        // Dedicated 1-on-1 private chat with selected model
        dispatchRes = await dispatchDirectEngine(
          targetChannel,
          enrichedPrompt,
          targetChannel === "api" ? apiOpts : { model: multiCfg.slots[targetChannel].model }
        );
      } else if (mentionTag === "all") {
        dispatchRes = await runAllModelsCompare(enrichedPrompt, apiOpts);
      } else if (
        mentionTag === "agy" ||
        mentionTag === "claude" ||
        mentionTag === "codex" ||
        mentionTag === "api"
      ) {
        dispatchRes = await dispatchDirectEngine(
          mentionTag,
          enrichedPrompt,
          mentionTag === "api" ? apiOpts : { model: multiCfg.slots[mentionTag].model }
        );
      } else if (
        chosenAgent?.engineOverride &&
        chosenAgent.engineOverride !== "default"
      ) {
        // 严格遵循当前所选智能体的独立引擎 + 专属模型绑定
        const eng = chosenAgent.engineOverride;
        const agentModel =
          chosenAgent.modelOverride && chosenAgent.modelOverride !== "auto"
            ? chosenAgent.modelOverride
            : multiCfg.slots[eng].model;
        dispatchRes = await dispatchDirectEngine(
          eng,
          enrichedPrompt,
          eng === "api" ? { ...apiOpts, model: agentModel === "auto" ? apiModel : agentModel } : { model: agentModel }
        );
      } else {
        // Default: Lead Model Orchestration (Lead dispatches subtasks to enabled worker models in parallel & synthesizes)
        dispatchRes = await runMultiModelOrchestration(enrichedPrompt, apiOpts);
      }

      let finalReply = "";
      if (summaryLines.length > 0) {
        finalReply += `【${dispatchRes.via} × ${agentName}】已完成系统操作：\n${summaryLines.join("\n")}\n\n`;
      }
      if (dispatchRes.finalText) {
        finalReply += dispatchRes.finalText;
      } else {
        const activePoolStr = enabledEngines.map((e) => ENGINE_META[e].short).join(" + ");
        finalReply +=
          summaryLines.length > 0
            ? "所有数据已实时写入对应模块并同步至「修改编辑记录」，您可点击下方按钮跳转核验。"
            : targetChannel === "orchestrator"
            ? `【${dispatchRes.via} × ${agentName}】未能获得实时模型回复（当前启用池：${activePoolStr}，主导：${ENGINE_META[multiCfg.leadEngine].short}）。\n${
                dispatchRes.authRequired
                  ? "⚠️ 检测到所选订阅 CLI 尚未完成浏览器账号授权！请直接点击上方黄色横幅或右侧卡片中的「🌐 一键浏览器登录」（全程免终端），或点击「🔑 API 配置」改用 API Key。"
                  : "提示：若尚未安装/登录对应订阅 CLI（agy / claude / codex），请直接在右侧卡片点击「一键安装」或「一键浏览器登录」，完成后即自动后台静默托管。"
              }`
            : `【${ENGINE_META[targetChannel].name} · 一对一私聊】尚未连通实时模型。\n${
                dispatchRes.authRequired
                  ? `⚠️ 检测到 ${ENGINE_META[targetChannel].short} 尚未完成账号授权登录！请点击上方横幅或右侧卡片中的「🌐 一键浏览器登录」（零黑框终端），授权完成后 FCOS 将自动接管。`
                  : `提示：请点击上方横幅或右侧卡片中的「一键安装 / 一键登录」或「API 配置」，完成后即可直接与 ${ENGINE_META[targetChannel].short} 实时深度对话。`
              }`;
      }

      const aiMsg: ChatMessage = {
        id: `a-${Date.now()}`,
        role: "assistant",
        engine: targetChannel,
        viaLabel: dispatchRes.via,
        text: finalReply,
        actions,
        traces: dispatchRes.steps,
        time: new Date().toTimeString().slice(0, 8),
      };
      updateChannelMessages(targetChannel, (prev) => [...prev, aiMsg]);
      appendSharedAiTurn({
        id: userMsg.id,
        source: "cockpit",
        role: "user",
        text: q,
        time: userMsg.time,
      });
      appendSharedAiTurn({
        id: aiMsg.id,
        source: "cockpit",
        role: "assistant",
        via: dispatchRes.via,
        text: finalReply,
        time: aiMsg.time,
      });
      if (summaryLines.length > 0) {
        onToast(`${dispatchRes.via} 已执行 ${summaryLines.length} 项系统操作`);
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      updateChannelMessages(targetChannel, (prev) => [
        ...prev,
        {
          id: `a-err-${Date.now()}`,
          role: "assistant",
          engine: targetChannel,
          viaLabel: "执行异常",
          text: `多模型指令执行异常：${errMsg}`,
          actions: [],
          time: new Date().toTimeString().slice(0, 8),
        },
      ]);
      onToast(`指令执行异常：${errMsg}`);
    } finally {
      setRunning(false);
    }
  };

  const QUICK_MACROS = [
    {
      label: "@all 并行对比分析 NVDA 与 TSM 明日走势",
      prompt: "@all 请结合当前高优情报与复盘经验，对比分析 NVDA 与 TSM 明日美股走势及主要风险点",
      icon: Users,
    },
    {
      label: "多模型协同：生成今日盘前预判并写入每日行情分析",
      prompt: "帮我结合当前情报撰写今日美股 NVDA, TSM, VST 盘前行情预判并保存到每日行情分析",
      icon: BarChart3,
    },
    {
      label: "批量录入核心科技标的到资产宇宙",
      prompt: "把 NVDA, TSM, ASML, VST, SKHYN, SPCX 添加到资产宇宙",
      icon: Database,
    },
    {
      label: "创建「AI算力与先进封装」行业并绑定标的",
      prompt: "创建 AI算力与先进封装 行业标签并关联 NVDA, TSM, ASML",
      icon: Radar,
    },
    {
      label: "在供应链图谱建立 ASML → TSM 传导边",
      prompt: "连接供应链图谱 ASML 到 TSM（High-NA EUV 核心设备）",
      icon: GitBranch,
    },
    {
      label: "归档 CoWoS-L 调研纪要至知识资料库",
      prompt: "归档台积电 TSM CoWoS-L 先进封装扩产 22% 产业链调研纪要到知识资料库",
      icon: BookOpen,
    },
  ];

  const ENGINE_LIST: {
    id: SubscriptionEngineId;
    short: string;
    title: string;
    sub: string;
    installed: boolean;
    loggedIn: boolean;
    needsLogin: boolean;
    canInstall: boolean;
    statusBadge: string;
  }[] = [
    {
      id: "agy",
      short: "Antigravity",
      title: "Antigravity CLI (agy)",
      sub: effectiveCliStatus.agy_installed
        ? effectiveCliStatus.agy_logged_in
          ? `v${effectiveCliStatus.agy_version} · 自动复用 Antigravity 授权`
          : `已安装 v${effectiveCliStatus.agy_version} · 尚未登录授权`
        : "复用 Antigravity 订阅套餐（零终端后台托管）",
      installed: effectiveCliStatus.agy_installed,
      loggedIn: effectiveCliStatus.agy_installed && effectiveCliStatus.agy_logged_in,
      needsLogin: effectiveCliStatus.agy_installed && !effectiveCliStatus.agy_logged_in,
      canInstall: Boolean(cliStatus) && !effectiveCliStatus.agy_installed,
      statusBadge: !cliStatus
        ? "检测中"
        : !effectiveCliStatus.agy_installed
        ? "未安装"
        : effectiveCliStatus.agy_logged_in
        ? "✓ 已登录"
        : "⚠ 未登录",
    },
    {
      id: "claude",
      short: "Claude",
      title: "Claude Code (Pro/Max)",
      sub: effectiveCliStatus.claude_installed
        ? effectiveCliStatus.claude_logged_in
          ? `${effectiveCliStatus.claude_version} · 后台静默沙箱就绪`
          : `已安装 ${effectiveCliStatus.claude_version} · 尚未登录账号`
        : "复用 Claude Pro / Max 订阅（免 API 费）",
      installed: effectiveCliStatus.claude_installed,
      loggedIn: effectiveCliStatus.claude_installed && effectiveCliStatus.claude_logged_in,
      needsLogin: effectiveCliStatus.claude_installed && !effectiveCliStatus.claude_logged_in,
      canInstall: Boolean(cliStatus) && !effectiveCliStatus.claude_installed,
      statusBadge: !cliStatus
        ? "检测中"
        : !effectiveCliStatus.claude_installed
        ? "未安装"
        : effectiveCliStatus.claude_logged_in
        ? "✓ 已登录"
        : "⚠ 未登录",
    },
    {
      id: "codex",
      short: "Codex",
      title: "OpenAI Codex (Plus/Pro)",
      sub: effectiveCliStatus.codex_installed
        ? effectiveCliStatus.codex_logged_in
          ? `${effectiveCliStatus.codex_version} · 后台静默沙箱就绪`
          : `已安装 ${effectiveCliStatus.codex_version} · 尚未登录账号`
        : "复用 ChatGPT Plus / Pro 订阅（免 API 费）",
      installed: effectiveCliStatus.codex_installed,
      loggedIn: effectiveCliStatus.codex_installed && effectiveCliStatus.codex_logged_in,
      needsLogin: effectiveCliStatus.codex_installed && !effectiveCliStatus.codex_logged_in,
      canInstall: Boolean(cliStatus) && !effectiveCliStatus.codex_installed,
      statusBadge: !cliStatus
        ? "检测中"
        : !effectiveCliStatus.codex_installed
        ? "未安装"
        : effectiveCliStatus.codex_logged_in
        ? "✓ 已登录"
        : "⚠ 未登录",
    },
    {
      id: "api",
      short: "API",
      title: "API Key / 本地 Ollama",
      sub: `接口: ${apiBaseUrl.slice(0, 28)}${apiBaseUrl.length > 28 ? "..." : ""}`,
      installed: effectiveCliStatus.ollama_installed || Boolean(apiKey),
      loggedIn: getEngineReadiness("api", cliStatus).state === "ready",
      needsLogin: getEngineReadiness("api", cliStatus).state !== "ready",
      canInstall: false,
      statusBadge: getEngineReadiness("api", cliStatus).state === "ready" ? "✓ 已就绪" : "待配Key",
    },
  ];

  const enabledEngines = getEnabledEngines(multiCfg);
  const inspectedEngine: SubscriptionEngineId =
    activeChannel === "orchestrator" ? multiCfg.leadEngine : activeChannel;
  const inspectedReadiness = getEngineReadiness(inspectedEngine, cliStatus);
  const firstReadyCli = findFirstReadyCliEngine(cliStatus);

  const toggleEngineCollapse = () => {
    setEngineCollapsed((prev) => {
      const next = !prev;
      localStorage.setItem("fcos_sub_engine_collapsed_v2", next ? "1" : "0");
      return next;
    });
  };

  const CHANNELS: { id: ChatChannelId; label: string; badge?: string }[] = [
    {
      id: "orchestrator",
      label: `👑 主控协同 (${enabledEngines.length}模型)`,
    },
    { id: "agy", label: "💬 Antigravity" },
    { id: "claude", label: "💬 Claude" },
    { id: "codex", label: "💬 Codex" },
    { id: "api", label: "💬 API/Ollama" },
  ];

  return (
    <div className="flex gap-0.5 h-full overflow-hidden">
      {/* Left Column: Multi-Model Orchestrator & 1-on-1 Model Private Chat */}
      <div className="flex-1 min-w-0 nexus-panel p-3 flex flex-col overflow-hidden">
        {/* Top Bar: Header + Learning + Controls */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-300 dark:border-slate-800 pb-2 mb-1.5 shrink-0">
          <div className="flex items-center gap-2 flex-wrap">
            <Bot className="w-4 h-4 text-[#00D9FF]" />
            <span className="text-xs font-mono font-bold">
              {pickLang(
                language,
                "多订阅模型指挥终端 // 主导:",
                "Multi-Model AI Terminal // Lead:",
                "マルチモデルAI端末 // 主導:",
                "多訂閱模型指揮終端 // 主導:"
              )}{" "}
              {ENGINE_META[multiCfg.leadEngine].short}
            </span>
            <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[#00E5A8]/15 border border-[#00E5A8]/35 text-[#00E5A8]">
              在线池: {enabledEngines.map((e) => ENGINE_META[e].short).join(" + ")}
            </span>
            <button
              type="button"
              disabled={learningBusy}
              onClick={handleTriggerLearn}
              className="px-2 py-0.5 rounded bg-[#FFB547]/15 hover:bg-[#FFB547]/25 border border-[#FFB547]/40 text-[#FFB547] text-[10px] font-mono cursor-pointer disabled:opacity-50"
              title="让多模型协同学习每日行情分析与复盘经验集中库"
            >
              {learningBusy ? "蒸馏学习中..." : `记忆经验: ${playbookCount}条 · 立即学习`}
            </button>
          </div>

          <div className="flex items-center gap-1.5 text-xs font-mono">
            <button
              type="button"
              onClick={scrollToTop}
              className="px-2 py-1 rounded border border-slate-300 dark:border-slate-700 text-[10px] flex items-center gap-1 hover:bg-slate-200/15 cursor-pointer"
              title="回滚至顶部查看最早聊天记录"
            >
              <ArrowUpToLine className="w-3 h-3" /> 顶部
            </button>
            <button
              type="button"
              onClick={scrollToBottom}
              className="px-2 py-1 rounded border border-slate-300 dark:border-slate-700 text-[10px] flex items-center gap-1 hover:bg-slate-200/15 cursor-pointer"
              title="直达最新消息"
            >
              <ArrowDownToLine className="w-3 h-3" /> 底部
            </button>
            <button
              type="button"
              onClick={handleClearMessages}
              className="px-2 py-1 rounded border border-slate-300 dark:border-slate-700 text-[10px] flex items-center gap-1 hover:bg-slate-200/15 cursor-pointer"
              title="清空当前频道聊天记录"
            >
              <Trash2 className="w-3 h-3" /> 清空
            </button>
            <button
              type="button"
              onClick={toggleEngineCollapse}
              className={`px-2 py-1 rounded border text-[10px] flex items-center gap-1 cursor-pointer transition ${
                !engineCollapsed
                  ? "bg-[#00D9FF]/20 border-[#00D9FF]/50 text-[#00D9FF] font-bold"
                  : "border-slate-300 dark:border-slate-700 hover:bg-slate-200/15"
              }`}
              title="展开或收起右侧多模型引擎池与任务路由配置抽屉"
            >
              <Settings2 className="w-3 h-3" /> {engineCollapsed ? "引擎与路由" : "收起配置"}
            </button>

            <span className="ml-1 text-[11px] opacity-80">协同智能体:</span>
            <select
              value={selectedAgentId}
              onChange={(e) => setSelectedAgentId(e.target.value)}
              className="px-2 py-1 rounded bg-[#050B14] border border-slate-300 dark:border-slate-700 text-[11px] cursor-pointer"
            >
              {agents.map((a) => (
                <option key={a.id} value={a.id}>
                  {getAgentDisplayName(a, language)}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* Channel Switcher: Lead Orchestrator vs Individual Model 1-on-1 Private Chats */}
        <div className="flex items-center gap-1 pb-2 mb-1.5 border-b border-slate-300/60 dark:border-slate-800/80 overflow-x-auto shrink-0">
          {CHANNELS.map((ch) => {
            const isSel = activeChannel === ch.id;
            const isEnabledEng = ch.id === "orchestrator" || multiCfg.slots[ch.id].enabled;
            const msgCount = (channelMessages[ch.id] ?? []).length;
            return (
              <button
                key={ch.id}
                type="button"
                onClick={() => setActiveChannel(ch.id)}
                className={`px-2.5 py-1 rounded-lg border text-[11px] font-mono flex items-center gap-1.5 shrink-0 transition cursor-pointer ${
                  isSel
                    ? "bg-[#00D9FF]/20 border-[#00D9FF]/60 text-[#00D9FF] font-bold"
                    : "bg-[#050B14]/70 border-slate-300 dark:border-slate-700 opacity-80 hover:opacity-100"
                }`}
              >
                <span>{ch.label}</span>
                {ch.id !== "orchestrator" && multiCfg.leadEngine === ch.id && (
                  <span className="text-[9px] px-1 rounded bg-[#FFB547]/20 text-[#FFB547]">主</span>
                )}
                {ch.id !== "orchestrator" && !isEnabledEng && (
                  <span className="text-[9px] opacity-50">(未启用)</span>
                )}
                <span className="text-[9px] opacity-60">({msgCount})</span>
              </button>
            );
          })}
          <span className="ml-auto text-[10px] font-mono opacity-65 hidden xl:inline shrink-0">
            {activeChannel === "orchestrator"
              ? "提示：支持 @agy / @claude / @codex 点名，或 @all 并行对比"
              : `当前为 ${ENGINE_META[activeChannel].short} 独立私聊频道`}
          </span>
        </div>

        {/* Prominent Unauthenticated / Missing CLI Banner (Zero silent failure) */}
        {(inspectedReadiness.state === "not_logged_in" ||
          inspectedReadiness.state === "not_installed") && (
          <div className="mb-2 px-3 py-2 rounded-xl border border-amber-500/50 bg-amber-500/10 flex flex-wrap items-center justify-between gap-2 text-xs shrink-0">
            <div className="flex items-center gap-2 min-w-0">
              <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
              <div className="min-w-0">
                <span className="font-mono font-bold text-amber-300">
                  {ENGINE_META[inspectedEngine].name} · {inspectedReadiness.label}：
                </span>
                <span className="text-[11px] opacity-90">{inspectedReadiness.detail}</span>
              </div>
            </div>
            <div className="flex items-center gap-1.5 shrink-0 flex-wrap">
              {inspectedEngine !== "api" && inspectedReadiness.canInstall && (
                <button
                  type="button"
                  disabled={installingEngine === inspectedEngine}
                  onClick={() => void handleInstallCli(inspectedEngine)}
                  className="px-2.5 py-1 rounded-lg bg-sky-500/20 hover:bg-sky-500/30 border border-sky-400/55 text-sky-200 text-[11px] font-mono font-bold flex items-center gap-1 cursor-pointer disabled:opacity-50"
                >
                  <Download className="w-3 h-3" />
                  {installingEngine === inspectedEngine ? "后台安装中..." : "一键静默安装（免终端）"}
                </button>
              )}
              {inspectedEngine !== "api" && inspectedReadiness.canLogin && (
                <button
                  type="button"
                  disabled={activatingEngine === inspectedEngine}
                  onClick={() => void handleActivateCliInBackground(inspectedEngine)}
                  className="px-2.5 py-1 rounded-lg bg-amber-500/25 hover:bg-amber-500/35 border border-amber-400/65 text-amber-100 text-[11px] font-mono font-bold flex items-center gap-1 cursor-pointer disabled:opacity-50"
                >
                  <Globe className="w-3 h-3" />
                  {activatingEngine === inspectedEngine
                    ? "正在拉起..."
                    : inspectedReadiness.loginBtnLabel}
                </button>
              )}
              {firstReadyCli && firstReadyCli !== inspectedEngine && (
                <button
                  type="button"
                  onClick={() => {
                    updateMultiCfg((prev) => ({
                      ...prev,
                      leadEngine: firstReadyCli,
                      slots: {
                        ...prev.slots,
                        [firstReadyCli]: { ...prev.slots[firstReadyCli], enabled: true },
                      },
                    }));
                    if (activeChannel !== "orchestrator") setActiveChannel(firstReadyCli);
                    onToast(`已切换至已就绪的 ${ENGINE_META[firstReadyCli].short} 后台托管`);
                  }}
                  className="px-2.5 py-1 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/55 text-emerald-200 text-[11px] font-mono font-bold cursor-pointer"
                >
                  切至已就绪的 {ENGINE_META[firstReadyCli].short}
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setEngineCollapsed(false);
                  localStorage.setItem("fcos_sub_engine_collapsed_v2", "0");
                  setShowApiConfig(true);
                }}
                className="px-2 py-1 rounded-lg border border-slate-500/60 hover:bg-slate-500/15 text-[11px] font-mono flex items-center gap-1 cursor-pointer"
              >
                <KeyRound className="w-3 h-3" /> 改用 API Key 直配
              </button>
            </div>
          </div>
        )}

        {/* Chat Stream */}
        <div ref={chatListRef} className="flex-1 overflow-y-auto space-y-2.5 pr-1">
          {messages.map((m) => (
            <div
              key={m.id}
              className={`group rounded-xl border p-3 text-xs space-y-2 ${
                m.role === "user"
                  ? "bg-[#0A1625] border-slate-300 dark:border-slate-700 ml-12"
                  : "bg-[#050B14] border-slate-300 dark:border-slate-800 mr-6"
              }`}
            >
              <div className="flex items-center justify-between font-mono text-[10px] opacity-80">
                <span className="font-bold">
                  {m.role === "user"
                    ? "使用者指令"
                    : m.viaLabel ||
                      (m.engine === "orchestrator"
                        ? "👑 主控多模型协同引擎"
                        : ENGINE_META[m.engine].name)}
                </span>
                <div className="flex items-center gap-2">
                  <span>{m.time}</span>
                  <button
                    type="button"
                    onClick={() => handleDeleteMessage(m.id)}
                    className="opacity-0 group-hover:opacity-100 hover:underline flex items-center gap-0.5 cursor-pointer"
                    title="删除此条聊天记录"
                  >
                    <Trash2 className="w-3 h-3" /> 删除
                  </button>
                </div>
              </div>

              {/* Multi-Model Collaboration Trace Badges */}
              {m.role === "assistant" && m.traces && m.traces.length > 1 && (
                <div className="rounded-lg bg-[#0A1625]/70 border border-slate-700/60 p-2 space-y-1.5">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="flex items-center gap-1.5 flex-wrap text-[10px] font-mono">
                      <span className="opacity-70">多模型分工轨迹：</span>
                      {m.traces.map((t, i) => (
                        <span
                          key={`${t.engine}-${i}`}
                          className={`px-1.5 py-0.5 rounded border ${
                            t.ok
                              ? "bg-[#00E5A8]/15 border-[#00E5A8]/40 text-[#00E5A8]"
                              : "bg-slate-800/70 border-slate-700 opacity-70"
                          }`}
                          title={`分工：${t.specialty}`}
                        >
                          {t.role === "lead" ? "👑 " : "⚡ "}
                          {t.engineLabel} {t.ok ? "✓" : "离线/跳过"}
                        </span>
                      ))}
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        setExpandedTraceMsgId(expandedTraceMsgId === m.id ? null : m.id)
                      }
                      className="text-[10px] font-mono text-[#00D9FF] hover:underline cursor-pointer"
                    >
                      {expandedTraceMsgId === m.id ? "收起各模型子结论" : "展开各模型子结论"}
                    </button>
                  </div>

                  {expandedTraceMsgId === m.id && (
                    <div className="space-y-1.5 pt-1.5 border-t border-slate-700/50 text-[11px]">
                      {m.traces.map((t, i) => (
                        <div
                          key={`${t.engine}-detail-${i}`}
                          className="rounded bg-[#050B14] border border-slate-800 p-2 space-y-0.5"
                        >
                          <div className="font-mono text-[10px] text-[#00D9FF] flex justify-between">
                            <span>
                              {t.role === "lead" ? "👑 主导模型" : "⚡ 协作模型"} · {t.engineLabel} ({t.model})
                            </span>
                            <span className="opacity-75">分工：{t.specialty}</span>
                          </div>
                          <div className="whitespace-pre-wrap opacity-90">
                            {t.output || "（本机 CLI 未检测到登录态，已自动跳过/回退）"}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              <div className="whitespace-pre-wrap break-words leading-relaxed">{m.text}</div>

              {m.actions.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-slate-300/60 dark:border-slate-700/50">
                  <span className="text-[10px] font-mono flex items-center gap-1 font-bold">
                    <CheckCircle2 className="w-3 h-3" /> 已同步至模块:
                  </span>
                  {m.actions.map((act, idx) => (
                    <button
                      key={idx}
                      onClick={() => onNavigateTab(act.targetTab)}
                      className="px-2 py-0.5 rounded border border-slate-300 dark:border-slate-700 text-[10px] font-mono font-bold hover:underline flex items-center gap-0.5 cursor-pointer"
                    >
                      {act.label} <ArrowUpRight className="w-2.5 h-2.5" />
                    </button>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>

        {/* Top Resize Drag Handle */}
        <div
          onPointerDown={(e) => {
            e.preventDefault();
            resizeInputRef.current = { startY: e.clientY, startH: inputHeight };
          }}
          className="mt-2 h-3.5 rounded-t border-t border-slate-300 dark:border-slate-800 cursor-ns-resize flex items-center justify-center gap-1.5 select-none shrink-0 hover:bg-slate-200/15"
          title="按住上下拖拽调节聊天框高度（向上拉高 · 向下调低 · 自动记忆）"
        >
          <GripHorizontal className="w-4 h-4 opacity-55" />
          <span className="text-[9px] font-mono opacity-55">
            拖拽调节高度 ({inputHeight}px · 自动记忆)
          </span>
        </div>

        {/* Auto-Resizing Word-Wrapping Input Bar + Cascading Model & Thinking Effort Picker */}
        {(() => {
          const targetEng: SubscriptionEngineId =
            activeChannel === "orchestrator" ? multiCfg.leadEngine : activeChannel;
          const targetSlot = multiCfg.slots[targetEng];
          const targetOpts =
            liveCliModels[targetEng] ?? SUBSCRIPTION_MODEL_PRESETS[targetEng] ?? [];
          return targetEng !== "api" ? (
            <div className="pt-1 flex items-center justify-between gap-2 shrink-0">
              <div className="flex items-center gap-2 min-w-0">
                <ModelEffortPicker
                  engine={targetEng}
                  model={targetSlot?.model || "auto"}
                  effort={targetSlot?.effort || "medium"}
                  options={targetOpts}
                  dropUp
                  onSelect={(nextModel, nextEffort) => {
                    updateMultiCfg((prev) => ({
                      ...prev,
                      slots: {
                        ...prev.slots,
                        [targetEng]: {
                          ...prev.slots[targetEng],
                          model: nextModel,
                          effort: (nextEffort ?? prev.slots[targetEng]?.effort ?? "medium") as ThinkingEffort,
                        },
                      },
                    }));
                  }}
                  onRefreshModels={() => {
                    if (targetEng === "agy" || targetEng === "claude" || targetEng === "codex") {
                      void fetchCliModels(targetEng).then((list) => {
                        if (list && list.length > 0) {
                          setLiveCliModels((prev) => ({ ...prev, [targetEng]: list }));
                          onToast(`已刷新 ${ENGINE_META[targetEng].short} 可用模型列表`);
                        }
                      });
                    }
                  }}
                  onCustomModel={() => {
                    const custom = window.prompt(
                      `请输入 ${ENGINE_META[targetEng].short} 支持的精确模型编号：`,
                      targetSlot?.model === "auto" ? "" : targetSlot?.model || ""
                    );
                    if (!custom || !custom.trim()) return;
                    const clean = custom.trim();
                    updateMultiCfg((prev) => ({
                      ...prev,
                      slots: {
                        ...prev.slots,
                        [targetEng]: { ...prev.slots[targetEng], model: clean },
                      },
                    }));
                    onToast(`已将 ${ENGINE_META[targetEng].short} 模型切换为：${clean}`);
                  }}
                />
                <span className="text-[10px] font-mono opacity-60 hidden sm:inline truncate">
                  {activeChannel === "orchestrator"
                    ? `主控引擎：${ENGINE_META[targetEng].short}`
                    : `${ENGINE_META[targetEng].short} 独立频道`}
                </span>
              </div>
            </div>
          ) : null;
        })()}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            handleSendPrompt();
            if (textareaRef.current) {
              textareaRef.current.style.height = `${inputHeight}px`;
            }
          }}
          className="pt-1.5 flex items-end gap-2 shrink-0"
        >
          <textarea
            ref={textareaRef}
            value={input}
            style={{ height: `${inputHeight}px` }}
            onChange={(e) => {
              setInput(e.target.value);
              e.target.style.height = "auto";
              const nextH = Math.max(inputHeight, Math.min(300, e.target.scrollHeight));
              e.target.style.height = `${nextH}px`;
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                handleSendPrompt();
                if (textareaRef.current) {
                  textareaRef.current.style.height = `${inputHeight}px`;
                }
              }
            }}
            placeholder={
              activeChannel === "orchestrator"
                ? `向「👑 主控协同 (${ENGINE_META[multiCfg.leadEngine].short} 统筹)」下达任务（支持 @agy / @claude / @codex / @all；Enter 发送，Shift+Enter 换行）...`
                : `与「${ENGINE_META[activeChannel].name}」一对一私聊（Enter 发送，Shift+Enter 换行）...`
            }
            className="flex-1 px-3 py-2 rounded-lg bg-[#050B14] border border-slate-300 dark:border-slate-700 text-xs focus:outline-none resize-none overflow-y-auto whitespace-pre-wrap break-words leading-relaxed"
          />
          <button
            type="submit"
            disabled={running}
            className="px-4 py-2 rounded-lg bg-slate-900 text-white dark:bg-slate-200 dark:text-slate-900 text-xs font-mono font-bold flex items-center gap-1.5 disabled:opacity-50 shrink-0 cursor-pointer"
          >
            <Send className="w-3.5 h-3.5" /> {running ? "协同中..." : "发送"}
          </button>
        </form>
      </div>

      {/* Right Column: On-Demand Multi-Model Subscription Pool + Task Routing Drawer */}
      {!engineCollapsed && (
      <aside className="nexus-panel flex flex-col gap-2 overflow-y-auto shrink-0 w-80 xl:w-96 p-3">
        <div className="flex items-center justify-between gap-2 border-b border-slate-300 dark:border-slate-800 pb-2 shrink-0">
          <button
            type="button"
            onClick={toggleEngineCollapse}
            className="p-1 rounded hover:bg-slate-200/20 flex items-center justify-center cursor-pointer"
            title="收缩隐藏多模型订阅池面板"
          >
            <PanelRightClose className="w-4 h-4" />
          </button>

          <div className="flex items-center gap-1.5 font-mono text-xs font-bold truncate">
            <Terminal className="w-3.5 h-3.5 shrink-0 text-[#00D9FF]" />
            <span className="truncate">多订阅模型池 & 任务路由</span>
          </div>
          <button
            type="button"
            onClick={() => void probeAllCli(true)}
            className="px-2 py-0.5 rounded border border-slate-300 dark:border-slate-700 text-[10px] font-mono flex items-center gap-1 shrink-0 cursor-pointer"
            title="重新检测本机 CLI 安装与登录状态"
          >
            <RefreshCw className={`w-3 h-3 ${detecting ? "animate-spin" : ""}`} /> 刷新状态
          </button>
        </div>

            {/* Multi-Engine Simultaneous Activation Pool */}
            <div className="space-y-1.5">
              <div className="text-[10px] font-mono opacity-75">
                勾选可同时启用多个订阅模型，并指定 1 个 👑 主导模型：
              </div>
              {ENGINE_LIST.map((eng) => {
                const slot = multiCfg.slots[eng.id];
                const isLead = multiCfg.leadEngine === eng.id;
                return (
                  <div
                    key={eng.id}
                    className={`rounded-lg border p-2 space-y-1.5 transition ${
                      isLead
                        ? "bg-[#0A1625] border-[#FFB547]/65"
                        : slot.enabled
                        ? "bg-[#050B14] border-[#00D9FF]/35"
                        : "bg-[#050B14]/60 border-slate-300/60 dark:border-slate-800 opacity-70"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <label className="flex items-center gap-1.5 cursor-pointer min-w-0">
                        <input
                          type="checkbox"
                          checked={slot.enabled}
                          disabled={isLead}
                          onChange={(e) => {
                            const checked = e.target.checked;
                            updateMultiCfg((prev) => ({
                              ...prev,
                              slots: {
                                ...prev.slots,
                                [eng.id]: { ...prev.slots[eng.id], enabled: checked },
                              },
                            }));
                            onToast(
                              checked
                                ? `已加入在线协作池：${eng.title}`
                                : `已暂停协作池成员：${eng.title}`
                            );
                          }}
                          className="accent-[#00E5A8]"
                          title={isLead ? "主导模型必须保持启用" : "开启/停用该订阅模型"}
                        />
                        <span className="text-xs font-mono font-bold truncate">{eng.title}</span>
                      </label>

                      <div className="flex items-center gap-1 shrink-0">
                        {eng.id !== "api" && eng.canInstall && (
                          <button
                            type="button"
                            disabled={installingEngine === eng.id || Boolean(activatingEngine)}
                            onClick={() => void handleInstallCli(eng.id)}
                            className="px-1.5 py-0.5 rounded border text-[10px] font-mono flex items-center gap-0.5 cursor-pointer disabled:opacity-50 bg-sky-500/20 border-sky-400/55 text-sky-300 font-bold"
                            title="直接在 FCOS 后台静默安装官方 CLI（免打开终端）"
                          >
                            <Download className="w-2.5 h-2.5" />
                            {installingEngine === eng.id ? "安装中..." : "一键安装"}
                          </button>
                        )}
                        {eng.id !== "api" && eng.installed && (
                          <button
                            type="button"
                            disabled={activatingEngine === eng.id || Boolean(installingEngine)}
                            onClick={() => void handleActivateCliInBackground(eng.id)}
                            className={`px-1.5 py-0.5 rounded border text-[10px] font-mono flex items-center gap-0.5 cursor-pointer disabled:opacity-50 ${
                              eng.needsLogin
                                ? "bg-[#FFB547]/20 border-[#FFB547]/65 text-[#FFB547] font-bold"
                                : "bg-[#00E5A8]/15 border-[#00E5A8]/45 text-[#00E5A8]"
                            }`}
                            title={
                              eng.needsLogin
                                ? "在默认浏览器完成官方 OAuth 账号授权（全程零终端黑框）"
                                : "已登录并在后台静默托管（点击可复检状态）"
                            }
                          >
                            {activatingEngine === eng.id
                              ? "拉起中..."
                              : eng.needsLogin
                              ? eng.id === "agy"
                                ? "拉起授权"
                                : "浏览器登录"
                              : "✓ 后台托管"}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => setActiveChannel(eng.id)}
                          className="px-1.5 py-0.5 rounded bg-[#00D9FF]/15 hover:bg-[#00D9FF]/25 border border-[#00D9FF]/40 text-[#00D9FF] text-[10px] font-mono flex items-center gap-0.5 cursor-pointer"
                          title={`打开与 ${eng.short} 的一对一私聊`}
                        >
                          <MessageSquare className="w-2.5 h-2.5" /> 私聊
                        </button>
                        <button
                          type="button"
                          disabled={isLead}
                          onClick={() => {
                            updateMultiCfg((prev) => ({
                              ...prev,
                              leadEngine: eng.id,
                              slots: {
                                ...prev.slots,
                                [eng.id]: { ...prev.slots[eng.id], enabled: true },
                              },
                            }));
                            recordEditLog("多模型协同", `将主导调度模型切换为 ${eng.title}`);
                            onToast(`已将「${eng.short}」设为 👑 主导调度模型`);
                          }}
                          className={`px-1.5 py-0.5 rounded border text-[10px] font-mono flex items-center gap-0.5 cursor-pointer ${
                            isLead
                              ? "bg-[#FFB547]/20 border-[#FFB547]/55 text-[#FFB547] font-bold"
                              : "border-slate-600 opacity-80 hover:opacity-100"
                          }`}
                        >
                          <Crown className="w-2.5 h-2.5" /> {isLead ? "主导" : "设主导"}
                        </button>
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-2 text-[10px] font-mono">
                      <span className="opacity-75 truncate">{eng.sub}</span>
                      <span
                        className={`shrink-0 px-1.5 py-0.5 rounded border text-[9px] font-bold ${
                          eng.loggedIn
                            ? "bg-emerald-500/15 border-emerald-400/40 text-emerald-300"
                            : eng.needsLogin
                            ? "bg-amber-500/15 border-amber-400/50 text-amber-300"
                            : "bg-slate-700/40 border-slate-600/60 text-slate-300"
                        }`}
                      >
                        {eng.statusBadge}
                      </span>
                    </div>

                    {slot.enabled && eng.id !== "api" && (() => {
                      const baseModels = liveCliModels[eng.id] ?? SUBSCRIPTION_MODEL_PRESETS[eng.id] ?? [];
                      const hasCurrent = baseModels.some((m) => m.id === slot.model);
                      const options = hasCurrent || !slot.model || slot.model === "auto"
                        ? baseModels
                        : [...baseModels, { id: slot.model, label: `${slot.model}（自定义）` }];
                      return (
                      <div className="grid grid-cols-12 gap-1.5 pt-0.5 items-center">
                        <div className="col-span-6 min-w-0 overflow-hidden">
                          <ModelEffortPicker
                            engine={eng.id}
                            model={slot.model}
                            effort={slot.effort || "medium"}
                            options={options}
                            compact
                            onSelect={(nextModel, nextEffort) => {
                              updateMultiCfg((prev) => ({
                                ...prev,
                                slots: {
                                  ...prev.slots,
                                  [eng.id]: {
                                    ...prev.slots[eng.id],
                                    model: nextModel,
                                    effort: (nextEffort ?? prev.slots[eng.id]?.effort ?? "medium") as ThinkingEffort,
                                  },
                                },
                              }));
                            }}
                            onRefreshModels={() => {
                              if (eng.id === "agy" || eng.id === "claude" || eng.id === "codex") {
                                void fetchCliModels(eng.id).then((list) => {
                                  if (list && list.length > 0) {
                                    setLiveCliModels((prev) => ({ ...prev, [eng.id]: list }));
                                  }
                                });
                              }
                            }}
                            onCustomModel={() => {
                              const custom = window.prompt(
                                `请输入 ${eng.title} 支持的精确模型编号（与 CLI 命令行一致）：`,
                                slot.model === "auto" ? "" : slot.model
                              );
                              if (!custom || !custom.trim()) return;
                              const clean = custom.trim();
                              updateMultiCfg((prev) => ({
                                ...prev,
                                slots: {
                                  ...prev.slots,
                                  [eng.id]: { ...prev.slots[eng.id], model: clean },
                                },
                              }));
                              onToast(`已将 ${eng.title} 模型切换为：${clean}`);
                            }}
                          />
                        </div>
                        <input
                          value={slot.specialty}
                          onChange={(e) => {
                            const val = e.target.value;
                            updateMultiCfg((prev) => ({
                              ...prev,
                              slots: {
                                ...prev.slots,
                                [eng.id]: { ...prev.slots[eng.id], specialty: val },
                              },
                            }));
                          }}
                          placeholder="分工专长..."
                          className="col-span-6 min-w-0 px-1.5 py-0.5 rounded bg-[#0A1625] border border-slate-700 text-[10px]"
                          title="在主导协同模式下分配给该模型的专长职责"
                        />
                      </div>
                      );
                    })()}
                  </div>
                );
              })}
            </div>

            {/* Utility Toggles: Task Routing / Setup Guide / API Config */}
            <div className="grid grid-cols-3 gap-1 text-[10px] font-mono">
              <button
                type="button"
                onClick={() => setShowTaskRouting((v) => !v)}
                className={`py-1 px-1.5 rounded border flex items-center justify-center gap-1 cursor-pointer ${
                  showTaskRouting
                    ? "bg-[#9575FF]/20 border-[#9575FF]/50 text-[#9575FF] font-bold"
                    : "border-slate-300 dark:border-slate-700"
                }`}
              >
                <SlidersHorizontal className="w-3 h-3" /> 任务分配
              </button>
              <button
                type="button"
                onClick={() => setShowSetupGuide((v) => !v)}
                className="py-1 px-1.5 rounded border border-slate-300 dark:border-slate-700 flex items-center justify-center gap-1 cursor-pointer"
              >
                <HelpCircle className="w-3 h-3" /> 订阅指引
              </button>
              <button
                type="button"
                onClick={() => setShowApiConfig((v) => !v)}
                className="py-1 px-1.5 rounded border border-slate-300 dark:border-slate-700 flex items-center justify-center gap-1 cursor-pointer"
              >
                <Settings2 className="w-3 h-3" /> API配置
              </button>
            </div>

            {/* Task -> Model Routing Matrix */}
            {showTaskRouting && (
              <div className="rounded-lg bg-[#050B14] border border-[#9575FF]/35 p-2 space-y-1.5 text-[10px] font-mono">
                <div className="font-bold text-[#9575FF] flex items-center justify-between">
                  <span>任务 → 订阅模型路由分配（全局生效）</span>
                </div>
                {(Object.keys(TASK_TYPE_LABELS) as ModelTaskType[]).map((taskKey) => (
                  <div key={taskKey} className="flex items-center justify-between gap-1.5">
                    <span className="truncate opacity-90" title={TASK_TYPE_LABELS[taskKey].desc}>
                      {TASK_TYPE_LABELS[taskKey].label}
                    </span>
                    <select
                      value={multiCfg.taskRoutes[taskKey]}
                      onChange={(e) => {
                        const target = e.target.value as TaskRouteTarget;
                        updateMultiCfg((prev) => ({
                          ...prev,
                          taskRoutes: { ...prev.taskRoutes, [taskKey]: target },
                        }));
                        recordEditLog(
                          "任务模型路由",
                          `将「${TASK_TYPE_LABELS[taskKey].label}」路由设为 ${target}`
                        );
                      }}
                      className="w-36 px-1.5 py-0.5 rounded bg-[#0A1625] border border-slate-700 text-[#00D9FF] text-[10px]"
                    >
                      <option value="lead_orchestrate">👑 主导多模型协同</option>
                      <option value="agy">Antigravity CLI (agy) 订阅</option>
                      <option value="claude">Claude 订阅</option>
                      <option value="codex">OpenAI Codex 订阅</option>
                      <option value="api">API / 本地 Ollama</option>
                    </select>
                  </div>
                ))}
              </div>
            )}

            {showSetupGuide && (
              <div className="rounded-lg bg-[#050B14] border border-slate-300 dark:border-slate-700 p-2.5 text-[11px] font-mono space-y-1.5">
                <div className="font-bold">零终端一键接入说明（无需打开命令行黑框）：</div>
                <div>
                  1. <strong>订阅制包月套餐（免 API 费）</strong>：直接点击上方卡片中的「<strong>一键安装</strong>」→「<strong>浏览器登录</strong>」，FCOS 会自动拉起系统默认浏览器完成官方 OAuth 授权，授权后永久后台无窗口运行。
                </div>
                <div>
                  2. <strong>Antigravity CLI (agy · 推荐)</strong>：自动复用你本机 Antigravity 订阅授权，装完即用、免二次登录。
                </div>
                <div>
                  3. <strong>API Key 直配</strong>：若不想装任何 CLI，点击下方「<strong>API 配置</strong>」选择模型厂商并填入 API Key（Windows DPAPI 硬件加密），立即生效。
                </div>
              </div>
            )}

            {showApiConfig && (
              <div className="rounded-lg bg-[#050B14] border border-sky-500/40 p-2.5 text-[11px] font-mono space-y-2">
                <div className="flex items-center justify-between gap-1">
                  <span className="font-bold text-sky-300">API Key / 本地模型直配（免 CLI）</span>
                  {apiKeySavedHint && (
                    <span className="text-[10px] text-emerald-400">✓ 已加密入库</span>
                  )}
                </div>
                <div className="flex flex-wrap gap-1">
                  {API_PROVIDER_PRESETS.map((p) => (
                    <button
                      key={p.label}
                      type="button"
                      onClick={() => {
                        setApiBaseUrl(p.url);
                        setApiModel(p.model);
                        localStorage.setItem("fcos_sub_api_url", p.url);
                        localStorage.setItem("fcos_sub_api_model", p.model);
                        onToast(`已套用 ${p.label} 预设端点与模型`);
                      }}
                      className="px-1.5 py-0.5 rounded border border-slate-600/80 hover:border-sky-400 text-[10px] cursor-pointer"
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
                <div>
                  <label className="block mb-0.5">接口地址 (OpenAI 兼容 / Anthropic / Gemini / Ollama)</label>
                  <input
                    value={apiBaseUrl}
                    onChange={(e) => {
                      setApiBaseUrl(e.target.value);
                      localStorage.setItem("fcos_sub_api_url", e.target.value);
                    }}
                    className="w-full px-2 py-1 rounded bg-[#0A1625] border border-slate-300 dark:border-slate-700"
                  />
                </div>
                <div>
                  <label className="block mb-0.5">模型名称</label>
                  <input
                    value={apiModel}
                    onChange={(e) => {
                      setApiModel(e.target.value);
                      localStorage.setItem("fcos_sub_api_model", e.target.value);
                    }}
                    className="w-full px-2 py-1 rounded bg-[#0A1625] border border-slate-300 dark:border-slate-700"
                  />
                </div>
                <div>
                  <label className="block mb-0.5">API Key (Windows DPAPI 硬件加密 · Ollama 可留空)</label>
                  <div className="flex gap-1.5">
                    <input
                      type="password"
                      value={apiKey}
                      onChange={(e) => {
                        setApiKey(e.target.value);
                        setApiKeySavedHint(false);
                      }}
                      onBlur={(e) => {
                        const v = e.target.value.trim();
                        if (v) {
                          void vaultSetSecret("sub_custom_api_key", v).then((info) => {
                            if (info.ok !== false) {
                              try {
                                localStorage.setItem(SUB_CUSTOM_API_KEY_MARKER, "1");
                              } catch {
                                // ignore
                              }
                              setApiKeySavedHint(true);
                              window.dispatchEvent(new Event("fcos-module-sync"));
                            } else {
                              onToast(`⚠️ API Key 加密封存失败：${info.backend}`);
                            }
                          });
                        }
                      }}
                      placeholder={apiKeySavedHint ? "已加密封存（输入新 Key 可覆盖）" : "sk-..."}
                      className="flex-1 px-2 py-1 rounded bg-[#0A1625] border border-slate-300 dark:border-slate-700"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        const v = apiKey.trim();
                        const urlClean = apiBaseUrl.trim();
                        const isLocalUrl =
                          urlClean.startsWith("http://127.0.0.1:") ||
                          urlClean.startsWith("http://localhost:");
                        void (async () => {
                          try {
                            localStorage.setItem("fcos_sub_api_url", urlClean);
                            localStorage.setItem("fcos_sub_api_model", apiModel.trim());
                          } catch {
                            // ignore
                          }
                          if (v) {
                            const res = await vaultSetSecret("sub_custom_api_key", v);
                            if (res.ok === false) {
                              onToast(`⚠️ API Key 加密保存失败：${res.backend}`);
                              return;
                            }
                            try {
                              localStorage.setItem(SUB_CUSTOM_API_KEY_MARKER, "1");
                            } catch {
                              // ignore
                            }
                            setApiKey("");
                            setApiKeySavedHint(true);
                          } else if (!apiKeySavedHint && !isLocalUrl) {
                            onToast("请先输入 API Key（或选择本地 Ollama 端点）");
                            return;
                          }
                          updateMultiCfg((prev) => ({
                            ...prev,
                            leadEngine: "api",
                            slots: {
                              ...prev.slots,
                              api: { ...prev.slots.api, enabled: true, model: apiModel },
                            },
                          }));
                          window.dispatchEvent(new Event("fcos-module-sync"));
                          onToast("✓ API 凭据已加密保存并启用为当前主导模型");
                        })();
                      }}
                      className="px-2 py-1 rounded bg-sky-600 hover:bg-sky-500 text-white text-[10px] font-bold shrink-0 cursor-pointer"
                    >
                      保存并启用
                    </button>
                    {apiKeySavedHint && (
                      <button
                        type="button"
                        onClick={() => {
                          void vaultDeleteSecret("sub_custom_api_key").then(() => {
                            try {
                              localStorage.removeItem(SUB_CUSTOM_API_KEY_MARKER);
                            } catch {
                              // ignore
                            }
                            setApiKey("");
                            setApiKeySavedHint(false);
                            window.dispatchEvent(new Event("fcos-module-sync"));
                            onToast("已清除自定义 API Key");
                          });
                        }}
                        className="px-2 py-1 rounded border border-rose-500/50 text-rose-300 hover:bg-rose-500/15 text-[10px] shrink-0 cursor-pointer"
                        title="清除已保存的自定义 API Key"
                      >
                        清除
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* Quick Command Macros */}
            <div className="border-t border-slate-300 dark:border-slate-800 pt-2 space-y-1">
              <div className="text-[11px] font-mono font-bold flex items-center gap-1">
                <Sparkles className="w-3.5 h-3.5 text-[#00D9FF]" /> 一键指挥多模型协同操作 FCOS
              </div>
              {QUICK_MACROS.map((m, i) => {
                const Icon = m.icon;
                return (
                  <button
                    key={i}
                    type="button"
                    onClick={() => handleSendPrompt(m.prompt)}
                    className="w-full text-left px-2.5 py-1.5 rounded-lg bg-[#050B14] hover:bg-slate-200/10 border border-slate-300 dark:border-slate-700 text-[11px] flex items-center gap-2 transition cursor-pointer"
                  >
                    <Icon className="w-3.5 h-3.5 shrink-0" />
                    <span className="truncate">{m.label}</span>
                  </button>
                );
              })}
            </div>
      </aside>
      )}
    </div>
  );
}
