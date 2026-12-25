import {
  dispatchAgentPrompt,
  normalizeSubscriptionEngineId,
  normalizeThinkingEffort,
  SubscriptionEngineId,
  ThinkingEffort,
} from "./llmDispatcher";

export const MULTI_MODEL_CONFIG_KEY = "fcos_multi_model_config_v1";

export type ModelTaskType =
  | "general"
  | "pre_market"
  | "post_review"
  | "intel_screening"
  | "supply_chain"
  | "experience_learn";

export type TaskRouteTarget = "lead_orchestrate" | SubscriptionEngineId;

export interface EngineSlotConfig {
  engine: SubscriptionEngineId;
  enabled: boolean;
  model: string;
  effort?: ThinkingEffort;
  specialty: string;
}

export interface MultiModelConfig {
  leadEngine: SubscriptionEngineId;
  slots: Record<SubscriptionEngineId, EngineSlotConfig>;
  taskRoutes: Record<ModelTaskType, TaskRouteTarget>;
}

export interface ModelStepTrace {
  engine: SubscriptionEngineId;
  engineLabel: string;
  model: string;
  role: "lead" | "worker" | "direct";
  specialty: string;
  output: string | null;
  via: string;
  ok: boolean;
  authRequired?: boolean;
  errorDetail?: string;
}

export interface MultiModelDispatchResult {
  finalText: string | null;
  via: string;
  usedMultiModel: boolean;
  steps: ModelStepTrace[];
  authRequired?: boolean;
}

export const ENGINE_META: Record<
  SubscriptionEngineId,
  { short: string; name: string; defaultSpecialty: string }
> = {
  claude: {
    short: "Claude",
    name: "Claude Code 订阅",
    defaultSpecialty: "深度研报精读、供应链因果推演与主控终审裁决",
  },
  codex: {
    short: "Codex",
    name: "OpenAI Codex 订阅",
    defaultSpecialty: "量化概率校验、逻辑反证挑刺与复盘误差归因",
  },
  agy: {
    short: "Antigravity",
    name: "Antigravity CLI 订阅 (agy)",
    defaultSpecialty: "全自动后台托管推理、多源情报核验、跨行业摘要与深度投研",
  },
  api: {
    short: "API",
    name: "API / 本地 Ollama",
    defaultSpecialty: "本地私有模型与治理中心接口直连",
  },
};

export const TASK_TYPE_LABELS: Record<ModelTaskType, { label: string; desc: string }> = {
  general: { label: "日常综合指令", desc: "AI 终端主控频道及通用分析调度" },
  pre_market: { label: "美股盘前预判", desc: "每日开盘前结合情报与经验生成走势预判" },
  post_review: { label: "盘后复盘总结", desc: "美股收盘后定位预判偏差并提炼教训" },
  intel_screening: { label: "情报批量筛选", desc: "多源快讯分类、去重与 S1–S4 重要性评估" },
  supply_chain: { label: "SCIIE 供应链深研", desc: "产业链上下游传导路径与瓶颈推演" },
  experience_learn: { label: "经验蒸馏校准", desc: "将复盘经验集中库浓缩为长期校准准则" },
};

export function createDefaultMultiModelConfig(): MultiModelConfig {
  const savedActive = localStorage.getItem("fcos_active_sub_engine");
  const leadEngine: SubscriptionEngineId = savedActive
    ? normalizeSubscriptionEngineId(savedActive)
    : "agy";
  const savedCliModel = localStorage.getItem("fcos_sub_cli_model") || "auto";

  return {
    leadEngine,
    slots: {
      agy: {
        engine: "agy",
        enabled: true,
        model: leadEngine === "agy" ? savedCliModel : "auto",
        specialty: ENGINE_META.agy.defaultSpecialty,
      },
      claude: {
        engine: "claude",
        enabled: true,
        model: leadEngine === "claude" ? savedCliModel : "auto",
        specialty: ENGINE_META.claude.defaultSpecialty,
      },
      codex: {
        engine: "codex",
        enabled: true,
        model: leadEngine === "codex" ? savedCliModel : "auto",
        specialty: ENGINE_META.codex.defaultSpecialty,
      },
      api: {
        engine: "api",
        enabled: leadEngine === "api",
        model: "auto",
        specialty: ENGINE_META.api.defaultSpecialty,
      },
    },
    taskRoutes: {
      general: "lead_orchestrate",
      pre_market: "lead_orchestrate",
      post_review: "lead_orchestrate",
      intel_screening: "agy",
      supply_chain: "lead_orchestrate",
      experience_learn: "lead_orchestrate",
    },
  };
}

