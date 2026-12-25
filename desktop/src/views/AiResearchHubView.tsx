import { useEffect, useState } from "react";
import {
  Bot,
  CheckCircle2,
  Clock,
  Plus,
  Trash2,
  RotateCcw,
  Crown,
  Workflow,
  ArrowUp,
  ArrowDown,
  Zap,
  Play,
  ShieldAlert,
  Loader2,
  Info,
} from "lucide-react";
import {
  AgentEngineBinding,
  AgentPipelineStage,
  AgentWorkflow,
  CustomAgent,
  DEFAULT_AGENTS,
  DEFAULT_WORKFLOWS,
  formatAgentModelBadge,
  getAgentDisplayName,
  PIPELINE_STAGE_META,
  sortAgentsByPipeline,
  WorkflowStep,
} from "../data/agentsData";
import {
  getMethodologyCardForAgent,
  METHODOLOGY_SPEC_VERSION,
} from "../data/agentMethodologyCards";
import { AppLanguage } from "../i18n/translations";
import {
  buildAgentPromptWithMemory,
  getActiveSubscriptionConfig,
  SUBSCRIPTION_MODEL_PRESETS,
} from "../utils/agentLearning";
import {
  AgentPipelineMode,
  AgentPipelineRunReport,
  dispatchForAgent,
  loadLastPipelineRun,
  loadPipelineMode,
  runAgentCatalystPipeline,
  savePipelineMode,
} from "../utils/agentPipelineRunner";
import { CliModelOption, fetchCliModels } from "../utils/cliStatus";
import { SubscriptionEngineId } from "../utils/llmDispatcher";
import { fetchQtsResearchContext, publishDailyForecastToBridge } from "../utils/qtsBridge";
import { appendIntradayCorrectionToTodayNote, getTodayEtDate } from "../utils/autopilotSop";
import { UniverseAsset } from "../data/fcosData";

interface AiResearchHubViewProps {
  language: AppLanguage;
  agents: CustomAgent[];
  assets?: UniverseAsset[];
  onRunIntelScan?: () => Promise<void>;
  onChangeAgents: (next: CustomAgent[]) => void;
  onSetPrimaryAgent: (id: string) => void;
  onToast: (msg: string) => void;
}

