import { SubscriptionEngineId } from "./llmDispatcher";
import { loadDataSources } from "../data/dataSources";

export interface CliDetectResult {
  claude_installed: boolean;
  claude_logged_in: boolean;
  claude_version: string;
  codex_installed: boolean;
  codex_logged_in: boolean;
  codex_version: string;
  agy_installed: boolean;
  agy_logged_in: boolean;
  agy_version: string;
  ollama_installed: boolean;
  ollama_version: string;
}

export interface CliActionResult {
  ok: boolean;
  output: string;
  used_cli?: boolean;
  auth_required?: boolean;
}

export type CliEngineId = "agy" | "claude" | "codex";

export type EngineReadinessState = "ready" | "not_logged_in" | "not_installed" | "unknown";

export interface EngineReadiness {
  state: EngineReadinessState;
  label: string;
  detail: string;
  canInstall: boolean;
  canLogin: boolean;
  loginBtnLabel: string;
}

export const SUB_CUSTOM_API_KEY_MARKER = "fcos_sub_custom_api_key_set";
const CLI_SYNC_EVENT = "fcos-cli-status-sync";
const CLI_AUTH_DONE_EVENT = "fcos-cli-auth-completed";

let cachedStatus: CliDetectResult | null = null;
let probeAttempted = false;
let inflightDetect: Promise<CliDetectResult | null> | null = null;
let oauthPollTimer: number | null = null;
let oauthPollSeq = 0;