export function loadMultiModelConfig(): MultiModelConfig {
  const def = createDefaultMultiModelConfig();
  try {
    const raw = localStorage.getItem(MULTI_MODEL_CONFIG_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<MultiModelConfig> & {
        slots?: Record<string, Partial<EngineSlotConfig>>;
        taskRoutes?: Record<string, string>;
      };
      const rawLead = parsed.leadEngine as string | undefined;
      const lead: SubscriptionEngineId = rawLead
        ? normalizeSubscriptionEngineId(rawLead)
        : def.leadEngine;

      const legacyGeminiSlot = parsed.slots?.gemini;
      const agyIncoming = parsed.slots?.agy ?? (legacyGeminiSlot ? { ...legacyGeminiSlot, engine: "agy" as const, model: "auto" } : {});
      const slots: Record<SubscriptionEngineId, EngineSlotConfig> = {
        agy: { ...def.slots.agy, ...agyIncoming, engine: "agy" },
        claude: { ...def.slots.claude, ...(parsed.slots?.claude ?? {}), engine: "claude" },
        codex: { ...def.slots.codex, ...(parsed.slots?.codex ?? {}), engine: "codex" },
        api: { ...def.slots.api, ...(parsed.slots?.api ?? {}), engine: "api" },
      };
      slots[lead].enabled = true;

      const rawRoutes: Record<string, string | undefined> =
        (parsed.taskRoutes as Record<string, string | undefined> | undefined) ?? {};
      const migrateRoute = (val: string | undefined, fallback: TaskRouteTarget): TaskRouteTarget => {
        if (!val) return fallback;
        if (val === "lead_orchestrate") return "lead_orchestrate";
        if (val === "gemini") return "agy";
        if (val === "claude" || val === "codex" || val === "agy" || val === "api") return val;
        return fallback;
      };
      const taskRoutes: Record<ModelTaskType, TaskRouteTarget> = {
        general: migrateRoute(rawRoutes.general, def.taskRoutes.general),
        pre_market: migrateRoute(rawRoutes.pre_market, def.taskRoutes.pre_market),
        post_review: migrateRoute(rawRoutes.post_review, def.taskRoutes.post_review),
        intel_screening: migrateRoute(rawRoutes.intel_screening, def.taskRoutes.intel_screening),
        supply_chain: migrateRoute(rawRoutes.supply_chain, def.taskRoutes.supply_chain),
        experience_learn: migrateRoute(rawRoutes.experience_learn, def.taskRoutes.experience_learn),
      };

      return {
        leadEngine: lead,
        slots,
        taskRoutes,
      };
    }
  } catch {
    // fallback
  }
  return def;
}

export function saveMultiModelConfig(cfg: MultiModelConfig): void {
  const normalized: MultiModelConfig = {
    ...cfg,
    slots: {
      ...cfg.slots,
      [cfg.leadEngine]: {
        ...cfg.slots[cfg.leadEngine],
        enabled: true,
      },
    },
  };
  try {
    localStorage.setItem(MULTI_MODEL_CONFIG_KEY, JSON.stringify(normalized));
    localStorage.setItem("fcos_active_sub_engine", normalized.leadEngine);
    localStorage.setItem(
      "fcos_sub_cli_model",
      normalized.slots[normalized.leadEngine]?.model || "auto"
    );
    localStorage.setItem(
      "fcos_sub_cli_effort",
      normalizeThinkingEffort(normalized.slots[normalized.leadEngine]?.effort)
    );
  } catch {
    // ignore storage quota
  }
  window.dispatchEvent(new Event("fcos-module-sync"));
}

