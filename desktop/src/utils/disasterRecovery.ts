/**
 * FCOS × QTS 统一内嵌数据中心、跨设备无凭据迁移与可选第三方容灾（Obsidian / Notion）桥接层。
 *
 * 硬安全边界：
 * - Notion Integration Token 仅存 Windows DPAPI / 本机加密保险库（key: `notion_dr_token`），
 *   绝不写入 localStorage、绝不进入跨设备迁移包、绝不输出至日志；
 * - 迁移包严禁携带任何 API Key / Token / 券商凭据，换设备后统一重新录入；
 * - 第三方容灾默认关闭，配置向导前置校验已连接可用 AI 终端。
 */

import { loadDataSources } from "../data/dataSources";
import { BriefingEntry } from "../data/fcosData";
import {
  CliDetectResult,
  detectCliEngines,
  getCachedCliStatus,
  SUB_CUSTOM_API_KEY_MARKER,
} from "./cliStatus";
import {
  dispatchAgentPrompt,
  getActiveSubscriptionEngine,
  SubscriptionEngineId,
} from "./llmDispatcher";
import { fetchQtsRecentOrders } from "./qtsBridge";
import { vaultDeleteSecret, vaultGetSecret, vaultSetSecret } from "./secretCrypto";
import { loadSharedAiThread, mergeRehydratedAiTurns, SharedAiTurn } from "./sharedAiSession";
import {
  applyWorkspaceSnapshotBundle,
  buildWorkspaceSnapshotBundle,
  WorkspaceSnapshotBundle,
} from "./workspaceSnapshot";

export type DrProviderChoice = "none" | "obsidian" | "notion" | "both";

export interface DrLocalConfig {
  enabled: boolean;
  provider: DrProviderChoice;
  obsidianVaultDir: string;
  notionParentPageInput: string;
  notionDatabaseIds: Record<string, string>;
  autoSyncEnabled: boolean;
  obsidianVerified: boolean;
  notionVerified: boolean;
  lastSyncAt: string;
}

export interface DataCenterInfo {
  ok: boolean;
  data_root: string;
  db_backend: string;
  fcos_core_sqlite_exists: boolean;
  fcos_core_sqlite_bytes: number;
  ai_turns_persisted: number;
  qts_dbs_found: string[];
  bridge_outbox_files: number;
  default_obsidian_dr_dir: string;
  upgrade_isolated: boolean;
}

export interface NativeMigrationResult {
  ok: boolean;
  bundle_path: string;
  bundle_bytes: number;
  files_included: number;
  ai_turns_included: number;
  qts_dbs_included: number;
  bridge_files_included: number;
  credentials_excluded: boolean;
  workspace_snapshot_json: string;
  message: string;
  error: string;
}

export interface DrObsidianNativeResult {
  ok: boolean;
  vault_dir: string;
  files_written: number;
  total_md_files: number;
  detail: string;
  error: string;
}

export interface NotionProvisionNativeResult {
  ok: boolean;
  parent_page_id: string;
  database_ids: Record<string, string>;
  detail: string;
  error: string;
}

export interface NotionSyncNativeResult {
  ok: boolean;
  pages_created: number;
  pages_skipped: number;
  detail: string;
  error: string;
}

export interface DrCollectionSchemaItem {
  key: string;
  displayName: string;
  obsidianFolder: string;
  notionDbTitle: string;
  fields: string[];
}

export interface AiTerminalReadinessInfo {
  connected: boolean;
  connectedEngines: string[];
  activeEngine: SubscriptionEngineId;
  summary: string;
}

