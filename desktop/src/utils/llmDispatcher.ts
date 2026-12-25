import { loadDataSources } from "../data/dataSources";
import { vaultGetSecret } from "./secretCrypto";

export type SubscriptionEngineId = "claude" | "codex" | "agy" | "api";
export type ThinkingEffort = "low" | "medium" | "high" | "xhigh";

export function normalizeThinkingEffort(raw: string | null | undefined): ThinkingEffort {
  const low = (raw || "").trim().toLowerCase();
  if (low === "low" || low === "medium" || low === "high" || low === "xhigh") return low;
  return "medium";
}

export function normalizeSubscriptionEngineId(raw: string | null | undefined): SubscriptionEngineId {
  if (raw === "claude" || raw === "codex" || raw === "agy" || raw === "api") {
    return raw;
  }
  // 平滑迁移历史保存的 gemini CLI 配置至 Antigravity CLI (agy)
  if (raw === "gemini") return "agy";
  return "agy";
}

export function getActiveSubscriptionEngine(): SubscriptionEngineId {
  return normalizeSubscriptionEngineId(localStorage.getItem("fcos_active_sub_engine"));
}

export function getActiveSubscriptionModel(): string {
  return localStorage.getItem("fcos_sub_cli_model") || "auto";
}

export function getActiveSubscriptionEffort(): ThinkingEffort {
  return normalizeThinkingEffort(localStorage.getItem("fcos_sub_cli_effort"));
}

export interface DispatchLlmResult {
  text: string | null;
  via: string;
  authRequired?: boolean;
  errorDetail?: string;
}

async function invokeTauriCli(
  engine: string,
  prompt: string,
  model?: string,
  effort?: ThinkingEffort
): Promise<{ text: string | null; authRequired: boolean; errorDetail?: string }> {
  try {
    const w = window as unknown as {
      __TAURI_INTERNALS__?: {
        invoke: (
          c: string,
          a?: Record<string, unknown>
        ) => Promise<{ ok: boolean; output: string; used_cli?: boolean; auth_required?: boolean }>;
      };
    };
    if (w.__TAURI_INTERNALS__?.invoke) {
      const res = await w.__TAURI_INTERNALS__.invoke("run_subscription_agent", {
        engine,
        prompt,
        model: model && model !== "auto" ? model : undefined,
        effort: effort || undefined,
      });
      if (res?.ok && res.output) {
        return { text: res.output, authRequired: false };
      }
      return {
        text: null,
        authRequired: Boolean(res?.auth_required),
        errorDetail: res?.output || undefined,
      };
    }
  } catch {
    // ignore outside Tauri or if CLI missing
  }
  return { text: null, authRequired: false };
}

/**
 * Unified AI execution bridge:
 * 1) For CLI subscription engines (agy/claude/codex), tries native local CLI first (with optional model).
 * 2) Otherwise checks Dedicated Credential Vault + Categorized Data Sources in Governance Vault
 *    for matching enabled LLM endpoint & sealed API key (Anthropic, OpenAI/Codex, Gemini, or Custom/Ollama).
 */
const LLM_DAILY_BUDGET_KEY = "fcos_llm_daily_usage_v1";
const MAX_DAILY_LLM_CALLS = 160;

function consumeDailyLlmQuota(): boolean {
  try {
    const today = new Date().toISOString().slice(0, 10);
    const raw = localStorage.getItem(LLM_DAILY_BUDGET_KEY);
    const parsed = raw ? (JSON.parse(raw) as { day?: string; count?: number }) : {};
    const count = parsed.day === today && typeof parsed.count === "number" ? parsed.count : 0;
    if (count >= MAX_DAILY_LLM_CALLS) return false;
    localStorage.setItem(LLM_DAILY_BUDGET_KEY, JSON.stringify({ day: today, count: count + 1 }));
    return true;
  } catch {
    return true;
  }
}

async function invokeRustLlmProxy(
  providerId: string,
  baseUrl: string,
  model: string,
  prompt: string,
  systemPrompt?: string
): Promise<string | null> {
  try {
    const w = window as unknown as {
      __TAURI_INTERNALS__?: {
        invoke: (
          c: string,
          a?: Record<string, unknown>
        ) => Promise<{ ok: boolean; output: string }>;
      };
    };
    if (w.__TAURI_INTERNALS__?.invoke) {
      const res = await w.__TAURI_INTERNALS__.invoke("rust_llm_dispatch", {
        providerId,
        baseUrl,
        model,
        prompt,
        systemPrompt,
      });
      if (res?.ok && res.output) return res.output;
    }
  } catch {
    // ignore outside Tauri
  }
  return null;
}