export function getEnabledEngines(cfg?: MultiModelConfig): SubscriptionEngineId[] {
  const c = cfg ?? loadMultiModelConfig();
  const order: SubscriptionEngineId[] = ["agy", "claude", "codex", "api"];
  const enabled = order.filter((e) => c.slots[e]?.enabled);
  if (!enabled.includes(c.leadEngine)) enabled.unshift(c.leadEngine);
  return enabled;
}

export function formatEngineBadge(engine: SubscriptionEngineId, model?: string): string {
  const m = model && model !== "auto" ? ` · ${model}` : "";
  return `${ENGINE_META[engine].short}${m}`;
}

export function getTaskRouteLabel(taskType: ModelTaskType, cfg?: MultiModelConfig): string {
  const c = cfg ?? loadMultiModelConfig();
  const route = c.taskRoutes[taskType] ?? "lead_orchestrate";
  if (route === "lead_orchestrate") {
    const enabled = getEnabledEngines(c);
    const workers = enabled.filter((e) => e !== c.leadEngine);
    if (workers.length > 0) {
      return `👑 多模型协同 (主:${ENGINE_META[c.leadEngine].short} + ${workers
        .map((w) => ENGINE_META[w].short)
        .join("/")})`;
    }
    return `👑 主导模型 (${formatEngineBadge(c.leadEngine, c.slots[c.leadEngine].model)})`;
  }
  return `${ENGINE_META[route].name}${
    c.slots[route].model && c.slots[route].model !== "auto" ? ` · ${c.slots[route].model}` : ""
  }`;
}

/**
 * Dispatch a prompt to a single specific subscription model (1-on-1 chat or targeted task).
 */
export async function dispatchDirectEngine(
  engine: SubscriptionEngineId,
  prompt: string,
  overrideApi?: { baseUrl?: string; model?: string; effort?: ThinkingEffort; apiKey?: string }
): Promise<MultiModelDispatchResult> {
  const cfg = loadMultiModelConfig();
  const slot = cfg.slots[engine];
  const chosenModel = overrideApi?.model || slot.model || "auto";
  const chosenEffort = overrideApi?.effort ?? slot.effort ?? "medium";
  const res = await dispatchAgentPrompt(engine, prompt, {
    ...overrideApi,
    model: chosenModel,
    effort: chosenEffort,
  });

  const trace: ModelStepTrace = {
    engine,
    engineLabel: ENGINE_META[engine].short,
    model: chosenModel,
    role: "direct",
    specialty: slot.specialty,
    output: res.text,
    via: res.via,
    ok: Boolean(res.text),
    authRequired: res.authRequired,
    errorDetail: res.errorDetail,
  };

  return {
    finalText: res.text,
    via: res.text
      ? res.via
      : res.authRequired
      ? `${ENGINE_META[engine].name} (尚未登录授权)`
      : `${ENGINE_META[engine].name} (本地桥接)`,
    usedMultiModel: false,
    steps: [trace],
    authRequired: Boolean(res.authRequired),
  };
}

/**
 * Run all enabled subscription models in parallel on the SAME prompt for side-by-side comparison (@all).
 */