async function tauriInvokeSafe<T>(
  cmd: string,
  args?: Record<string, unknown>
): Promise<{ ok: true; data: T } | { ok: false; error: string }> {
  const w = window as unknown as {
    __TAURI_INTERNALS__?: { invoke: (c: string, a?: Record<string, unknown>) => Promise<T> };
  };
  if (!w.__TAURI_INTERNALS__?.invoke) {
    return { ok: false, error: "当前不在桌面端环境，无法调用本机 CLI" };
  }
  try {
    const data = await w.__TAURI_INTERNALS__.invoke(cmd, args);
    return { ok: true, data };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function isTauriDesktop(): boolean {
  return Boolean(
    (window as unknown as { __TAURI_INTERNALS__?: { invoke?: unknown } }).__TAURI_INTERNALS__?.invoke
  );
}

export function getCachedCliStatus(): CliDetectResult | null {
  return cachedStatus;
}

export function hasCliProbeAttempted(): boolean {
  return probeAttempted;
}

function broadcastStatus(next: CliDetectResult | null): void {
  cachedStatus = next;
  probeAttempted = true;
  window.dispatchEvent(new CustomEvent(CLI_SYNC_EVENT, { detail: next }));
}

export function subscribeCliStatus(cb: (status: CliDetectResult | null) => void): () => void {
  const handler = (ev: Event) => {
    const detail = (ev as CustomEvent<CliDetectResult | null>).detail;
    cb(detail !== undefined ? detail : cachedStatus);
  };
  window.addEventListener(CLI_SYNC_EVENT, handler);
  return () => window.removeEventListener(CLI_SYNC_EVENT, handler);
}

export function subscribeCliAuthCompleted(
  cb: (engine: CliEngineId, status: CliDetectResult) => void
): () => void {
  const handler = (ev: Event) => {
    const detail = (ev as CustomEvent<{ engine: CliEngineId; status: CliDetectResult }>).detail;
    if (detail?.engine && detail?.status) cb(detail.engine, detail.status);
  };
  window.addEventListener(CLI_AUTH_DONE_EVENT, handler);
  return () => window.removeEventListener(CLI_AUTH_DONE_EVENT, handler);
}

export async function detectCliEngines(force = false): Promise<CliDetectResult | null> {
  if (!force && cachedStatus) return cachedStatus;
  if (!force && inflightDetect) return inflightDetect;

  const job = (async () => {
    const res = await tauriInvokeSafe<CliDetectResult>("detect_cli_engines");
    if (res.ok && res.data) {
      broadcastStatus(res.data);
      return res.data;
    }
    broadcastStatus(cachedStatus);
    return cachedStatus;
  })();

  inflightDetect = job;
  try {
    return await job;
  } finally {
    if (inflightDetect === job) {
      inflightDetect = null;
    }
  }
}

export function isCliEngineLoggedIn(engine: CliEngineId, status: CliDetectResult | null): boolean {
  if (!status) return false;
  if (engine === "agy") return status.agy_installed && status.agy_logged_in;
  if (engine === "claude") return status.claude_installed && status.claude_logged_in;
  if (engine === "codex") return status.codex_installed && status.codex_logged_in;
  return false;
}

export function findFirstReadyCliEngine(status: CliDetectResult | null): CliEngineId | null {
  if (!status) return null;
  const order: CliEngineId[] = ["agy", "claude", "codex"];
  for (const eng of order) {
    if (isCliEngineLoggedIn(eng, status)) return eng;
  }
  return null;
}

export function getEngineReadiness(
  engine: SubscriptionEngineId,
  status: CliDetectResult | null
): EngineReadiness {
  if (engine === "api") {
    const sources = loadDataSources();
    const hasLlmKey = sources.some((s) => s.enabled && s.category === "llm" && s.hasCredential);
    const hasCustomKey = localStorage.getItem(SUB_CUSTOM_API_KEY_MARKER) === "1";
    const customUrl = (localStorage.getItem("fcos_sub_api_url") || "").trim();
    const isLocalOllama =
      (customUrl.includes("11434") || customUrl.includes("1234")) && Boolean(status?.ollama_installed);
    if (hasCustomKey || hasLlmKey || isLocalOllama) {
      return {
        state: "ready",
        label: "API / 本地模型就绪",
        detail: hasCustomKey
          ? "已加密保存自定义 API Key"
          : hasLlmKey
          ? "已配置加密云端 API Key"
          : "本地 Ollama 接口在线",
        canInstall: false,
        canLogin: false,
        loginBtnLabel: "配Key",
      };
    }
    return {
      state: "not_logged_in",
      label: "API Key 待配置",
      detail: "点击配置 API Key 或启用本地 Ollama 接口（无需终端）",
      canInstall: false,
      canLogin: false,
      loginBtnLabel: "配Key",
    };
  }

  if (!status) {
    if (probeAttempted && !isTauriDesktop()) {
      return {
        state: "not_installed",
        label: "仅桌面端可用",
        detail: "浏览器预览模式无法调用本机 CLI，请使用 FCOS.exe 或配置 API Key",
        canInstall: false,
        canLogin: false,
        loginBtnLabel: "浏览器登录",
      };
    }
    if (probeAttempted) {
      return {
        state: "unknown",
        label: "探测超时",
        detail: "本机 CLI 探测未返回，请点击「刷新状态」重试",
        canInstall: false,
        canLogin: false,
        loginBtnLabel: "刷新重试",
      };
    }
    return {
      state: "unknown",
      label: "检测中...",
      detail: "正在后台静默探测本机 CLI 安装与登录态",
      canInstall: false,
      canLogin: false,
      loginBtnLabel: "检测中",
    };
  }

  if (engine === "agy") {
    if (!status.agy_installed) {
      return {
        state: "not_installed",
        label: "未安装",
        detail: "点击「一键静默安装」在后台安装 Antigravity CLI（免终端）",
        canInstall: true,
        canLogin: false,
        loginBtnLabel: "一键安装",
      };
    }
    if (!status.agy_logged_in) {
      return {
        state: "not_logged_in",
        label: "尚未登录",
        detail: `已安装 v${status.agy_version}，尚未检测到 Antigravity 订阅授权（点击拉起 Antigravity 客户端登录）`,
        canInstall: false,
        canLogin: true,
        loginBtnLabel: "打开 Antigravity 授权",
      };
    }
    return {
      state: "ready",
      label: "已登录 · 后台托管",
      detail: `v${status.agy_version} · 自动复用 Antigravity 订阅授权`,
      canInstall: false,
      canLogin: false,
      loginBtnLabel: "✓ 后台托管",
    };
  }

  if (engine === "claude") {
    if (!status.claude_installed) {
      return {
        state: "not_installed",
        label: "未安装",
        detail: "点击「一键静默安装」在后台安装 Claude Code CLI（免终端）",
        canInstall: true,
        canLogin: false,
        loginBtnLabel: "一键安装",
      };
    }
    if (!status.claude_logged_in) {
      return {
        state: "not_logged_in",
        label: "尚未登录",
        detail: `已安装 ${status.claude_version}，尚未完成浏览器 OAuth 账号授权`,
        canInstall: false,
        canLogin: true,
        loginBtnLabel: "浏览器 OAuth 登录",
      };
    }
    return {
      state: "ready",
      label: "已登录 · 后台托管",
      detail: `${status.claude_version} · 后台静默沙箱就绪`,
      canInstall: false,
      canLogin: false,
      loginBtnLabel: "✓ 后台托管",
    };
  }

  // codex
  if (!status.codex_installed) {
    return {
      state: "not_installed",
      label: "未安装",
      detail: "点击「一键静默安装」在后台安装 OpenAI Codex CLI（免终端）",
      canInstall: true,
      canLogin: false,
      loginBtnLabel: "一键安装",
    };
  }
  if (!status.codex_logged_in) {
    return {
      state: "not_logged_in",
      label: "尚未登录",
      detail: `已安装 ${status.codex_version}，尚未完成浏览器 OAuth 账号授权`,
      canInstall: false,
      canLogin: true,
      loginBtnLabel: "浏览器 OAuth 登录",
    };
  }
  return {
    state: "ready",
    label: "已登录 · 后台托管",
    detail: `${status.codex_version} · 后台静默沙箱就绪`,
    canInstall: false,
    canLogin: false,
    loginBtnLabel: "✓ 后台托管",
  };
}

export function stopOAuthLoginPolling(): void {
  oauthPollSeq += 1;
  if (oauthPollTimer !== null) {
    window.clearTimeout(oauthPollTimer);
    oauthPollTimer = null;
  }
}

export async function launchCliOAuthLogin(engine: CliEngineId): Promise<CliActionResult> {
  const invoked = await tauriInvokeSafe<CliActionResult>("launch_cli_login", { engine });
  if (!invoked.ok) {
    return {
      ok: false,
      output: invoked.error,
      used_cli: false,
      auth_required: true,
    };
  }
  const res = invoked.data;

  // 若后端已确认直接就绪，立即同步最新状态并返回（不再冗余卡顿 10 秒）
  if (res.ok && !res.auth_required) {
    void detectCliEngines(true).then((fresh) => {
      if (fresh && isCliEngineLoggedIn(engine, fresh)) {
        window.dispatchEvent(
          new CustomEvent(CLI_AUTH_DONE_EVENT, { detail: { engine, status: fresh } })
        );
      }
    });
    return res;
  }

  // 已拉起 Antigravity 桌面端或浏览器 OAuth：立即返回文案给 UI，并在后台串行轮询状态（每次完成后间隔 4 秒，最多 15 次）
  if (res.ok && res.auth_required) {
    stopOAuthLoginPolling();
    const mySeq = oauthPollSeq;
    let ticks = 0;
    const scheduleNext = () => {
      if (mySeq !== oauthPollSeq) return;
      oauthPollTimer = window.setTimeout(async () => {
        oauthPollTimer = null;
        if (mySeq !== oauthPollSeq) return;
        ticks += 1;
        if (ticks > 15) {
          stopOAuthLoginPolling();
          return;
        }
        try {
          const polled = inflightDetect ? await inflightDetect : await detectCliEngines(true);
          if (mySeq !== oauthPollSeq) return;
          if (polled && isCliEngineLoggedIn(engine, polled)) {
            stopOAuthLoginPolling();
            window.dispatchEvent(
              new CustomEvent(CLI_AUTH_DONE_EVENT, { detail: { engine, status: polled } })
            );
            return;
          }
        } catch {
          // ignore transient probe errors
        }
        if (mySeq === oauthPollSeq && ticks < 15) {
          scheduleNext();
        }
      }, 4000);
    };
    scheduleNext();
  }

  return res;
}

export interface CliModelOption {
  id: string;
  label: string;
}

export async function fetchCliModels(engine: CliEngineId): Promise<CliModelOption[] | null> {
  const invoked = await tauriInvokeSafe<CliModelOption[]>("list_cli_models", { engine });
  if (!invoked.ok || !Array.isArray(invoked.data) || invoked.data.length === 0) {
    return null;
  }
  return invoked.data;
}

export async function installCliEngine(engine: CliEngineId): Promise<CliActionResult> {
  const invoked = await tauriInvokeSafe<CliActionResult>("install_cli_engine", { engine });
  if (!invoked.ok) {
    return {
      ok: false,
      output: invoked.error,
      used_cli: false,
      auth_required: false,
    };
  }
  await detectCliEngines(true);
  return invoked.data;
}