export const DR_SCHEMA_BLUEPRINT: DrCollectionSchemaItem[] = [
  {
    key: "trades_executions",
    displayName: "交易与执行台账",
    obsidianFolder: "01_Trades_Executions",
    notionDbTitle: "FCOS_Trades_And_Executions",
    fields: [
      "RecordID",
      "Symbol",
      "Side",
      "Quantity",
      "Price",
      "Status",
      "AccountMode",
      "Strategy",
      "ExecutedAt",
      "Notes",
    ],
  },
  {
    key: "intel_sciie",
    displayName: "核验情报与 SCIIE 传导库",
    obsidianFolder: "02_Market_Intel_SCIIE",
    notionDbTitle: "FCOS_Intel_And_SCIIE",
    fields: [
      "EventID",
      "Title",
      "Tier",
      "Category",
      "Tickers",
      "Verified",
      "ObservedAt",
      "Summary",
    ],
  },
  {
    key: "predictions_reviews",
    displayName: "预测记录与结算复盘",
    obsidianFolder: "03_Predictions_Reviews",
    notionDbTitle: "FCOS_Predictions_And_Reviews",
    fields: [
      "PredictionKey",
      "Symbol",
      "Direction",
      "Probability",
      "HorizonDays",
      "Status",
      "HitStatus",
      "ObservedAt",
      "Thesis",
    ],
  },
  {
    key: "ai_terminal_logs",
    displayName: "AI 终端沟通与决策归档",
    obsidianFolder: "04_AI_Terminal_Logs",
    notionDbTitle: "FCOS_AI_Terminal_Logs",
    fields: [
      "TurnID",
      "SessionID",
      "Source",
      "Role",
      "Engine",
      "CreatedAt",
      "Actions",
      "Content",
    ],
  },
];

const DR_CONFIG_STORAGE_KEY = "fcos_dr_config_v1";
const NOTION_TOKEN_VAULT_KEY = "notion_dr_token";

async function tauriInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T | null> {
  const w = window as unknown as {
    __TAURI_INTERNALS__?: { invoke?: (c: string, a?: Record<string, unknown>) => Promise<T> };
  };
  if (typeof w.__TAURI_INTERNALS__?.invoke !== "function") return null;
  try {
    return await w.__TAURI_INTERNALS__.invoke(cmd, args);
  } catch {
    return null;
  }
}