export async function runAllModelsCompare(
  prompt: string,
  overrideApi?: { baseUrl?: string; model?: string; apiKey?: string }
): Promise<MultiModelDispatchResult> {
  const cfg = loadMultiModelConfig();
  const enabled = getEnabledEngines(cfg).slice(0, 4);

  const results = await Promise.all(
    enabled.map(async (eng): Promise<ModelStepTrace> => {
      const slot = cfg.slots[eng];
      const modelToUse = eng === "api" ? overrideApi?.model || slot.model : slot.model;
      const res = await dispatchAgentPrompt(eng, prompt, {
        ...overrideApi,
        model: modelToUse,
        effort: slot.effort ?? "medium",
      });
      return {
        engine: eng,
        engineLabel: ENGINE_META[eng].short,
        model: modelToUse,
        role: eng === cfg.leadEngine ? "lead" : "worker",
        specialty: slot.specialty,
        output: res.text,
        via: res.via,
        ok: Boolean(res.text),
        authRequired: res.authRequired,
        errorDetail: res.errorDetail,
      };
    })
  );

  const liveReplies = results.filter((r) => r.ok && r.output);
  if (liveReplies.length === 0) {
    return {
      finalText: null,
      via: `并行对比 (${enabled.map((e) => ENGINE_META[e].short).join(" / ")})`,
      usedMultiModel: enabled.length > 1,
      steps: results,
      authRequired: results.some((r) => r.authRequired),
    };
  }

  const combined = liveReplies
    .map(
      (r) =>
        `### 【${r.engineLabel} · ${r.via}】\n${r.output}`
    )
    .join("\n\n---\n\n");

  return {
    finalText: combined,
    via: `并行对比 (${liveReplies.map((r) => r.engineLabel).join(" + ")})`,
    usedMultiModel: liveReplies.length > 1,
    steps: results,
  };
}

/**
 * Lead-Model Multi-Subscription Orchestration:
 * 1) Assigns specialized parallel subtasks to enabled worker models (capped at 3 concurrent CLIs).
 * 2) Lead model synthesizes worker findings into consensus, dissent/risk counterpoints, and final recommendation.
 * 3) Automatically falls back cleanly if a worker CLI is offline/unauthenticated.
 */