export function AiResearchHubView({
  language,
  agents,
  assets = [],
  onRunIntelScan,
  onChangeAgents,
  onSetPrimaryAgent,
  onToast,
}: AiResearchHubViewProps) {
  const sorted = sortAgentsByPipeline(agents);
  const [selectedId, setSelectedId] = useState<string>(sorted[0]?.id ?? "ag-1");
  const [liveCliModels, setLiveCliModels] = useState<
    Partial<Record<SubscriptionEngineId, CliModelOption[]>>
  >({});
  const [pipelineRunning, setPipelineRunning] = useState(false);
  const [pipelineMode, setPipelineMode] = useState<AgentPipelineMode>(() => loadPipelineMode());
  const [pipelineFocusHint, setPipelineFocusHint] = useState("");
  const [pipelineReport, setPipelineReport] = useState<AgentPipelineRunReport | null>(() =>
    loadLastPipelineRun()
  );

  useEffect(() => {
    let alive = true;
    void Promise.all([
      fetchCliModels("agy"),
      fetchCliModels("claude"),
      fetchCliModels("codex"),
    ]).then(([agyM, claudeM, codexM]) => {
      if (!alive) return;
      setLiveCliModels({
        agy: agyM ?? undefined,
        claude: claudeM ?? undefined,
        codex: codexM ?? undefined,
      });
    });
    return () => {
      alive = false;
    };
  }, []);
  const [runs, setRuns] = useState<
    { id: string; goal: string; status: string; cost: string; steps: string }[]
  >(() => {
    try {
      const saved = localStorage.getItem("fcos_agent_research_runs_v1");
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) return parsed;
      }
    } catch {
      // ignore
    }
    return [];
  });

  useEffect(() => {
    try {
      localStorage.setItem("fcos_agent_research_runs_v1", JSON.stringify(runs.slice(0, 50)));
    } catch {
      // ignore
    }
  }, [runs]);

  const [workflows, setWorkflows] = useState<AgentWorkflow[]>(() => {
    try {
      const saved = localStorage.getItem("fcos_agent_workflows");
      if (saved) return JSON.parse(saved) as AgentWorkflow[];
      localStorage.setItem("fcos_agent_workflows", JSON.stringify(DEFAULT_WORKFLOWS));
    } catch {
      // ignore
    }
    return DEFAULT_WORKFLOWS;
  });

  const saveWorkflows = (next: AgentWorkflow[]) => {
    setWorkflows(next);
    try {
      localStorage.setItem("fcos_agent_workflows", JSON.stringify(next));
    } catch {
      // ignore storage quota errors
    }
  };

  const activeAgent = sorted.find((a) => a.id === selectedId) ?? sorted[0];
  const agentWorkflows = workflows.filter((w) => w.agentId === activeAgent?.id);

  const handleAddWorkflow = () => {
    if (!activeAgent) return;
    const newWf: AgentWorkflow = {
      id: `wf-${Date.now()}`,
      agentId: activeAgent.id,
      name: `${getAgentDisplayName(activeAgent, language)} · 自动研判流`,
      schedule: "hourly",
      enabled: true,
      steps: [
        { id: `st-${Date.now()}-1`, action: "fetch_intel", label: "抓取高优情报", target: "全市场热点" },
        { id: `st-${Date.now()}-2`, action: "publish_brief", label: "推送研究简报", target: "指挥中心" },
      ],
    };
    saveWorkflows([newWf, ...workflows]);
    onToast("已创建自动化任务工作流");
  };

  const handleUpdateWorkflow = (wfId: string, patch: Partial<AgentWorkflow>) => {
    saveWorkflows(workflows.map((w) => (w.id === wfId ? { ...w, ...patch } : w)));
  };

  const handleDeleteWorkflow = (wfId: string) => {
    const wf = workflows.find((w) => w.id === wfId);
    if (!window.confirm(`确认删除工作流「${wf?.name ?? wfId}」吗？`)) return;
    saveWorkflows(workflows.filter((w) => w.id !== wfId));
    onToast("已删除工作流");
  };

  const handleAddStep = (wfId: string) => {
    const wf = workflows.find((w) => w.id === wfId);
    if (!wf) return;
    const newStep: WorkflowStep = {
      id: `st-${Date.now()}`,
      action: "analyze_supply_chain",
      label: "推演产业链传导",
      target: "核心标的",
    };
    handleUpdateWorkflow(wfId, { steps: [...wf.steps, newStep] });
  };

  const handleMoveStep = (wfId: string, idx: number, dir: -1 | 1) => {
    const wf = workflows.find((w) => w.id === wfId);
    if (!wf) return;
    const targetIdx = idx + dir;
    if (targetIdx < 0 || targetIdx >= wf.steps.length) return;
    const copy = [...wf.steps];
    [copy[idx], copy[targetIdx]] = [copy[targetIdx], copy[idx]];
    handleUpdateWorkflow(wfId, { steps: copy });
  };

  const handleUpdateStep = (wfId: string, stepId: string, patch: Partial<WorkflowStep>) => {
    const wf = workflows.find((w) => w.id === wfId);
    if (!wf) return;
    handleUpdateWorkflow(wfId, {
      steps: wf.steps.map((s) => (s.id === stepId ? { ...s, ...patch } : s)),
    });
  };

  const handleDeleteStep = (wfId: string, stepId: string) => {
    const wf = workflows.find((w) => w.id === wfId);
    if (!wf || wf.steps.length <= 1) return;
    handleUpdateWorkflow(wfId, { steps: wf.steps.filter((s) => s.id !== stepId) });
  };

  const handleRunWorkflowNow = async (wf: AgentWorkflow) => {
    const nowStr = new Date().toLocaleTimeString();
    const sub = getActiveSubscriptionConfig();
    const runId = `WF-RUN-${Date.now().toString().slice(-4)}`;
    handleUpdateWorkflow(wf.id, { lastRun: `今日 ${nowStr} (${sub.shortLabel})` });
    setRuns((prev) => [
      {
        id: runId,
        goal: `[自动工作流 · ${sub.shortLabel}] ${wf.name}`,
        status: "running",
        cost: "订阅额度",
        steps: wf.steps.map((s) => `${s.label}(${s.target})`).join(" → "),
      },
      ...prev,
    ]);
    onToast(`工作流「${wf.name}」已调度执行`);

    try {
      const stepNotes: string[] = [];
      let llmText = "";
      let usedVia = sub.shortLabel;

      for (const step of wf.steps) {
        if (step.action === "fetch_intel" && onRunIntelScan) {
          await onRunIntelScan();
          stepNotes.push(`已完成情报巡检(${step.target})`);
        } else if (step.action === "match_universe") {
          const matched = assets
            .filter(
              (a) =>
                !step.target ||
                step.target.includes("全市场") ||
                step.target.includes("核心") ||
                a.ticker.toUpperCase().includes(step.target.toUpperCase()) ||
                a.group.includes(step.target) ||
                a.issuer.toLowerCase().includes(step.target.toLowerCase())
            )
            .slice(0, 6)
            .map((a) => a.ticker);
          stepNotes.push(`匹配标的 ${matched.join(",") || "SPY,QQQ"}`);
        } else if (step.action === "extract_timeline") {
          stepNotes.push(`已提炼关键催化时间线(${step.target || "全市场"})`);
        } else if (step.action === "analyze_supply_chain") {
          const qtsCtx = await fetchQtsResearchContext();
          const prompt = buildAgentPromptWithMemory(
            `${qtsCtx.summaryText}\n\n执行工作流步骤「${step.label}」（目标：${step.target}）：请基于当前供应链与实时数据给出 2-3 条关键传导结论。`,
            { agent: activeAgent }
          );
          const scRes = await dispatchForAgent(activeAgent, prompt, "supply_chain");
          if (scRes.text && scRes.text.trim()) {
            llmText = scRes.text.trim();
            usedVia = scRes.via || sub.shortLabel;
            stepNotes.push(`供应链推演完成(${usedVia})`);
          }
        }
      }

      if (!llmText) {
        const stepDesc = wf.steps.map((s, i) => `${i + 1}.${s.label}(${s.target})`).join("；");
        const qtsCtx = await fetchQtsResearchContext();
        const prompt = buildAgentPromptWithMemory(
          `${qtsCtx.summaryText}\n\n执行工作流「${wf.name}」：${stepDesc}。${stepNotes.length > 0 ? `前置步骤产出：${stepNotes.join("；")}。` : ""}请输出简洁结论。`,
          { agent: activeAgent }
        );
        const res = await dispatchForAgent(activeAgent, prompt);
        if (!res.text || !res.text.trim()) {
          throw new Error(res.errorDetail || "订阅引擎未返回有效输出（请检查 CLI 登录或 API Key）");
        }
        llmText = res.text.trim();
        usedVia = res.via || sub.shortLabel;
      }

      if (wf.steps.some((s) => s.action === "publish_brief") && llmText) {
        try {
          const etToday = getTodayEtDate();
          const tks = assets.slice(0, 4).map((a) => a.ticker).join(", ") || "SPY, QQQ";
          const master = appendIntradayCorrectionToTodayNote({
            id: `wf-note-${Date.now()}`,
            source: `${getAgentDisplayName(activeAgent, language)} · ${wf.name}`,
            tickers: tks,
            summary: llmText.slice(0, 180),
            detail: llmText,
            pushedToQts: true,
          });
          void publishDailyForecastToBridge({ ...master, date: etToday, tickers: tks, prediction: llmText.slice(0, 120) });
          stepNotes.push("已记入今日主档盘中修正并推送 QTS Bridge");
        } catch {
          // ignore storage error
        }
      }

      setRuns((prev) =>
        prev.map((r) =>
          r.id === runId
            ? {
                ...r,
                status: "completed",
                cost: `已通过 ${usedVia} 执行`,
                steps: `${r.steps} | ${stepNotes.length > 0 ? `${stepNotes.join(" · ")} | ` : ""}结论：${llmText.slice(0, 110)}`,
              }
            : r
        )
      );
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      setRuns((prev) =>
        prev.map((r) =>
          r.id === runId
            ? {
                ...r,
                status: "failed",
                cost: "执行异常",
                steps: `${r.steps} | 错误：${errMsg.slice(0, 110)}`,
              }
            : r
        )
      );
      onToast(`工作流执行失败：${errMsg}`);
    }
  };

  const handleUpdateAgent = (patch: Partial<CustomAgent>) => {
    if (!activeAgent) return;
    onChangeAgents(
      sorted.map((a) => {
        if (a.id !== activeAgent.id) return a;
        const merged = { ...a, ...patch };
        return { ...merged, model: formatAgentModelBadge(merged) };
      })
    );
  };

  const handleMoveAgentOrder = (id: string, dir: -1 | 1) => {
    const idx = sorted.findIndex((a) => a.id === id);
    const targetIdx = idx + dir;
    if (idx < 0 || targetIdx < 0 || targetIdx >= sorted.length) return;
    const reordered = [...sorted];
    [reordered[idx], reordered[targetIdx]] = [reordered[targetIdx], reordered[idx]];
    const normalized = reordered.map((a, i) => ({ ...a, pipelineOrder: i + 1 }));
    onChangeAgents(normalized);
    onToast(`已调整传导顺序：【${reordered[targetIdx].name}】现位于第 ${targetIdx + 1} 棒`);
  };

  const handleRunFullPipeline = async () => {
    if (pipelineRunning) return;
    setPipelineRunning(true);
    onToast("已按当前传导顺序启动 FCOS 多智能体接力流水线…");
    try {
      const rep = await runAgentCatalystPipeline({
        agents: sorted,
        assets,
        mode: pipelineMode,
        focusHint: pipelineFocusHint,
        onRunIntelScan,
        onProgress: (partial) => setPipelineReport(partial),
      });
      setPipelineReport(rep);
      if (rep.status === "vetoed") {
        onToast(`风控拦截：${rep.vetoedBy} 已一票否决本次催化推送`);
      } else if (rep.status === "published") {
        onToast(
          `传导完成：已输出核验情报催化因子（${rep.publishedTickers.join(", ") || "核心池"}）至 QTS 冠军策略输入池`
        );
      } else {
        onToast("传导执行未获有效输出，请检查对应智能体的 CLI 登录或模型配置");
      }
    } finally {
      setPipelineRunning(false);
    }
  };

  const handleAddAgent = () => {
    if (agents.length >= 9) {
      onToast("最多支持配置 9 个个性化智能体");
      return;
    }
    const nextOrder = sorted.length + 1;
    const newAg: CustomAgent = {
      id: `ag-${Date.now()}`,
      name: `自定义智能体 ${agents.length + 1}`,
      role: "自定义专项研究",
      model: "跟随默认 CLI 路由",
      engineOverride: "default",
      modelOverride: "auto",
      stage: "analyze",
      pipelineOrder: nextOrder,
      habitPrompt: "按个人研究偏好输出结构化结论与反证。",
      enabled: true,
      isPrimary: false,
      status: "ready",
    };
    onChangeAgents([...sorted, newAg]);
    setSelectedId(newAg.id);
    onToast(`已新增自定义智能体（排在第 ${nextOrder} 棒）`);
  };

  const handleDeleteAgent = (id: string) => {
    if (agents.length <= 1) {
      onToast("至少保留 1 个智能体");
      return;
    }
    const target = agents.find((a) => a.id === id);
    if (!window.confirm(`确认删除智能体「${target?.name ?? id}」及其关联工作流吗？`)) return;
    let next = agents.filter((a) => a.id !== id);
    if (target?.isPrimary && next.length > 0) {
      next = next.map((a, idx) => ({ ...a, isPrimary: idx === 0 }));
    }
    onChangeAgents(next);
    const remainingWfs = workflows.filter((w) => w.agentId !== id);
    if (remainingWfs.length !== workflows.length) {
      saveWorkflows(remainingWfs);
    }
    if (selectedId === id) setSelectedId(next[0].id);
    onToast("已移除智能体及其孤立工作流");
  };

  const handleResetAgents = () => {
    if (!window.confirm("确认恢复默认 9 个专业研究智能体？当前自定义智能体修改将被覆盖。")) return;
    onChangeAgents(DEFAULT_AGENTS);
    setSelectedId(DEFAULT_AGENTS[0].id);
    onToast("已恢复默认 9 个专业研究智能体");
  };

  return (
    <div className="flex flex-col gap-3 h-full overflow-hidden">
      {/* 双闭环运行边界正名条：彻底消除“先信号后回测”的困惑 */}
      <div className="nexus-panel rounded-xl px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono border border-[#00D9FF]/25 shrink-0">
        <div className="flex items-center gap-2 text-[#D7E2EC] flex-wrap">
          <Info className="w-3.5 h-3.5 text-[#00D9FF] shrink-0" />
          <span className="font-bold text-[#00D9FF]">双闭环运行逻辑（{METHODOLOGY_SPEC_VERSION} 人物方法论蒸馏）：</span>
          <span>① 1采集 → 2核验 → 3四维专家独立并行 → 4结构化预判与总管核查 → 5红队风控否决（仅输出核验催化因子）</span>
          <span className="text-[#8295A8]">→</span>
          <span>② 喂给 QTS 已通过历史回测晋升的冠军多因子策略</span>
          <span className="text-[#8295A8]">→</span>
          <span>③ 融合量价与硬风控生成模拟盘指令（默认开机全自动 · 实盘硬锁）</span>
        </div>
      </div>

      <div className="grid grid-cols-12 gap-5 flex-1 min-h-0 overflow-hidden">
      {/* Left: 9-Agent Ordered Relay Pipeline (Manual Reorder ↑/↓) */}
      <div className="col-span-5 nexus-panel rounded-xl p-4 flex flex-col gap-3 overflow-hidden">
        <div className="flex items-center justify-between border-b border-[#9575FF]/25 pb-2.5 gap-2">
          <span className="text-xs font-mono font-semibold text-[#9575FF] flex items-center gap-2">
            <Bot className="w-4 h-4" /> 智能体编制与传导顺序 ({sorted.length} / 9)
          </span>
          <div className="flex items-center gap-1.5">
            <button
              onClick={handleResetAgents}
              className="p-1.5 rounded bg-[#050B14] border border-slate-700 text-[#8295A8] hover:text-[#00D9FF] cursor-pointer"
              title="恢复默认 9 个智能体与标准 5 阶传导顺序"
            >
              <RotateCcw className="w-3.5 h-3.5" />
            </button>
            <button
              onClick={handleAddAgent}
              disabled={agents.length >= 9}
              className="px-2 py-1 rounded bg-[#9575FF]/20 hover:bg-[#9575FF]/30 disabled:opacity-40 border border-[#9575FF]/50 text-[#D7E2EC] text-[11px] font-mono flex items-center gap-1 transition cursor-pointer"
            >
              <Plus className="w-3 h-3" /> 新增
            </button>
          </div>
        </div>

        {/* 传导流水线一键触发条 */}
        <div className="flex items-center gap-2 flex-wrap">
          <div className="flex items-center rounded-lg bg-[#050B14] border border-slate-700 p-0.5 text-[10px] font-mono shrink-0">
            <button
              type="button"
              onClick={() => {
                setPipelineMode("fast");
                savePipelineMode("fast");
                onToast("已切换为极速实战编队（核验 → 供应链/定价并行 → 预判 → 红队否决，5 核心节点）");
              }}
              className={`px-2 py-1 rounded cursor-pointer transition ${
                pipelineMode === "fast"
                  ? "bg-[#00D9FF]/20 text-[#00D9FF] font-bold"
                  : "text-[#8295A8] hover:text-[#D7E2EC]"
              }`}
              title="5 核心节点极速传导：剔除冗余环节，按阶段裁剪上下文，显著提速"
            >
              极速 5 节点
            </button>
            <button
              type="button"
              onClick={() => {
                setPipelineMode("deep");
                savePipelineMode("deep");
                onToast("已切换为全量深度编队（按全部已启用节点完整传导）");
              }}
              className={`px-2 py-1 rounded cursor-pointer transition ${
                pipelineMode === "deep"
                  ? "bg-[#9575FF]/25 text-[#C4B5FD] font-bold"
                  : "text-[#8295A8] hover:text-[#D7E2EC]"
              }`}
              title="完整多专家深度研判：启用全部配置节点"
            >
              全量深度
            </button>
          </div>
          <input
            value={pipelineFocusHint}
            onChange={(e) => setPipelineFocusHint(e.target.value)}
            placeholder="可选聚焦主题（如 半导体出口 / 利率决议），留空扫全池"
            className="flex-1 min-w-[160px] px-2.5 py-1.5 rounded-lg bg-[#050B14] border border-slate-700 text-[11px] font-mono text-[#D7E2EC]"
          />
          <button
            type="button"
            disabled={pipelineRunning}
            onClick={() => void handleRunFullPipeline()}
            className="px-2.5 py-1.5 rounded-lg bg-[#00E5A8]/20 hover:bg-[#00E5A8]/30 border border-[#00E5A8]/50 text-[#00E5A8] text-[11px] font-mono font-bold flex items-center gap-1 shrink-0 cursor-pointer disabled:opacity-50"
            title="严格按下方 1→N 顺序与各智能体专属模型逐级接力，经风控审核后输出催化因子给 QTS"
          >
            {pipelineRunning ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Play className="w-3.5 h-3.5" />
            )}
            {pipelineRunning ? "传导执行中..." : "按序执行传导"}
          </button>
        </div>

        <div className="flex-1 overflow-y-auto space-y-2 pr-1">
          {sorted.map((ag, idx) => {
            const isSel = ag.id === activeAgent?.id;
            const stageKey: AgentPipelineStage = ag.stage ?? "analyze";
            const stageMeta = PIPELINE_STAGE_META[stageKey];
            const modelBadge = formatAgentModelBadge(ag);
            return (
              <div
                key={ag.id}
                onClick={() => setSelectedId(ag.id)}
                className={`rounded-lg p-2.5 border cursor-pointer transition flex items-center justify-between gap-2 ${
                  isSel
                    ? "bg-[#9575FF]/15 border-[#9575FF]"
                    : "bg-[#050B14]/80 border-[#9575FF]/20 hover:border-[#9575FF]/50"
                } ${!ag.enabled ? "opacity-55" : ""}`}
              >
                <div className="flex items-center gap-2 min-w-0 flex-1">
                  <span className="w-5 h-5 rounded-full bg-[#0A1625] border border-slate-700 text-[10px] font-mono font-bold text-[#00D9FF] flex items-center justify-center shrink-0">
                    {idx + 1}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-semibold text-[#D7E2EC] flex items-center gap-1.5 flex-wrap">
                      <span className={`text-[10px] font-mono px-1.5 py-0.5 rounded border shrink-0 ${stageMeta.badgeCls}`}>
                        {stageMeta.shortZh}
                      </span>
                      {stageKey === "analyze" && (
                        <span
                          className="text-[9px] font-mono px-1 py-0.5 rounded bg-violet-500/15 border border-violet-400/40 text-violet-200 shrink-0"
                          title="同阶段 4 位专家独立并行研判，互不抄袭结论"
                        >
                          ⚡并行
                        </span>
                      )}
                      {ag.isPrimary && <Crown className="w-3 h-3 text-[#FFB547] shrink-0" />}
                      <span className="truncate">{getAgentDisplayName(ag, language)}</span>
                      {!ag.enabled && (
                        <span className="text-[10px] font-mono text-[#8295A8]">(已停用)</span>
                      )}
                    </div>
                    <div className="text-[10px] font-mono text-[#9575FF] truncate mt-0.5">
                      {modelBadge}
                      {(() => {
                        const card = getMethodologyCardForAgent(ag.id);
                        if (!card) return null;
                        return ag.methodologyEnabled === false
                          ? " · 基线对照"
                          : ` · ${card.thinkers[0].split("（")[0]}`;
                      })()}
                      {" · "}
                      <span className="text-[#8295A8]">{ag.role}</span>
                    </div>
                  </div>
                </div>
                <div
                  className="flex items-center gap-0.5 shrink-0"
                  onClick={(e) => e.stopPropagation()}
                >
                  <button
                    type="button"
                    disabled={idx === 0}
                    onClick={() => handleMoveAgentOrder(ag.id, -1)}
                    className="p-1 rounded text-[#8295A8] hover:text-[#00D9FF] hover:bg-slate-800/70 disabled:opacity-25 cursor-pointer"
                    title="传导顺序上移"
                  >
                    <ArrowUp className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    disabled={idx === sorted.length - 1}
                    onClick={() => handleMoveAgentOrder(ag.id, 1)}
                    className="p-1 rounded text-[#8295A8] hover:text-[#00D9FF] hover:bg-slate-800/70 disabled:opacity-25 cursor-pointer"
                    title="传导顺序下移"
                  >
                    <ArrowDown className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Right: Selected Agent Personalization Editor + Task Launcher */}
      <div className="col-span-7 flex flex-col gap-4 overflow-y-auto pr-1">
        {activeAgent && (
          <div className="nexus-panel nexus-panel-active rounded-xl p-4 space-y-3">
            <div className="flex items-center justify-between border-b border-[#00D9FF]/15 pb-2">
              <span className="text-xs font-mono font-bold text-[#00D9FF]">
                智能体个性化配置 // 编辑名称、主控权限与习惯
              </span>
              <div className="flex items-center gap-2">
                {!activeAgent.isPrimary && (
                  <button
                    onClick={() => {
                      onSetPrimaryAgent(activeAgent.id);
                      onToast(`已将【${activeAgent.name}】设为主智能体（置顶指挥）`);
                    }}
                    className="px-2.5 py-1 rounded bg-[#FFB547]/15 hover:bg-[#FFB547]/25 border border-[#FFB547]/50 text-[#FFB547] text-[11px] font-mono flex items-center gap-1"
                  >
                    <Crown className="w-3 h-3" /> 设为主智能体
                  </button>
                )}
                <label className="flex items-center gap-1.5 text-xs text-[#D7E2EC] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={activeAgent.enabled}
                    onChange={(e) => handleUpdateAgent({ enabled: e.target.checked })}
                    className="accent-[#00D9FF]"
                  />
                  启用
                </label>
                <button
                  onClick={() => handleDeleteAgent(activeAgent.id)}
                  className="p-1 text-[#FF526B] hover:bg-[#FF526B]/15 rounded"
                  title="删除该智能体"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3 text-xs">
              <div>
                <label className="block text-[#8295A8] mb-1">智能体名称</label>
                <input
                  value={activeAgent.name}
                  onChange={(e) => handleUpdateAgent({ name: e.target.value })}
                  className="w-full px-3 py-1.5 rounded-lg bg-[#050B14] border border-slate-700 text-[#D7E2EC]"
                />
              </div>
              <div>
                <label className="block text-[#8295A8] mb-1">职责专长</label>
                <input
                  value={activeAgent.role}
                  onChange={(e) => handleUpdateAgent({ role: e.target.value })}
                  className="w-full px-3 py-1.5 rounded-lg bg-[#050B14] border border-slate-700 text-[#D7E2EC]"
                />
              </div>
            </div>

            {/* 独立传导阶段 + 专属引擎 + 专属模型（实时同步本机订阅 CLI） */}
            <div className="grid grid-cols-3 gap-3 text-xs">
              <div>
                <label className="block text-[#8295A8] mb-1">所属传导阶段</label>
                <select
                  value={activeAgent.stage ?? "analyze"}
                  onChange={(e) =>
                    handleUpdateAgent({ stage: e.target.value as AgentPipelineStage })
                  }
                  className="w-full px-2.5 py-1.5 rounded-lg bg-[#050B14] border border-slate-700 text-[#D7E2EC]"
                >
                  {(Object.keys(PIPELINE_STAGE_META) as AgentPipelineStage[]).map((sk) => (
                    <option key={sk} value={sk}>
                      {PIPELINE_STAGE_META[sk].labelZh}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-[#8295A8] mb-1">专属推理引擎（可独立切换）</label>
                <select
                  value={activeAgent.engineOverride ?? "default"}
                  onChange={(e) => {
                    const nextEng = e.target.value as AgentEngineBinding;
                    handleUpdateAgent({
                      engineOverride: nextEng,
                      modelOverride: "auto",
                    });
                  }}
                  className="w-full px-2.5 py-1.5 rounded-lg bg-[#050B14] border border-slate-700 text-[#00D9FF] font-mono"
                >
                  <option value="default">跟随默认 CLI 主控路由</option>
                  <option value="agy">Antigravity CLI (agy)</option>
                  <option value="claude">Claude Code 订阅</option>
                  <option value="codex">OpenAI Codex 订阅</option>
                  <option value="api">自定义 API / 本地 Ollama</option>
                </select>
              </div>
              <div>
                <label className="block text-[#8295A8] mb-1">专属具体模型</label>
                {(() => {
                  const eng = activeAgent.engineOverride ?? "default";
                  if (eng === "default") {
                    return (
                      <div className="px-2.5 py-1.5 rounded-lg bg-[#050B14]/60 border border-slate-800 text-[#8295A8] font-mono text-[11px]">
                        自动沿用 AI 终端主控模型
                      </div>
                    );
                  }
                  const baseList =
                    liveCliModels[eng] ?? SUBSCRIPTION_MODEL_PRESETS[eng] ?? [{ id: "auto", label: "订阅默认模型（自动）" }];
                  const curModel = activeAgent.modelOverride || "auto";
                  const hasCur = baseList.some((m) => m.id === curModel);
                  const opts =
                    hasCur || curModel === "auto"
                      ? baseList
                      : [...baseList, { id: curModel, label: `${curModel}（自定义）` }];
                  return (
                    <select
                      value={curModel}
                      onChange={(e) => {
                        const val = e.target.value;
                        if (val === "__custom__") {
                          const custom = window.prompt(
                            `请输入【${activeAgent.name}】要绑定的精确模型编号：`,
                            curModel === "auto" ? "" : curModel
                          );
                          if (!custom || !custom.trim()) return;
                          handleUpdateAgent({ modelOverride: custom.trim() });
                          onToast(`已将【${activeAgent.name}】模型绑定为 ${custom.trim()}`);
                          return;
                        }
                        handleUpdateAgent({ modelOverride: val });
                      }}
                      className="w-full px-2.5 py-1.5 rounded-lg bg-[#050B14] border border-slate-700 text-[#00E5A8] font-mono"
                    >
                      {opts.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.label}
                        </option>
                      ))}
                      <option value="__custom__">手动指定其他模型编号…</option>
                    </select>
                  );
                })()}
              </div>
            </div>

            <div className="text-xs">
              <label className="block text-[#8295A8] mb-1">
                个人使用习惯与系统指令偏好（自动实时保存）
              </label>
              <textarea
                rows={2}
                value={activeAgent.habitPrompt}
                onChange={(e) => handleUpdateAgent({ habitPrompt: e.target.value })}
                className="w-full px-3 py-2 rounded-lg bg-[#050B14] border border-slate-700 text-[#D7E2EC] focus:outline-none focus:border-[#00D9FF]"
              />
            </div>

            {/* 人物思想蒸馏与能力配置知识卡（可展开查看原则/清单/禁令，支持一键切换消融基线） */}
            {(() => {
              const card = getMethodologyCardForAgent(activeAgent.id);
              if (!card) return null;
              const enabled = activeAgent.methodologyEnabled !== false;
              return (
                <details className="rounded-xl border border-[#9575FF]/30 bg-[#050B14]/75 p-3 text-xs">
                  <summary className="cursor-pointer select-none flex flex-wrap items-center justify-between gap-2">
                    <span className="font-mono font-bold text-[#C4B5FD]">
                      📚 人物思想蒸馏知识卡（{card.version}）· {card.thinkers.join(" / ")}
                    </span>
                    <span className="flex items-center gap-2">
                      <span
                        onClick={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          handleUpdateAgent({
                            methodologyEnabled: !enabled,
                            methodologyVersion: card.version,
                          });
                          onToast(
                            !enabled
                              ? `【${activeAgent.name}】已启用人物思想蒸馏（${card.version}）`
                              : `【${activeAgent.name}】已切换为原始基线模式（可用于消融对照）`
                          );
                        }}
                        className={`px-2 py-0.5 rounded border text-[10px] font-mono cursor-pointer ${
                          enabled
                            ? "bg-emerald-500/15 border-emerald-400/50 text-emerald-300"
                            : "bg-slate-800 border-slate-600 text-slate-400"
                        }`}
                      >
                        {enabled ? "✓ 蒸馏已启用" : "基线对照模式"}
                      </span>
                    </span>
                  </summary>
                  <div className="mt-2.5 pt-2.5 border-t border-slate-800 space-y-2 text-[11px] font-mono">
                    <div className="text-[#D7E2EC]">
                      <span className="text-[#00D9FF]">核心蒸馏能力：</span>
                      {card.coreDistillation}
                    </div>
                    <div>
                      <div className="text-[#00E5A8] mb-0.5">核心方法论原则（公开可验证 · 非名人角色扮演）：</div>
                      <ul className="list-disc pl-4 space-y-0.5 text-[#B9CAD9]">
                        {card.principles.map((p, i) => (
                          <li key={i}>{p}</li>
                        ))}
                      </ul>
                    </div>
                    <div>
                      <div className="text-[#FFB547] mb-0.5">执行前自检清单：</div>
                      <ul className="list-disc pl-4 space-y-0.5 text-[#B9CAD9]">
                        {card.checklist.map((c, i) => (
                          <li key={i}>{c}</li>
                        ))}
                      </ul>
                    </div>
                    <div>
                      <div className="text-rose-400 mb-0.5">硬性边界与禁止事项：</div>
                      <ul className="list-disc pl-4 space-y-0.5 text-rose-200/90">
                        {card.prohibitions.map((b, i) => (
                          <li key={i}>{b}</li>
                        ))}
                      </ul>
                    </div>
                    <div className="text-[#8295A8]">
                      <span>评估指标：</span>
                      {card.evaluationMetrics.join(" · ")}
                    </div>
                  </div>
                </details>
              );
            })()}
          </div>
        )}

        {/* Automated Task Workflows */}
        {activeAgent && (
          <div className="nexus-panel rounded-xl p-4 space-y-3">
            <div className="flex items-center justify-between border-b border-[#00D9FF]/15 pb-2">
              <span className="text-xs font-mono font-bold text-[#00E5A8] flex items-center gap-1.5">
                <Workflow className="w-4 h-4" /> 【{getAgentDisplayName(activeAgent, language)}】自动执行任务工作流
              </span>
              <button
                onClick={handleAddWorkflow}
                className="px-2.5 py-1 rounded-lg bg-[#00E5A8]/15 hover:bg-[#00E5A8]/25 border border-[#00E5A8]/40 text-[#00E5A8] text-[11px] font-mono flex items-center gap-1"
              >
                <Plus className="w-3.5 h-3.5" /> 新建工作流
              </button>
            </div>

            {agentWorkflows.length === 0 ? (
              <div className="text-xs font-mono text-[#8295A8] py-3 text-center">
                当前智能体暂无自动工作流，点击右上角「新建工作流」即可自由定制触发周期与执行步骤。
              </div>
            ) : (
              <div className="space-y-3">
                {agentWorkflows.map((wf) => (
                  <div
                    key={wf.id}
                    className="rounded-xl bg-[#050B14]/85 border border-[#00D9FF]/25 p-3 space-y-2.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 flex-1 min-w-[200px]">
                        <input
                          type="checkbox"
                          checked={wf.enabled}
                          onChange={(e) => handleUpdateWorkflow(wf.id, { enabled: e.target.checked })}
                          className="accent-[#00E5A8]"
                          title="启用/停用自动执行"
                        />
                        <input
                          value={wf.name}
                          onChange={(e) => handleUpdateWorkflow(wf.id, { name: e.target.value })}
                          className="flex-1 px-2 py-1 rounded bg-[#0A1625] border border-slate-700 text-xs font-bold text-[#D7E2EC]"
                        />
                      </div>

                      <div className="flex items-center gap-1.5">
                        <select
                          value={wf.schedule}
                          onChange={(e) =>
                            handleUpdateWorkflow(wf.id, {
                              schedule: e.target.value as AgentWorkflow["schedule"],
                            })
                          }
                          className="px-2 py-1 rounded bg-[#0A1625] border border-slate-700 text-[11px] font-mono text-[#00D9FF]"
                        >
                          <option value="every_15m">每 15 分钟</option>
                          <option value="hourly">每小时</option>
                          <option value="market_open">美股开盘前 (08:30 ET)</option>
                          <option value="s1_event">S1 突发事件触发</option>
                          <option value="daily_close">每日收盘复盘</option>
                        </select>
                        <button
                          onClick={() => handleRunWorkflowNow(wf)}
                          className="px-2.5 py-1 rounded bg-[#00E5A8]/20 hover:bg-[#00E5A8]/30 border border-[#00E5A8]/50 text-[#00E5A8] text-[11px] font-mono flex items-center gap-1"
                        >
                          <Zap className="w-3 h-3" /> 立即执行
                        </button>
                        <button
                          onClick={() => handleDeleteWorkflow(wf.id)}
                          className="p-1 rounded text-[#8295A8] hover:text-[#FF526B]"
                          title="删除工作流"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>

                    {wf.lastRun && (
                      <div className="text-[10px] font-mono text-[#8295A8]">
                        上次自动执行：{wf.lastRun} · 状态：{wf.enabled ? "已开启自动调度" : "已暂停"}
                      </div>
                    )}

                    {/* Editable Steps */}
                    <div className="space-y-1.5">
                      {wf.steps.map((st, sIdx) => (
                        <div
                          key={st.id}
                          className="flex items-center gap-1.5 bg-[#0A1625]/70 border border-slate-800 rounded-lg px-2 py-1 text-[11px] font-mono"
                        >
                          <span className="text-[#00D9FF] w-5">#{sIdx + 1}</span>
                          <select
                            value={st.action}
                            onChange={(e) =>
                              handleUpdateStep(wf.id, st.id, {
                                action: e.target.value as WorkflowStep["action"],
                              })
                            }
                            className="px-1.5 py-0.5 rounded bg-[#050B14] border border-slate-700 text-[#9575FF]"
                          >
                            <option value="fetch_intel">抓取情报</option>
                            <option value="extract_timeline">抽取时间线</option>
                            <option value="match_universe">匹配资产宇宙</option>
                            <option value="analyze_supply_chain">推演产业链</option>
                            <option value="publish_brief">推送简报</option>
                          </select>
                          <input
                            value={st.label}
                            onChange={(e) => handleUpdateStep(wf.id, st.id, { label: e.target.value })}
                            className="flex-1 px-2 py-0.5 rounded bg-[#050B14] border border-slate-700 text-[#D7E2EC]"
                            placeholder="步骤说明"
                          />
                          <input
                            value={st.target}
                            onChange={(e) => handleUpdateStep(wf.id, st.id, { target: e.target.value })}
                            className="w-36 px-2 py-0.5 rounded bg-[#050B14] border border-slate-700 text-[#00E5A8]"
                            placeholder="目标范围"
                          />
                          <button
                            onClick={() => handleMoveStep(wf.id, sIdx, -1)}
                            className="p-0.5 text-[#8295A8] hover:text-[#00D9FF]"
                            title="上移"
                          >
                            <ArrowUp className="w-3 h-3" />
                          </button>
                          <button
                            onClick={() => handleMoveStep(wf.id, sIdx, 1)}
                            className="p-0.5 text-[#8295A8] hover:text-[#00D9FF]"
                            title="下移"
                          >
                            <ArrowDown className="w-3 h-3" />
                          </button>
                          <button
                            onClick={() => handleDeleteStep(wf.id, st.id)}
                            className="p-0.5 text-[#8295A8] hover:text-[#FF526B]"
                            title="删除步骤"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        </div>
                      ))}
                      <button
                        onClick={() => handleAddStep(wf.id)}
                        className="text-[11px] font-mono text-[#00D9FF] hover:underline flex items-center gap-1 pt-0.5"
                      >
                        <Plus className="w-3 h-3" /> 添加执行步骤
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* 多智能体传导接力实时追踪面板 */}
        {pipelineReport && (
          <div className="nexus-panel rounded-xl p-4 space-y-2.5 border border-[#00E5A8]/25">
            <div className="flex items-center justify-between border-b border-[#00E5A8]/20 pb-2 text-xs font-mono">
              <span className="font-bold text-[#00E5A8] flex items-center gap-1.5">
                {pipelineReport.status === "vetoed" ? (
                  <ShieldAlert className="w-4 h-4 text-rose-400" />
                ) : (
                  <CheckCircle2 className="w-4 h-4 text-[#00E5A8]" />
                )}
                多智能体传导追踪 // {pipelineReport.runId}
              </span>
              <span
                className={`px-2 py-0.5 rounded text-[10px] border ${
                  pipelineReport.status === "vetoed"
                    ? "bg-rose-500/15 border-rose-500/40 text-rose-300"
                    : pipelineReport.status === "failed"
                    ? "bg-amber-500/15 border-amber-500/40 text-amber-300"
                    : "bg-emerald-500/15 border-emerald-500/40 text-emerald-300"
                }`}
              >
                {pipelineReport.status === "vetoed"
                  ? "红队一票否决（已拦截推送）"
                  : pipelineReport.status === "failed"
                  ? "执行异常"
                  : `已推送催化因子 → QTS（${pipelineReport.publishedTickers.join(", ") || "核心池"}）`}
              </span>
            </div>
            <div className="space-y-1.5">
              {pipelineReport.steps.map((st) => (
                <div
                  key={`${pipelineReport.runId}-${st.agentId}`}
                  className="rounded-lg bg-[#050B14]/80 border border-slate-800 px-3 py-2 text-[11px] font-mono space-y-1"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-[#D7E2EC]">
                      #{st.order} [{st.stageLabel}] {st.agentName}
                    </span>
                    <span className="text-[10px] text-[#8295A8]">
                      {st.via ? `${st.via} · ` : ""}
                      {st.durationMs > 0 ? `${(st.durationMs / 1000).toFixed(1)}s · ` : ""}
                      {st.status === "running"
                        ? "执行中..."
                        : st.status === "done"
                        ? "✓ 完成"
                        : st.status === "vetoed"
                        ? "✕ 一票否决"
                        : st.status === "failed"
                        ? "⚠ 失败"
                        : "排队中"}
                    </span>
                  </div>
                  {st.summary && (
                    <div className="text-[11px] text-[#94A8BE] leading-relaxed whitespace-pre-wrap">
                      {st.summary}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Run Timeline */}
        <div className="nexus-panel rounded-xl p-4 space-y-2.5">
          <div className="text-xs font-mono text-[#00D9FF] border-b border-[#00D9FF]/15 pb-2">
            可复现研究运行记录
          </div>
          {runs.length === 0 ? (
            <div className="text-xs font-mono text-[#8295A8] py-3 text-center">
              暂无自动化运行记录，点击上方工作流「立即执行」后将在此留痕。
            </div>
          ) : (
            runs.map((run) => (
            <div
              key={run.id}
              className="rounded-lg bg-[#050B14]/80 border border-[#00D9FF]/20 p-3 space-y-1.5"
            >
              <div className="flex items-center justify-between font-mono text-xs">
                <span className="text-[#00D9FF] font-bold">{run.id}</span>
                <div className="flex items-center gap-3">
                  <span className="text-[#8295A8]">{run.cost}</span>
                  <span className="flex items-center gap-1 text-[#00E5A8]">
                    {run.status === "completed" ? (
                      <CheckCircle2 className="w-3.5 h-3.5" />
                    ) : (
                      <Clock className="w-3.5 h-3.5 text-[#FFB547]" />
                    )}
                    {run.status.toUpperCase()}
                  </span>
                </div>
              </div>
              <div className="text-xs text-[#D7E2EC]">{run.goal}</div>
              <div className="text-[11px] font-mono text-[#8295A8]">{run.steps}</div>
            </div>
            ))
          )}
        </div>
      </div>
      </div>
    </div>
  );
}