export function loadDrConfig(): DrLocalConfig {
  const fallback: DrLocalConfig = {
    enabled: false,
    provider: "none",
    obsidianVaultDir: "",
    notionParentPageInput: "",
    notionDatabaseIds: {},
    autoSyncEnabled: false,
    obsidianVerified: false,
    notionVerified: false,
    lastSyncAt: "",
  };
  try {
    const raw = localStorage.getItem(DR_CONFIG_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<DrLocalConfig>;
    return {
      ...fallback,
      ...parsed,
      notionDatabaseIds:
        parsed.notionDatabaseIds && typeof parsed.notionDatabaseIds === "object"
          ? parsed.notionDatabaseIds
          : {},
    };
  } catch {
    return fallback;
  }
}

export interface DrDaemonStatus {
  active: boolean;
  provider: string;
  interval_secs: number;
  total_runs: number;
  last_sync_utc: string;
  last_summary: string;
  last_error: string;
}

export async function pickMigrationZipDialog(): Promise<string | null> {
  return await tauriInvoke<string | null>("pick_migration_zip_dialog");
}

export async function syncDrDaemonConfig(cfg: DrLocalConfig): Promise<DrDaemonStatus | null> {
  return await tauriInvoke<DrDaemonStatus>("dr_sync_config_set", {
    config: {
      enabled: cfg.enabled,
      auto_sync_enabled: cfg.autoSyncEnabled,
      provider: cfg.provider,
      obsidian_vault_dir: cfg.obsidianVaultDir,
      obsidian_verified: cfg.obsidianVerified,
      notion_verified: cfg.notionVerified,
      notion_database_ids: cfg.notionDatabaseIds,
      interval_secs: 900,
    },
  });
}

export async function getDrDaemonStatus(): Promise<DrDaemonStatus | null> {
  return await tauriInvoke<DrDaemonStatus>("dr_background_status");
}

export function saveDrConfig(cfg: DrLocalConfig): void {
  try {
    localStorage.setItem(DR_CONFIG_STORAGE_KEY, JSON.stringify(cfg));
  } catch {
    // ignore quota error
  }
  // 同步下发至 Rust 后台常驻容灾守护线程（免疫窗口最小化/托盘节流）
  void syncDrDaemonConfig(cfg);
}

export async function saveNotionDrToken(token: string): Promise<boolean> {
  const clean = token.trim();
  if (!clean) {
    await vaultDeleteSecret(NOTION_TOKEN_VAULT_KEY);
    return true;
  }
  const status = await vaultSetSecret(NOTION_TOKEN_VAULT_KEY, clean);
  return Boolean(status);
}

export async function loadNotionDrToken(): Promise<string> {
  const val = await vaultGetSecret(NOTION_TOKEN_VAULT_KEY);
  return (val ?? "").trim();
}

export async function getDataCenterInfo(): Promise<DataCenterInfo | null> {
  return await tauriInvoke<DataCenterInfo>("data_center_get_info");
}

export async function exportUnifiedMigrationBundle(
  outputPath?: string
): Promise<NativeMigrationResult | null> {
  const wsBundle = buildWorkspaceSnapshotBundle();
  return await tauriInvoke<NativeMigrationResult>("migration_export_bundle_native", {
    workspaceSnapshotJson: JSON.stringify(wsBundle, null, 2),
    outputPath: outputPath?.trim() || null,
  });
}

export interface PersistedAiTurnRecord {
  turn_id: string;
  session_id: string;
  source: string;
  role: string;
  engine: string;
  content: string;
  actions: string[];
  created_at_utc: string;
}

export async function rehydrateAiHistoryFromDisk(limit = 120): Promise<number> {
  const rows = await tauriInvoke<PersistedAiTurnRecord[]>("ai_log_load_history", { limit });
  if (!Array.isArray(rows) || rows.length === 0) return 0;
  const converted: SharedAiTurn[] = rows.map((r) => {
    const parsedTs = Date.parse(r.created_at_utc);
    const ts = Number.isFinite(parsedTs) ? parsedTs : Date.now();
    return {
      id: r.turn_id,
      source: r.source === "copilot" ? "copilot" : "cockpit",
      role: r.role === "user" ? "user" : "assistant",
      via: r.engine || undefined,
      text: r.content,
      actions: Array.isArray(r.actions) ? r.actions : undefined,
      time: new Date(ts).toTimeString().slice(0, 8),
      ts,
    };
  });
  return mergeRehydratedAiTurns(converted);
}

export async function importUnifiedMigrationBundle(
  bundlePath: string
): Promise<NativeMigrationResult | null> {
  const res = await tauriInvoke<NativeMigrationResult>("migration_import_bundle_native", {
    bundlePath: bundlePath.trim(),
  });
  if (res?.ok && res.workspace_snapshot_json) {
    try {
      const parsed = JSON.parse(res.workspace_snapshot_json) as WorkspaceSnapshotBundle;
      applyWorkspaceSnapshotBundle(parsed);
    } catch {
      // ignore malformed workspace snapshot
    }
  }
  if (res?.ok) {
    await rehydrateAiHistoryFromDisk(120);
  }
  return res;
}

export async function checkAiTerminalReadiness(forceRefresh = false): Promise<AiTerminalReadinessInfo> {
  let cli: CliDetectResult | null = getCachedCliStatus();
  if (!cli || forceRefresh) {
    cli = await detectCliEngines(forceRefresh);
  }
  const connected: string[] = [];
  if (cli?.agy_installed && cli.agy_logged_in) connected.push("Antigravity CLI");
  if (cli?.claude_installed && cli.claude_logged_in) connected.push("Claude Code CLI");
  if (cli?.codex_installed && cli.codex_logged_in) connected.push("Codex CLI");
  if (cli?.ollama_installed) connected.push("Ollama 本地终端");

  const hasSubApi = localStorage.getItem(SUB_CUSTOM_API_KEY_MARKER) === "1";
  const llmSources = loadDataSources().filter(
    (s) => s.category === "llm" && s.enabled && s.hasCredential
  );
  if (hasSubApi || llmSources.length > 0) {
    connected.push(llmSources[0]?.name || "已配置 LLM API 终端");
  }

  const activeEngine = getActiveSubscriptionEngine();
  return {
    connected: connected.length > 0,
    connectedEngines: connected,
    activeEngine,
    summary:
      connected.length > 0
        ? `已检测到可用 AI 终端：${connected.join(" / ")}`
        : "尚未检测到已登录的 AI 终端（Antigravity / Claude / Codex / Ollama 或 LLM API）",
  };
}

export async function collectDesktopDrSyncPayload(): Promise<Record<string, unknown>> {
  // 1. 优先从本机 QTS 只读接口 /v1/orders 实时拉取真实交易与执行订单（并更新缓存；离线时自动回退本地缓存）
  const trades: Array<Record<string, unknown>> = [];
  let sourceOrders: Array<Record<string, unknown>> = [];
  try {
    const liveRes = await fetchQtsRecentOrders(200);
    if (liveRes.ok && liveRes.orders.length > 0) {
      sourceOrders = liveRes.orders;
      try {
        localStorage.setItem("fcos_cached_qts_orders_v1", JSON.stringify(sourceOrders.slice(0, 200)));
      } catch {
        // ignore quota error
      }
    }
  } catch {
    // fallback to cached orders below
  }
  if (sourceOrders.length === 0) {
    try {
      const rawOrders = localStorage.getItem("fcos_cached_qts_orders_v1");
      if (rawOrders) {
        const parsed = JSON.parse(rawOrders);
        if (Array.isArray(parsed)) sourceOrders = parsed as Array<Record<string, unknown>>;
      }
    } catch {
      // ignore
    }
  }
  for (const o of sourceOrders.slice(0, 150)) {
    trades.push({
      record_id: String(o.intent_id ?? o.order_id ?? o.id ?? ""),
      symbol: String(o.symbol ?? ""),
      side: String(o.side ?? "BUY").toUpperCase(),
      quantity: String(o.filled_qty ?? o.quantity ?? o.qty ?? "0"),
      price: String(o.avg_fill_price ?? o.avg_price ?? o.limit_price ?? o.price ?? "0"),
      status: String(o.state ?? o.status ?? "FILLED"),
      account_mode: String(o.account_mode ?? o.mode ?? "PAPER"),
      strategy: String(o.strategy_id ?? o.strategy ?? "QTS"),
      executed_at: String(
        o.updated_at ?? o.submitted_at ?? o.created_at ?? o.executed_at ?? new Date().toISOString()
      ),
      notes: String(o.reason ?? o.notes ?? ""),
    });
  }

  // 2. 收集已核验与高优情报
  const intel: Array<Record<string, unknown>> = [];
  try {
    const rawB =
      localStorage.getItem("fcos_briefings_v2") ?? localStorage.getItem("fcos_intel_briefings_v1");
    const parsedB = rawB ? (JSON.parse(rawB) as BriefingEntry[]) : [];
    if (Array.isArray(parsedB)) {
      for (const b of parsedB.slice(0, 80)) {
        intel.push({
          event_id: String(b.id ?? ""),
          title: String(b.title ?? ""),
          tier: String(b.tier ?? "S2"),
          category: String(b.intelCategory ?? "产业链"),
          tickers: Array.isArray(b.tickers) ? b.tickers : [],
          verified: Boolean(b.verified),
          observed_at: b.timestamp ? new Date(b.timestamp).toISOString() : new Date().toISOString(),
          summary: String(b.summary ?? ""),
        });
      }
    }
  } catch {
    // ignore
  }

  // 3. 收集预测与复盘日志
  const predictions: Array<Record<string, unknown>> = [];
  try {
    const rawJ = localStorage.getItem("fcos_daily_market_journal_v1");
    const parsedJ = rawJ ? (JSON.parse(rawJ) as Array<Record<string, unknown>>) : [];
    if (Array.isArray(parsedJ)) {
      for (const j of parsedJ.slice(0, 120)) {
        const ticker = String(j.tickers ?? "SPY").split(/[,\s]+/)[0] || "SPY";
        predictions.push({
          prediction_key: String(j.id ?? `journal_${predictions.length}`),
          symbol: ticker,
          direction: String(j.direction ?? "up"),
          probability: Number(j.probability ?? 0.65),
          horizon_days: Number(j.horizonDays ?? 1),
          status: String(j.hitStatus ?? "pending") === "pending" ? "active" : "settled",
          hit_status: String(j.hitStatus ?? "pending"),
          observed_at: String(j.date ?? new Date().toISOString().slice(0, 10)),
          thesis: String(j.prediction ?? j.analysis ?? ""),
          review_note: String(j.reviewSummary ?? j.lessonNote ?? ""),
        });
      }
    }
  } catch {
    // ignore
  }

  // 4. 收集近期共享 AI 终端对话（Rust 端还会自动合并 conversations.jsonl 里的全量历史）
  const aiTurns = loadSharedAiThread(100).map((t) => ({
    turn_id: t.id,
    session_id: "desktop_unified",
    source: t.source,
    role: t.role,
    engine: t.via ?? "",
    content: t.text,
    actions: t.actions ?? [],
    created_at_utc: new Date(t.ts).toISOString(),
  }));

  return { trades, intel, predictions, ai_turns: aiTurns };
}

export async function initAndTestObsidianDr(
  vaultDir?: string
): Promise<DrObsidianNativeResult | null> {
  return await tauriInvoke<DrObsidianNativeResult>("dr_obsidian_init_and_test", {
    vaultDir: vaultDir?.trim() || null,
  });
}

export async function syncObsidianDrFull(
  vaultDir?: string
): Promise<DrObsidianNativeResult | null> {
  const payload = await collectDesktopDrSyncPayload();
  return await tauriInvoke<DrObsidianNativeResult>("dr_obsidian_sync_full", {
    vaultDir: vaultDir?.trim() || null,
    payload,
  });
}

export async function provisionNotionDrDatabases(
  notionToken: string,
  parentPageInput: string
): Promise<NotionProvisionNativeResult | null> {
  const cleanTok = notionToken.trim();
  return await tauriInvoke<NotionProvisionNativeResult>("dr_notion_provision_databases", {
    notionToken: !cleanTok || cleanTok.includes("•") ? null : cleanTok,
    parentPageInput: parentPageInput.trim(),
  });
}

export async function selftestNotionDr(
  notionToken: string,
  parentPageInput: string,
  databaseIds: Record<string, string>
): Promise<NotionSyncNativeResult | null> {
  const cleanTok = notionToken.trim();
  return await tauriInvoke<NotionSyncNativeResult>("dr_notion_selftest", {
    notionToken: !cleanTok || cleanTok.includes("•") ? null : cleanTok,
    parentPageInput: parentPageInput.trim(),
    databaseIds,
  });
}

export async function syncNotionDrIncremental(
  notionToken: string,
  databaseIds: Record<string, string>
): Promise<NotionSyncNativeResult | null> {
  const cleanTok = notionToken.trim();
  const payload = await collectDesktopDrSyncPayload();
  return await tauriInvoke<NotionSyncNativeResult>("dr_notion_sync_incremental", {
    notionToken: !cleanTok || cleanTok.includes("•") ? null : cleanTok,
    databaseIds,
    payload,
  });
}

let _autoDrInFlight = false;

/** 后台静默增量容灾调度：仅在用户显式启用且验真通过并达到最小间隔时触发。 */
export async function runAutoIncrementalDrSyncIfDue(
  minIntervalMs = 15 * 60 * 1000
): Promise<{ ran: boolean; summary?: string }> {
  if (_autoDrInFlight) return { ran: false };
  const cfg = loadDrConfig();
  if (!cfg.enabled || !cfg.autoSyncEnabled || cfg.provider === "none") {
    return { ran: false };
  }
  const lastMs = cfg.lastSyncAt ? Date.parse(cfg.lastSyncAt) : 0;
  if (Number.isFinite(lastMs) && lastMs > 0 && Date.now() - lastMs < minIntervalMs) {
    return { ran: false };
  }
  const wantObsidian = (cfg.provider === "obsidian" || cfg.provider === "both") && cfg.obsidianVerified;
  const wantNotion =
    (cfg.provider === "notion" || cfg.provider === "both") &&
    cfg.notionVerified &&
    Object.keys(cfg.notionDatabaseIds).length > 0;
  if (!wantObsidian && !wantNotion) {
    return { ran: false };
  }

  _autoDrInFlight = true;
  try {
    const notes: string[] = [];
    if (wantObsidian) {
      const ob = await syncObsidianDrFull(cfg.obsidianVaultDir);
      if (ob?.ok) notes.push(ob.detail);
    }
    if (wantNotion) {
      const tokHint = await loadNotionDrToken();
      if (tokHint) {
        // 传空字符串由 Rust 直接从本机 DPAPI 保险库读取明文 Token，绝不经前端回传掩码
        const nt = await syncNotionDrIncremental("", cfg.notionDatabaseIds);
        if (nt?.ok) notes.push(nt.detail);
      }
    }
    if (notes.length > 0) {
      saveDrConfig({ ...cfg, lastSyncAt: new Date().toISOString() });
      return { ran: true, summary: notes.join("；") };
    }
    return { ran: false };
  } finally {
    _autoDrInFlight = false;
  }
}

export async function askAiWizardAssistant(params: {
  provider: DrProviderChoice;
  step: number;
  lastError?: string;
  obsidianDir?: string;
  hasNotionToken?: boolean;
  hasNotionParent?: boolean;
}): Promise<{ ok: boolean; advice: string; via: string }> {
  const engine = getActiveSubscriptionEngine();
  const prompt = [
    "你是 FCOS 金融投研与量化执行系统的第三方容灾配置引导专家。",
    `用户当前正在配置第三方容灾引擎：${params.provider}，处于向导第 ${params.step} 步。`,
    params.obsidianDir ? `Obsidian 目标路径：${params.obsidianDir}` : "",
    params.provider === "notion" || params.provider === "both"
      ? `Notion 状态：Token已录入=${params.hasNotionToken ? "是" : "否"}，父页面已填写=${params.hasNotionParent ? "是" : "否"}`
      : "",
    params.lastError ? `最近一次系统校验报错：${params.lastError}` : "",
    "请用简洁的中文分点给出 3-4 条立即可执行的下一步操作与数据结构提醒（强调绝不把任何 API Key 或券商凭据放进容灾库）。",
  ]
    .filter(Boolean)
    .join("\n");

  const res = await dispatchAgentPrompt(engine, prompt);
  if (res.text) {
    return { ok: true, advice: res.text, via: res.via };
  }
  return {
    ok: false,
    advice:
      res.errorDetail ||
      "AI 终端暂时未响应，请确认已在「订阅智能体」中完成登录或有效 LLM API 配置。",
    via: res.via,
  };
}

// ============================================================================
// 密码保护一键数据清零（对接 Rust DPAPI 盐值哈希 + 防爆破锁定）
// ============================================================================

export interface ResetPasswordStatus {
  configured: boolean;
  failed_attempts: number;
  locked_remaining_secs: number;
}

export interface ResetActionResult {
  ok: boolean;
  message: string;
  error: string;
  locked_remaining_secs: number;
}

export interface FactoryResetResult {
  ok: boolean;
  backup_path: string;
  files_deleted: number;
  credentials_cleared: number;
  message: string;
  error: string;
  locked_remaining_secs: number;
}

export async function getResetPasswordStatus(): Promise<ResetPasswordStatus> {
  const res = await tauriInvoke<ResetPasswordStatus>("reset_password_status");
  if (res) return res;
  return {
    configured: false,
    failed_attempts: 0,
    locked_remaining_secs: 0,
  };
}

export async function setResetPassword(
  newPassword: string,
  currentPassword?: string
): Promise<ResetActionResult> {
  const res = await tauriInvoke<ResetActionResult>("reset_password_set", {
    currentPassword: currentPassword?.trim() ? currentPassword.trim() : null,
    newPassword: newPassword.trim(),
  });
  if (res) return res;
  return {
    ok: false,
    message: "",
    error: "仅桌面端 Tauri 运行时支持写入 DPAPI 清零保护密码",
    locked_remaining_secs: 0,
  };
}

export async function executeFactoryResetAllData(params: {
  password: string;
  includeCredentials: boolean;
  exportBackupFirst: boolean;
}): Promise<FactoryResetResult> {
  const snapshotJson = params.exportBackupFirst
    ? JSON.stringify(buildWorkspaceSnapshotBundle())
    : null;
  const res = await tauriInvoke<FactoryResetResult>("factory_reset_all_data", {
    password: params.password.trim(),
    includeCredentials: params.includeCredentials,
    exportBackupFirst: params.exportBackupFirst,
    workspaceSnapshotJson: snapshotJson,
  });
  if (res) return res;
  return {
    ok: false,
    backup_path: "",
    files_deleted: 0,
    credentials_cleared: 0,
    message: "",
    error: "仅桌面端 Tauri 运行时支持执行底层数据清零",
    locked_remaining_secs: 0,
  };
}

export function clearBrowserStorageForReset(includeCredentials: boolean): void {
  const preserve = includeCredentials
    ? new Set<string>()
    : new Set<string>(["fcos_theme", "fcos_lang", "fcos_font_size"]);
  try {
    const saved: Array<[string, string]> = [];
    for (const key of preserve) {
      const val = localStorage.getItem(key);
      if (val !== null) saved.push([key, val]);
    }
    localStorage.clear();
    for (const [k, v] of saved) {
      localStorage.setItem(k, v);
    }
  } catch {
    // ignore storage errors
  }
  try {
    sessionStorage.clear();
  } catch {
    // ignore storage errors
  }
}