export async function runMultiModelOrchestration(
  prompt: string,
  overrideApi?: { baseUrl?: string; model?: string; apiKey?: string }
): Promise<MultiModelDispatchResult> {
  const cfg = loadMultiModelConfig();
  const enabled = getEnabledEngines(cfg);
  const lead = cfg.leadEngine;
  const workers = enabled.filter((e) => e !== lead).slice(0, 2); // Lead + up to 2 parallel workers = max 3 concurrent CLIs

  if (workers.length === 0) {
    return dispatchDirectEngine(lead, prompt, overrideApi);
  }

  // Step 1: Parallel specialized subtasks for worker models + Lead draft
  const workerPromises = workers.map(async (wEng): Promise<ModelStepTrace> => {
    const slot = cfg.slots[wEng];
    const subPrompt = `你正在参与 FCOS 多模型协同分析（由主导模型 ${ENGINE_META[lead].short} 统筹调度）。\n你的专长分工：${slot.specialty}。\n请针对以下任务，仅从你的专长视角提供简洁、尖锐、有证据的要点（含潜在盲区或反证，限 200 字内）：\n\n${prompt}`;
    const res = await dispatchAgentPrompt(wEng, subPrompt, {
      ...overrideApi,
      model: wEng === "api" ? overrideApi?.model || slot.model : slot.model,
      effort: slot.effort ?? "medium",
    });
    return {
      engine: wEng,
      engineLabel: ENGINE_META[wEng].short,
      model: slot.model,
      role: "worker",
      specialty: slot.specialty,
      output: res.text,
      via: res.via,
      ok: Boolean(res.text),
      authRequired: res.authRequired,
      errorDetail: res.errorDetail,
    };
  });

  const workerTraces = await Promise.all(workerPromises);
  const successfulWorkers = workerTraces.filter((w) => w.ok && w.output);

  // Step 2: Lead model synthesis (or direct lead execution if workers offline)
  const leadSlot = cfg.slots[lead];
  const leadModel = lead === "api" ? overrideApi?.model || leadSlot.model : leadSlot.model;
  const synthesisPrompt =
    successfulWorkers.length > 0
      ? `你是 FCOS 系统的主导调度模型（${ENGINE_META[lead].name}）。以下是并行协作模型从各自专长给出的子分析报告：\n\n${successfulWorkers
          .map((w) => `【${w.engineLabel}（分工：${w.specialty}）】\n${w.output}`)
          .join("\n\n")}\n\n请基于用户原始任务，综合上述协同视角，输出最终精炼回答（必须明确标出：① 核心共识结论；② 模型分歧或风险反证；③ 可执行建议）：\n\n【原始任务】\n${prompt}`
      : prompt;

  const leadRes = await dispatchAgentPrompt(lead, synthesisPrompt, {
    ...overrideApi,
    model: leadModel,
    effort: leadSlot.effort ?? "medium",
  });

  const leadTrace: ModelStepTrace = {
    engine: lead,
    engineLabel: ENGINE_META[lead].short,
    model: leadModel,
    role: "lead",
    specialty: leadSlot.specialty,
    output: leadRes.text,
    via: leadRes.via,
    ok: Boolean(leadRes.text),
    authRequired: leadRes.authRequired,
    errorDetail: leadRes.errorDetail,
  };

  const allTraces = [leadTrace, ...workerTraces];

  if (leadTrace.ok && leadTrace.output) {
    const viaLabel =
      successfulWorkers.length > 0
        ? `👑 主导协同 (${leadTrace.engineLabel} 汇总 ${successfulWorkers
            .map((w) => w.engineLabel)
            .join("+")})`
        : leadTrace.via;
    return {
      finalText: leadTrace.output,
      via: viaLabel,
      usedMultiModel: successfulWorkers.length > 0,
      steps: allTraces,
    };
  }

  // Fallback: if lead failed/offline but a worker succeeded, return worker response cleanly
  if (successfulWorkers.length > 0) {
    const fallbackText = successfulWorkers
      .map((w) => `【${w.engineLabel} 协同回退输出】\n${w.output}`)
      .join("\n\n");
    return {
      finalText: fallbackText,
      via: `协同回退 (${successfulWorkers.map((w) => w.engineLabel).join("+")})`,
      usedMultiModel: successfulWorkers.length > 1,
      steps: allTraces,
    };
  }

  return {
    finalText: null,
    via: `👑 多模型协同 (${[lead, ...workers].map((e) => ENGINE_META[e].short).join(" + ")})`,
    usedMultiModel: true,
    steps: allTraces,
    authRequired: allTraces.some((t) => Boolean(t.authRequired)),
  };
}

/**
 * Task-Routed Unified Dispatcher: automatically respects user's Task -> Model Routing Table.
 */
export async function dispatchByTaskType(
  taskType: ModelTaskType,
  prompt: string,
  overrideApi?: { baseUrl?: string; model?: string; apiKey?: string }
): Promise<MultiModelDispatchResult> {
  const cfg = loadMultiModelConfig();
  const target = cfg.taskRoutes[taskType] ?? "lead_orchestrate";

  if (target === "lead_orchestrate") {
    return runMultiModelOrchestration(prompt, overrideApi);
  }

  // Targeted single subscription model, with automatic fallback to lead engine if offline
  const primaryRes = await dispatchDirectEngine(target, prompt, overrideApi);
  if (primaryRes.finalText) return primaryRes;

  if (target !== cfg.leadEngine) {
    const fallbackRes = await dispatchDirectEngine(cfg.leadEngine, prompt, overrideApi);
    if (fallbackRes.finalText) {
      return {
        ...fallbackRes,
        via: `${fallbackRes.via} (由 ${ENGINE_META[target].short} 回退)`,
        steps: [...primaryRes.steps, ...fallbackRes.steps],
      };
    }
  }
  return primaryRes;
}