export async function dispatchAgentPrompt(
  engine: SubscriptionEngineId,
  prompt: string,
  overrideApi?: { baseUrl?: string; model?: string; effort?: ThinkingEffort; apiKey?: string }
): Promise<DispatchLlmResult> {
  if (!consumeDailyLlmQuota()) {
    return { text: null, via: "daily_quota_capped" };
  }
  // 1. Native local subscription CLI bridge (headless background execution, zero terminal needed)
  let cliAuthRequired = false;
  let cliErrorDetail: string | undefined;
  if (engine === "claude" || engine === "codex" || engine === "agy") {
    const chosenCliModel = overrideApi?.model?.trim() || getActiveSubscriptionModel();
    const chosenEffort = overrideApi?.effort ?? getActiveSubscriptionEffort();
    const cliRes = await invokeTauriCli(engine, prompt, chosenCliModel, chosenEffort);
    if (cliRes.text) {
      const modelTag =
        chosenCliModel && chosenCliModel !== "auto" ? chosenCliModel : "默认模型";
      const label = engine === "agy" ? "Antigravity CLI" : engine.toUpperCase();
      return { text: cliRes.text, via: `${label} 订阅套餐 (${modelTag})` };
    }
    cliAuthRequired = cliRes.authRequired;
    cliErrorDetail = cliRes.errorDetail;
  }

  // 2. Fallback or explicit API mode -> prefer Rust DPAPI proxy so keys never enter WebView2 JS memory
  const sources = loadDataSources();
  const preferredId =
    engine === "claude"
      ? "anthropic"
      : engine === "codex"
      ? "openai_codex"
      : engine === "agy"
      ? "gemini"
      : "";

  const matchedSource =
    (preferredId
      ? sources.find((s) => s.enabled && s.id === preferredId && s.hasCredential)
      : undefined) ||
    sources.find((s) => s.enabled && s.category === "llm" && s.hasCredential);

  const customSavedUrl = (localStorage.getItem("fcos_sub_api_url") || "").trim();
  const hasCustomApiKey = localStorage.getItem("fcos_sub_custom_api_key_set") === "1";
  const customSavedIsLocal =
    customSavedUrl.startsWith("http://127.0.0.1:") || customSavedUrl.startsWith("http://localhost:");
  const overrideUrl = overrideApi?.baseUrl?.trim() || "";

  let effectiveUrl = "";
  let usedMatchedSource = false;
  if (engine === "api") {
    if (overrideUrl) {
      effectiveUrl = overrideUrl;
    } else if (customSavedUrl && (hasCustomApiKey || customSavedIsLocal || !matchedSource?.baseUrl)) {
      effectiveUrl = customSavedUrl;
    } else if (matchedSource?.baseUrl) {
      effectiveUrl = matchedSource.baseUrl;
      usedMatchedSource = true;
    }
  } else {
    if (matchedSource?.baseUrl) {
      effectiveUrl = matchedSource.baseUrl;
      usedMatchedSource = true;
    } else if (overrideUrl) {
      effectiveUrl = overrideUrl;
    } else if (customSavedUrl) {
      effectiveUrl = customSavedUrl;
    }
  }

  const pickRealModel = (raw: string | null | undefined): string => {
    const v = (raw || "").trim();
    if (!v || v.toLowerCase() === "auto" || v.toLowerCase() === "default") return "";
    return v;
  };

  const effectiveModel =
    engine === "api"
      ? pickRealModel(overrideApi?.model) ||
        (usedMatchedSource
          ? pickRealModel(matchedSource?.modelOrEndpoint?.split(" / ")[0]) ||
            pickRealModel(localStorage.getItem("fcos_sub_api_model"))
          : pickRealModel(localStorage.getItem("fcos_sub_api_model")) ||
            pickRealModel(matchedSource?.modelOrEndpoint?.split(" / ")[0])) ||
        ""
      : pickRealModel(matchedSource?.modelOrEndpoint?.split(" / ")[0]) ||
        pickRealModel(overrideApi?.model) ||
        pickRealModel(localStorage.getItem("fcos_sub_api_model")) ||
        "";

  const inTauri =
    typeof window !== "undefined" &&
    Boolean((window as unknown as { __TAURI_INTERNALS__?: { invoke?: unknown } }).__TAURI_INTERNALS__?.invoke);

  if (!overrideApi?.apiKey?.trim() && effectiveUrl) {
    const isLocalEndpoint =
      effectiveUrl.startsWith("http://127.0.0.1:") || effectiveUrl.startsWith("http://localhost:");
    const resolvedProviderId = isLocalEndpoint
      ? "ollama"
      : usedMatchedSource && matchedSource
      ? matchedSource.id
      : "sub_custom_api_key";
    const rustOut = await invokeRustLlmProxy(
      resolvedProviderId,
      effectiveUrl,
      effectiveModel,
      prompt
    );
    if (rustOut) {
      return {
        text: rustOut,
        via: `${
          resolvedProviderId === "ollama"
            ? "本地 Ollama 模型"
            : usedMatchedSource && matchedSource
            ? matchedSource.name
            : "自定义 API"
        } (安全代理)`,
      };
    }
    // 桌面 Tauri 运行时下，DPAPI 代理失败绝不降级把明文 API Key 拉回 WebView2 JS 内存发 fetch
    if (inTauri) {
      return {
        text: null,
        via: cliAuthRequired ? "cli-auth-required" : "rust-dpapi-failed",
        authRequired: cliAuthRequired,
        errorDetail: cliErrorDetail,
      };
    }
  }

  const customVaultKey = await vaultGetSecret("sub_custom_api_key");
  const vaultKey = matchedSource ? await vaultGetSecret(matchedSource.id) : "";

  const effectiveKey =
    engine === "api"
      ? overrideApi?.apiKey?.trim() || customVaultKey || vaultKey || ""
      : vaultKey || customVaultKey || overrideApi?.apiKey?.trim() || "";

  let parsedEndpointUrl: URL | null = null;
  try {
    if (effectiveUrl) parsedEndpointUrl = new URL(effectiveUrl);
  } catch {
    parsedEndpointUrl = null;
  }
  const hostLc = parsedEndpointUrl?.hostname.toLowerCase() ?? "";
  const isStrictLocalLlm =
    parsedEndpointUrl?.protocol === "http:" &&
    (hostLc === "127.0.0.1" || hostLc === "localhost") &&
    ["11434", "1234", "8080", "8000"].includes(parsedEndpointUrl.port);
  const isValidHttps = parsedEndpointUrl?.protocol === "https:";

  if (!parsedEndpointUrl || (!isValidHttps && !isStrictLocalLlm) || (!effectiveKey && !isStrictLocalLlm)) {
    return {
      text: null,
      via: cliAuthRequired ? "cli-auth-required" : "bridge",
      authRequired: cliAuthRequired,
      errorDetail: cliErrorDetail,
    };
  }

  try {
    const cleanBase = effectiveUrl.replace(/\/+$/, "");
    const useCustomApiUrl = engine === "api" && Boolean(overrideApi?.baseUrl?.trim());

    // Anthropic Messages API format (strict hostname check)
    if (hostLc === "api.anthropic.com" || (!useCustomApiUrl && matchedSource?.id === "anthropic")) {
      const endpoint = cleanBase.endsWith("/messages") ? cleanBase : `${cleanBase}/messages`;
      const resp = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": effectiveKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: effectiveModel || "claude-sonnet-4-5",
          max_tokens: 1024,
          system: "你是 FCOS 金融资产投资分析系统的首席智能体，请简洁专业回答。",
          messages: [{ role: "user", content: prompt }],
        }),
        signal: AbortSignal.timeout(15000),
      });
      if (resp.ok) {
        const data = await resp.json();
        const txt = data?.content?.[0]?.text;
        if (txt) return { text: txt, via: matchedSource?.name || "Anthropic Vault API" };
      }
      return { text: null, via: "bridge" };
    }

    // Google Gemini REST format (strict hostname check; send key via x-goog-api-key header)
    if (hostLc === "generativelanguage.googleapis.com" || (!useCustomApiUrl && matchedSource?.id === "gemini")) {
      const modelId = effectiveModel || "gemini-2.5-flash";
      const endpoint = `${cleanBase}/models/${encodeURIComponent(modelId)}:generateContent`;
      const resp = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": effectiveKey,
        },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
        }),
        signal: AbortSignal.timeout(15000),
      });
      if (resp.ok) {
        const data = await resp.json();
        const txt = data?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (txt) return { text: txt, via: matchedSource?.name || "Gemini Vault API" };
      }
      return { text: null, via: "bridge" };
    }

    // Default OpenAI / Ollama / Compatible Chat Completions endpoint
    const endpoint = cleanBase.endsWith("/chat/completions")
      ? cleanBase
      : `${cleanBase}/chat/completions`;
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (effectiveKey) headers["Authorization"] = `Bearer ${effectiveKey}`;
    const resp = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: effectiveModel || "gpt-4o-mini",
        messages: [
          {
            role: "system",
            content: "你是 FCOS 金融资产投资分析系统的首席智能体指挥官，请简洁专业地回答。",
          },
          { role: "user", content: prompt },
        ],
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (resp.ok) {
      const data = await resp.json();
      const txt = data?.choices?.[0]?.message?.content;
      if (txt) return { text: txt, via: matchedSource?.name || "Vault LLM API" };
    }
  } catch {
    // ignore network failure and return bridge fallback
  }

  return {
    text: null,
    via: cliAuthRequired ? "cli-auth-required" : "bridge",
    authRequired: cliAuthRequired,
    errorDetail: cliErrorDetail,
  };
}
