import { useEffect, useRef, useState } from "react";
import {
  Shield,
  KeyRound,
  CheckCircle2,
  Save,
  Sliders,
  Languages,
  Type,
  SunMoon,
  Lock,
  Eye,
  EyeOff,
  Trash2,
  Plus,
  Edit3,
  X,
  Database,
  Power,
  RefreshCw,
  ArrowUpRight,
  Download,
  Upload,
  HardDrive,
  Bell,
} from "lucide-react";
import {
  applyWorkspaceSnapshotBundle,
  downloadWorkspaceSnapshotFile,
  loadDiskWorkspaceSnapshot,
  mirrorWorkspaceSnapshotToDisk,
  WorkspaceSnapshotBundle,
} from "../utils/workspaceSnapshot";
import {
  BridgeStatusInfo,
  getAutonomousDaemonStatus,
  getCloseToTrayPref,
  getMarketCatalog,
  getMarketSyncConfig,
  getPaperAutostart,
  getQtsPaperStackStatus,
  getWebhookConfig,
  getWindowsAutostart,
  MarketCatalogInfo,
  MarketSyncConfigInfo,
  PaperStackStatusInfo,
  restartManagedQtsApid,
  RustAutonomousDaemonStatus,
  saveWebhookConfig,
  sendFcosWebhookAlert,
  setCloseToTrayPref,
  setPaperAutostart,
  setWindowsAutostart,
  startQtsPaperStack,
  stopQtsPaperStack,
  triggerRustIntelCycle,
  WebhookConfigView,
} from "../utils/qtsBridge";
import { formatEtToBeijingHint } from "../utils/marketChatCommands";
import {
  AppLanguage,
  FontSizeMode,
  ThemeMode,
  UIStrings,
  pickLang,
} from "../i18n/translations";
import {
  DataSourceCategory,
  DataSourceConfig,
  getCategoryLabel,
  loadDataSources,
  saveDataSources,
} from "../data/dataSources";
import {
  decryptSecret,
  maskSecret,
  vaultDeleteSecret,
  vaultGetInfo,
  vaultGetSecret,
  vaultSetSecret,
  VaultStatusInfo,
} from "../utils/secretCrypto";
import { recordEditLog } from "../utils/editHistory";
import { DataMigrationAndDrPanel } from "../components/DataMigrationAndDrPanel";

interface GovernanceVaultViewProps {
  language: AppLanguage;
  onChangeLanguage: (lang: AppLanguage) => void;
  fontSize: FontSizeMode;
  onChangeFontSize: (size: FontSizeMode) => void;
  themeMode: ThemeMode;
  onChangeThemeMode: (mode: ThemeMode) => void;
  strings: UIStrings["settings"];
  bridgeStatus?: BridgeStatusInfo;
  qtsMode?: string;
  qtsAccountMasked?: string | null;
  startingApid?: boolean;
  onStartApid?: (forceReissue: boolean) => void;
  onRefreshBridge?: () => void;
  onEnableAutopilot?: () => void;
  onJumpQts?: (page: string) => void;
  onJumpAiHub?: () => void;
  onToast: (msg: string) => void;
}

const LEGACY_API_KEY_STORAGE = "fcos_encrypted_api_keys_v1";

export function GovernanceVaultView({
  language,
  onChangeLanguage,
  fontSize,
  onChangeFontSize,
  themeMode,
  onChangeThemeMode,
  strings,
  bridgeStatus,
  qtsMode,
  qtsAccountMasked,
  startingApid = false,
  onStartApid,
  onRefreshBridge,
  onEnableAutopilot,
  onJumpQts,
  onJumpAiHub,
  onToast,
}: GovernanceVaultViewProps) {
  const [autostartEnabled, setAutostartEnabled] = useState(false);
  const [activeSection, setActiveSection] = useState<"runtime" | "vault" | "prefs_data">("runtime");
  const [autostartBusy, setAutostartBusy] = useState(false);
  const [closeToTray, setCloseToTray] = useState(true);
  const [paperStack, setPaperStack] = useState<PaperStackStatusInfo>({
    running: false,
    tradingd_managed: false,
    workerd_managed: false,
    guardd_managed: false,
    account_hint: "",
    message: "",
  });
  const [paperAcctInput, setPaperAcctInput] = useState("");
  const [paperBusy, setPaperBusy] = useState(false);
  const [paperAutostart, setPaperAutostartState] = useState(true);
  const [rustDaemonStatus, setRustDaemonStatus] = useState<RustAutonomousDaemonStatus | null>(null);
  const [rustScanBusy, setRustScanBusy] = useState(false);
  const [restartingApid, setRestartingApid] = useState(false);
  const [zeroTouchBusy, setZeroTouchBusy] = useState(false);
  const [webhookCfg, setWebhookCfg] = useState<WebhookConfigView>({
    enabled: false,
    provider: "feishu",
    telegram_chat_id: "",
    has_url: false,
    masked_url: "",
    notify_halt: true,
    notify_0dte_lockout: true,
    notify_daily_review: true,
    notify_weekly_review: true,
    notify_premarket_selfheal: true,
  });
  const [webhookUrlInput, setWebhookUrlInput] = useState("");
  const [webhookBusy, setWebhookBusy] = useState(false);
  const [webhookTesting, setWebhookTesting] = useState(false);
  const [showVaultGuardModal, setShowVaultGuardModal] = useState(false);

  useEffect(() => {
    void getWebhookConfig().then((cfg) => setWebhookCfg(cfg));
  }, []);

  const handleSaveWebhook = async (clearUrl = false) => {
    if (webhookBusy) return;
    setWebhookBusy(true);
    try {
      const res = await saveWebhookConfig({
        enabled: clearUrl ? false : webhookCfg.enabled,
        provider: webhookCfg.provider,
        webhook_url: clearUrl ? null : webhookUrlInput.trim() || null,
        clear_url: clearUrl,
        telegram_chat_id: webhookCfg.telegram_chat_id,
        notify_halt: webhookCfg.notify_halt,
        notify_0dte_lockout: webhookCfg.notify_0dte_lockout,
        notify_daily_review: webhookCfg.notify_daily_review,
        notify_weekly_review: webhookCfg.notify_weekly_review,
        notify_premarket_selfheal: webhookCfg.notify_premarket_selfheal,
      });
      if (res.ok) {
        setWebhookCfg(res.data);
        setWebhookUrlInput("");
        recordEditLog("主动告警 Webhook", clearUrl ? "已清除 DPAPI 加密 Webhook URL" : `已更新推送渠道 (${res.data.provider})`);
        onToast(
          clearUrl
            ? pickLang(language, "已清除加密 Webhook URL", "Cleared encrypted Webhook URL")
            : pickLang(language, "Webhook 配置已加密存入 Windows DPAPI 保险库", "Webhook config saved to DPAPI vault")
        );
      } else {
        onToast(pickLang(language, `保存失败：${res.error}`, `Save failed: ${res.error}`));
      }
    } finally {
      setWebhookBusy(false);
    }
  };

  const handleTestWebhook = async () => {
    if (webhookTesting) return;
    setWebhookTesting(true);
    try {
      const res = await sendFcosWebhookAlert(
        "test",
        "连通性测试推送",
        "这是一条来自 FCOS × QTS 桌面端的 DPAPI 加密测试战报：反 SSRF 公网 HTTPS 校验与通道投递正常。",
        true
      );
      onToast(res.ok ? pickLang(language, `测试推送成功：${res.message}`, `Webhook OK: ${res.message}`) : pickLang(language, `测试推送失败：${res.message}`, `Webhook failed: ${res.message}`));
    } finally {
      setWebhookTesting(false);
    }
  };

  const handleEnableZeroTouchAutopilot = async () => {
    if (zeroTouchBusy) return;
    setZeroTouchBusy(true);
    try {
      const [winOk, trayOk, paperOk] = await Promise.all([
        setWindowsAutostart(true),
        setCloseToTrayPref(true),
        setPaperAutostart(true),
      ]);
      if (winOk) setAutostartEnabled(true);
      setCloseToTray(trayOk);
      setPaperAutostartState(paperOk);
      onEnableAutopilot?.();
      const st = await triggerRustIntelCycle();
      if (st) setRustDaemonStatus(st);
      onRefreshBridge?.();
      recordEditLog(
        "全自动无人值守",
        `一键开启无人值守（开机自启=${winOk ? "成功" : "受限"} · 托盘常驻=${trayOk} · PAPER 自启=${paperOk}）`
      );
      onToast(
        winOk
          ? pickLang(
              language,
              "已一键激活「全自动无人值守模式」：主控巡检 + 开机自启 + 关窗进托盘 + 24×7 扫盘 + QTS 自主循环 + PAPER 栈自愈（LIVE 实盘永久硬锁）",
              "Zero-Touch Autopilot activated (Autopilot + Autostart + Tray + 24x7 Intel + QTS Loop + PAPER Watchdog)"
            )
          : pickLang(
              language,
              "已激活全自动巡检与托盘/PAPER 托管，但 Windows 开机自启写入受限（请以常规桌面权限运行后重试）",
              "Autopilot & tray enabled, but Windows startup registration failed"
            )
      );
    } finally {
      setZeroTouchBusy(false);
    }
  };

  const handleTogglePaperAutostart = async () => {
    const next = await setPaperAutostart(!paperAutostart);
    setPaperAutostartState(next);
    onToast(
      next
        ? pickLang(language, "已开启：登录/启动 FCOS 时自动拉起 PAPER 全自动执行栈与崩溃看门狗", "Enabled: auto-start PAPER stack on launch")
        : pickLang(language, "已关闭：需手动点击启动 PAPER 模拟盘执行栈", "Disabled: manual start for PAPER stack")
    );
  };

  const handleTriggerRustScan = async () => {
    if (rustScanBusy) return;
    setRustScanBusy(true);
    try {
      const st = await triggerRustIntelCycle();
      if (st) {
        setRustDaemonStatus(st);
        onRefreshBridge?.();
        onToast(st.last_summary || "Rust 后台市场检索完成");
      }
    } finally {
      setRustScanBusy(false);
    }
  };

  const handleToggleCloseToTray = async () => {
    const next = await setCloseToTrayPref(!closeToTray);
    setCloseToTray(next);
    recordEditLog("后台值守", next ? "开启关闭窗口隐藏至系统托盘继续运行" : "关闭托盘驻留（关窗直接退出）");
    onToast(
      next
        ? pickLang(language, "已开启：关闭窗口时隐藏至系统托盘继续全自动运行", "Enabled: close window hides to tray and keeps running")
        : pickLang(language, "已关闭：点击关闭窗口将直接退出全部守护进程", "Disabled: closing window will exit all daemons")
    );
  };

  const handleStartPaperStack = async () => {
    if (paperBusy) return;
    setPaperBusy(true);
    try {
      const res = await startQtsPaperStack(paperAcctInput);
      setPaperStack(res);
      if (res.running) setPaperAcctInput("");
      onRefreshBridge?.();
      onToast(res.message);
    } finally {
      setPaperBusy(false);
    }
  };

  const handleStopPaperStack = async () => {
    if (paperBusy) return;
    setPaperBusy(true);
    try {
      const res = await stopQtsPaperStack();
      setPaperStack(res);
      onRefreshBridge?.();
      onToast(res.message);
    } finally {
      setPaperBusy(false);
    }
  };

  const handleRestartManagedApid = async (reason = "手动重启托管引擎") => {
    if (restartingApid || startingApid) return;
    setRestartingApid(true);
    try {
      const res = await restartManagedQtsApid();
      onRefreshBridge?.();
      await loadMarketSync();
      if (res.ok) {
        recordEditLog("QTS 托管引擎", `${reason} · ${res.message || "已重新注入 DPAPI 凭证并热启动"}`);
        onToast(`QTS 托管引擎已重启（已加载最新路由与 DPAPI 行情/授权凭证）`);
      } else {
        onToast(`重启托管引擎提示：${res.message || "请检查 QTS 后端日志"}`);
      }
    } finally {
      setRestartingApid(false);
    }
  };

  useEffect(() => {
    void getWindowsAutostart().then(setAutostartEnabled);
    void getCloseToTrayPref().then(setCloseToTray);
    void getQtsPaperStackStatus().then(setPaperStack);
    void getPaperAutostart().then(setPaperAutostartState);
    void getAutonomousDaemonStatus().then(setRustDaemonStatus);
  }, []);

  const handleToggleAutostart = async () => {
    if (autostartBusy) return;
    setAutostartBusy(true);
    try {
      const target = !autostartEnabled;
      const ok = await setWindowsAutostart(target);
      if (ok) {
        setAutostartEnabled(target);
        recordEditLog("系统治理", target ? "开启 Windows 开机自启" : "关闭 Windows 开机自启");
        onToast(
          target
            ? "已开启 Windows 开机自启（重启后自动拉起 FCOS 与 QTS 免密托管）"
            : "已关闭 Windows 开机自启"
        );
      } else {
        onToast("开机自启仅在桌面端可执行文件（FCOS.exe）环境下生效");
      }
    } finally {
      setAutostartBusy(false);
    }
  };
  const [sources, setSources] = useState<DataSourceConfig[]>(() => loadDataSources());
  const [catFilter, setCatFilter] = useState<DataSourceCategory | "all">("all");
  const [vaultInfo, setVaultInfo] = useState<VaultStatusInfo>({
    backend: "Windows DPAPI / AES-GCM",
    vaultPath: "%LOCALAPPDATA%\\FCOS\\vault\\fcos_credentials.dpapi.json",
    count: 0,
    isNativeDpapi: false,
  });

  // Editor state (Create or Edit a Data Source & its Dedicated Credential)
  const [editingId, setEditingId] = useState<string | null>(null);
  const [isAddingNew, setIsAddingNew] = useState(false);
  const [draftName, setDraftName] = useState("");
  const [draftCat, setDraftCat] = useState<DataSourceCategory>("news_search");
  const [draftBaseUrl, setDraftBaseUrl] = useState("");
  const [draftModel, setDraftModel] = useState("");
  const [draftNote, setDraftNote] = useState("");
  const [draftApiKey, setDraftApiKey] = useState("");
  const [revealKey, setRevealKey] = useState(false);
  const [savingSource, setSavingSource] = useState(false);

  const [mktCfg, setMktCfg] = useState<MarketSyncConfigInfo>({
    enabled: true,
    primary_time_et: "18:15",
    premarket_check_et: "08:30",
    catchup_on_boot: true,
    daily_years: 20,
    minute_years: 5,
    include_minute_bars: false,
    provider: "ibkr",
    auto_sync_scope: "watchlist_and_trading",
    custom_symbols: [],
    last_auto_sync_at: null,
    last_auto_sync_day_et: null,
    last_auto_sync_summary: null,
  });
  const [mktCatalog, setMktCatalog] = useState<MarketCatalogInfo | null>(null);

  const loadMarketSync = async () => {
    const [cfgRes, catRes] = await Promise.all([getMarketSyncConfig(), getMarketCatalog()]);
    if (cfgRes.ok) setMktCfg(cfgRes.data);
    if (catRes.ok) setMktCatalog(catRes.data);
  };

  useEffect(() => {
    void loadMarketSync();
  }, [bridgeStatus?.qts_apid_online]);

  const refreshVaultInfo = async () => {
    const info = await vaultGetInfo();
    setVaultInfo(info);
  };

  // Migrate any legacy AES-GCM keys into Dedicated Credential Vault on first mount
  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const legacyRaw = localStorage.getItem(LEGACY_API_KEY_STORAGE);
        if (legacyRaw) {
          const parsed = JSON.parse(legacyRaw) as Record<string, string>;
          let migrated = false;
          const updated = [...sources];
          for (const [k, encVal] of Object.entries(parsed)) {
            if (!encVal) continue;
            const plain = await decryptSecret(encVal);
            if (plain) {
              await vaultSetSecret(k, plain);
              const idx = updated.findIndex((s) => s.id === k);
              if (idx >= 0) {
                updated[idx] = {
                  ...updated[idx],
                  hasCredential: true,
                  maskedCredential: maskSecret(plain),
                };
              }
              migrated = true;
            }
          }
          if (migrated && active) {
            setSources(updated);
            saveDataSources(updated);
          }
          localStorage.removeItem(LEGACY_API_KEY_STORAGE);
        }
      } catch {
        // ignore migration error
      }
      // 自动反查本机 DPAPI 保险库：同步已通过外部或预设加密写入的密钥状态（如 finnhub），仅回填脱敏掩码，绝不留存明文
      try {
        const currentList = loadDataSources();
        let hydrated = false;
        const nextList = await Promise.all(
          currentList.map(async (src) => {
            if (src.hasCredential) return src;
            const sec = await vaultGetSecret(src.id);
            if (sec && sec.trim()) {
              hydrated = true;
              const trimmedSec = sec.trim();
              return {
                ...src,
                hasCredential: true,
                // 若 Rust DPAPI 已返回「••••xxxx」脱敏提示则直接保留，不再二次脱敏抹掉末 4 位
                maskedCredential: trimmedSec.includes("•") ? trimmedSec : maskSecret(trimmedSec),
              };
            }
            return src;
          })
        );
        if (hydrated && active) {
          setSources(nextList);
          saveDataSources(nextList);
        }
      } catch {
        // ignore dpapi hydration error
      }
      if (active) await refreshVaultInfo();
    })();
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const [snapshotStatus, setSnapshotStatus] = useState<string>("");
  const [snapshotBusy, setSnapshotBusy] = useState(false);
  const snapshotFileRef = useRef<HTMLInputElement | null>(null);

  const handleMirrorSnapshot = async () => {
    if (snapshotBusy) return;
    setSnapshotBusy(true);
    try {
      const res = await mirrorWorkspaceSnapshotToDisk();
      if (res.ok) {
        const kb = ((res.bytes ?? 0) / 1024).toFixed(1);
        const msg = `已原子写入磁盘 (${kb} KB · ${res.sha256?.slice(0, 10)})`;
        setSnapshotStatus(msg);
        recordEditLog("工作区快照", `${msg} → ${res.path ?? ""}`);
        onToast(`本地工作区快照已原子备份：${msg}`);
      } else {
        setSnapshotStatus(res.error || "备份失败");
        onToast(res.error || "本地磁盘快照备份失败");
      }
    } finally {
      setSnapshotBusy(false);
    }
  };

  const handleRestoreFromDisk = async () => {
    if (snapshotBusy) return;
    if (!window.confirm("确认从本地磁盘最近一次原子快照恢复工作区（自选/图谱/情报/知识库）并刷新界面吗？")) return;
    setSnapshotBusy(true);
    try {
      const res = await loadDiskWorkspaceSnapshot();
      if (res.ok && res.bundle) {
        const count = applyWorkspaceSnapshotBundle(res.bundle);
        recordEditLog("工作区快照", `从磁盘快照恢复 ${count} 项配置并重载`);
        onToast(`已恢复 ${count} 项本地工作区数据，正在重载...`);
        window.setTimeout(() => window.location.reload(), 600);
      } else {
        onToast(res.error || "读取本地快照失败");
      }
    } finally {
      setSnapshotBusy(false);
    }
  };

  const handleExportSnapshotFile = () => {
    const bundle = downloadWorkspaceSnapshotFile();
    const msg = `已导出 ${bundle.key_count} 项工作区 JSON 快照`;
    setSnapshotStatus(msg);
    recordEditLog("工作区快照", msg);
    onToast(msg);
  };

  const handleImportSnapshotFile = async (file: File | null) => {
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as WorkspaceSnapshotBundle;
      if (!parsed || !parsed.keys || typeof parsed.keys !== "object" || Array.isArray(parsed.keys)) {
        onToast("所选 JSON 不是合法的 FCOS 工作区快照文件");
        return;
      }
      if (!window.confirm(`确认导入快照「${file.name}」（包含 ${Object.keys(parsed.keys).length} 项工作区状态）并重载应用吗？`)) {
        return;
      }
      const count = applyWorkspaceSnapshotBundle(parsed);
      await mirrorWorkspaceSnapshotToDisk();
      recordEditLog("工作区快照", `导入外部快照 ${file.name}（${count} 项）`);
      onToast(`已导入 ${count} 项工作区数据，正在重载...`);
      window.setTimeout(() => window.location.reload(), 400);
    } catch (err) {
      onToast(`导入快照失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const editReqSeqRef = useRef(0);

  const isTauriDesktop = () => {
    const w = window as unknown as { __TAURI_INTERNALS__?: { invoke?: unknown } };
    return typeof w.__TAURI_INTERNALS__?.invoke === "function";
  };

  const openEditForm = async (src: DataSourceConfig) => {
    editReqSeqRef.current += 1;
    const reqSeq = editReqSeqRef.current;
    setIsAddingNew(false);
    setEditingId(src.id);
    setDraftName(src.name);
    setDraftCat(src.category);
    setDraftBaseUrl(src.baseUrl);
    setDraftModel(src.modelOrEndpoint);
    setDraftNote(src.note ?? "");
    setDraftApiKey("");
    setRevealKey(false);
    // H-7: 桌面 Tauri 模式下 DPAPI 凭证保持只写边界，绝不把明文 Key 读回 WebView React state
    if (isTauriDesktop()) return;
    const decrypted = src.hasCredential ? await vaultGetSecret(src.id) : "";
    if (reqSeq !== editReqSeqRef.current) return;
    setDraftApiKey(decrypted);
  };

  const openAddForm = () => {
    editReqSeqRef.current += 1;
    setIsAddingNew(true);
    setEditingId(null);
    setDraftName("");
    setDraftCat(catFilter === "all" ? "custom" : catFilter);
    setDraftBaseUrl("https://");
    setDraftModel("");
    setDraftNote("");
    setDraftApiKey("");
    setRevealKey(false);
  };

  const closeEditor = () => {
    editReqSeqRef.current += 1;
    setEditingId(null);
    setIsAddingNew(false);
    setDraftApiKey("");
    setRevealKey(false);
  };

  const handleSaveSource = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanUrl = draftBaseUrl.trim();
    if (!draftName.trim() || !cleanUrl) return;
    let urlValid = false;
    try {
      const u = new URL(cleanUrl);
      const h = u.hostname.toLowerCase();
      const isLocalLlm =
        u.protocol === "http:" &&
        (h === "127.0.0.1" || h === "localhost") &&
        ["11434", "1234", "8080", "8000"].includes(u.port);
      urlValid = u.protocol === "https:" || isLocalLlm;
    } catch {
      urlValid = false;
    }
    if (!urlValid) {
      onToast("⚠️ 接口地址必须为 https:// 公网地址（或本机 Ollama/LMStudio 端口）");
      return;
    }
    setSavingSource(true);
    try {
      const id = isAddingNew
        ? `src-${Date.now().toString(36)}`
        : editingId!;
      const cleanKey = draftApiKey.trim();
      const existingSrc = isAddingNew ? undefined : sources.find((s) => s.id === id);
      const keepExistingInTauri =
        !isAddingNew && !cleanKey && isTauriDesktop() && Boolean(existingSrc?.hasCredential);

      if (cleanKey) {
        const info = await vaultSetSecret(id, cleanKey);
        setVaultInfo(info);
        if (info.ok === false) {
          onToast(`⚠️ API Key 封存失败：${info.backend}`);
          return;
        }
      } else if (!isAddingNew && !keepExistingInTauri) {
        const info = await vaultDeleteSecret(id);
        setVaultInfo(info);
      }

      const nextEntry: DataSourceConfig = {
        id,
        name: draftName.trim(),
        category: draftCat,
        baseUrl: draftBaseUrl.trim(),
        modelOrEndpoint: draftModel.trim() || "default",
        note: draftNote.trim(),
        enabled: isAddingNew
          ? true
          : existingSrc?.enabled ?? true,
        hasCredential: cleanKey ? true : keepExistingInTauri,
        maskedCredential: cleanKey
          ? maskSecret(cleanKey)
          : keepExistingInTauri
            ? existingSrc?.maskedCredential || "••••••••"
            : "",
      };

      const nextList = isAddingNew
        ? [nextEntry, ...sources]
        : sources.map((s) => (s.id === id ? nextEntry : s));

      setSources(nextList);
      saveDataSources(nextList);
      recordEditLog(
        "数据源与凭证库",
        `${isAddingNew ? "新增" : "编辑"}数据源「${nextEntry.name}」并加密封存凭证`
      );
      onToast(
        pickLang(
          language,
          `已保存「${nextEntry.name}」，API Key 已加密封存至专用凭证库`,
          `Saved "${nextEntry.name}" & sealed credential into Dedicated Vault`,
          `「${nextEntry.name}」を保存し、APIキーを専用保管庫に暗号化封入しました`,
          `已保存「${nextEntry.name}」，API Key 已加密封存至專用憑證庫`
        )
      );
      closeEditor();

      // If Polygon API key changed and FCOS manages QTS apid, hot-restart apid so POLYGON_API_KEY takes effect immediately
      const isPolygon = id === "polygon" || nextEntry.name.toLowerCase().includes("polygon");
      if (isPolygon && bridgeStatus?.qts_managed_by_fcos) {
        void handleRestartManagedApid("Polygon DPAPI 密钥更新自动重载");
      }
    } finally {
      setSavingSource(false);
    }
  };

  const handleToggleEnabled = (id: string) => {
    const next = sources.map((s) => (s.id === id ? { ...s, enabled: !s.enabled } : s));
    setSources(next);
    saveDataSources(next);
  };

  const handleDeleteSource = async (src: DataSourceConfig) => {
    const ok = window.confirm(
      pickLang(
        language,
        `确认删除数据源「${src.name}」并永久清除 DPAPI 凭证库中的对应密钥吗？此操作不可撤销。`,
        `Delete data source "${src.name}" and permanently wipe its key from the DPAPI credential vault? This cannot be undone.`
      )
    );
    if (!ok) return;
    // Unconditionally purge credential from Dedicated Credential Vault (Windows DPAPI + AES-GCM store)
    const info = await vaultDeleteSecret(src.id);
    setVaultInfo(info);
    await refreshVaultInfo();

    const next = sources.filter((s) => s.id !== src.id);
    setSources(next);
    saveDataSources(next);
    if (editingId === src.id) closeEditor();
    recordEditLog("数据源与凭证库", `删除数据源「${src.name}」并同步销毁专用凭证库密钥`);
    onToast(
      pickLang(
        language,
        `已删除数据源「${src.name}」并同步删除专用凭证库中的密钥信息`,
        `Removed "${src.name}" and wiped its key from Dedicated Credential Vault`,
        `「${src.name}」を削除し、専用保管庫のAPIキーも完全に消去しました`,
        `已刪除資料源「${src.name}」並同步刪除專用憑證庫中的金鑰資訊`
      )
    );
  };

  const visibleSources = sources.filter(
    (s) => catFilter === "all" || s.category === catFilter
  );

  return (
    <div className="flex flex-col gap-2.5 h-full min-h-0 overflow-hidden">
      {/* V24 顶层 3 分组 Tab：彻底告别单页 3 屏长滚动与嵌套折叠 */}
      <div className="nexus-panel rounded-xl px-3 py-1.5 flex items-center justify-between gap-2 shrink-0 flex-wrap">
        <div className="flex items-center gap-1.5 flex-wrap">
          {(
            [
              {
                id: "runtime",
                icon: Power,
                label: pickLang(language, "运行与托管", "Runtime & Hosting", "稼働・ホスティング", "運行與託管"),
              },
              {
                id: "vault",
                icon: Shield,
                label: pickLang(
                  language,
                  `密钥与数据源 (${sources.length})`,
                  `Vault & Sources (${sources.length})`,
                  `保管庫・データソース (${sources.length})`,
                  `金鑰與資料源 (${sources.length})`
                ),
              },
              {
                id: "prefs_data",
                icon: Sliders,
                label: pickLang(language, "外观与数据治理", "Appearance & Data", "外観・データ管理", "外觀與資料治理"),
              },
            ] as const
          ).map((tab) => {
            const Icon = tab.icon;
            const active = activeSection === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveSection(tab.id)}
                className={`px-3 py-1 rounded-lg text-xs font-mono flex items-center gap-1.5 transition cursor-pointer ${
                  active
                    ? "bg-[#00D9FF]/20 text-[#00D9FF] border border-[#00D9FF]/45 font-bold"
                    : "text-[#8295A8] hover:text-[#D7E2EC] border border-transparent"
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                {tab.label}
              </button>
            );
          })}
        </div>
        <span className="text-[11px] font-mono text-[#8295A8]">
          {vaultInfo.isNativeDpapi ? "Windows DPAPI" : "AES-GCM"} ·{" "}
          {bridgeStatus?.qts_apid_online
            ? pickLang(language, "QTS 已联机", "QTS Online")
            : pickLang(language, "QTS 待机", "QTS Standby")}
        </span>
      </div>

      {/* TAB 1: 运行与托管（宽屏双栏协调布局：顶部一键无人值守 + 左栏托管执行栈 / 右栏告警推送与数据湖状态） */}
      {activeSection === "runtime" && (
      <div className="flex-1 min-h-0 overflow-y-auto pr-1">
      <div className="grid grid-cols-12 gap-3">
        {/* 一键无人值守总控卡片：收敛多开关操作为单次点击 */}
        <div className="col-span-12 nexus-panel nexus-panel-active rounded-xl p-3.5 flex items-center justify-between gap-3 flex-wrap border border-emerald-500/35">
          <div className="space-y-0.5 min-w-0 flex-1">
            <div className="text-xs font-mono font-bold text-emerald-400 flex items-center gap-1.5">
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              {pickLang(
                language,
                "一键全自动无人值守托管（Zero-Touch Autopilot）",
                "1-Click Zero-Touch Autopilot Setup"
              )}
            </div>
            <div className="text-[11px] font-mono text-[#94A8BE] leading-relaxed">
              {pickLang(
                language,
                "一次点击同时启用：Windows 开机自启 + 关窗进托盘挂机 + Rust 24×7 情报扫描 + QTS 自主研发/回测/前向仿真 + TWS 7×24 自愈拉起。",
                "Enables Windows Autostart, Close-to-Tray, Rust 24x7 Intel, QTS Autonomous Quant Loop & TWS Watchdog in one click."
              )}
            </div>
          </div>
          <button
            type="button"
            disabled={zeroTouchBusy}
            onClick={() => void handleEnableZeroTouchAutopilot()}
            className="fcos-keep-color px-3.5 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-mono font-bold text-xs cursor-pointer shrink-0 disabled:opacity-50"
          >
            {zeroTouchBusy
              ? pickLang(language, "配置中...", "Activating...")
              : autostartEnabled && closeToTray && paperAutostart
              ? pickLang(language, "✓ 无人值守已全开（刷新自检）", "✓ Zero-Touch Active (Re-verify)")
              : pickLang(language, "⚡ 一键开启全自动无人值守", "⚡ Enable Zero-Touch Mode")}
          </button>
        </div>

        {/* 左栏（7/12）：开机自启、托盘常驻、QTS 托管执行栈与 Rust 扫描守护 */}
        <div className="col-span-12 xl:col-span-7 nexus-panel nexus-panel-active rounded-xl p-4 space-y-3">
          <div className="flex items-center justify-between border-b border-[#00D9FF]/15 pb-2">
            <span className="flex items-center gap-2 text-[#00D9FF] text-xs font-mono uppercase tracking-wider font-bold">
              <Power className="w-4 h-4" />
              {pickLang(
                language,
                "开机自启与 QTS 免密自动托管",
                "Autostart & QTS Auto-Managed Auth",
                "自動起動と QTS 自動トークン管理",
                "開機自啟與 QTS 免密自動託管"
              )}
            </span>
            {onRefreshBridge && (
              <button
                type="button"
                onClick={onRefreshBridge}
                className="text-[10px] font-mono text-[#8295A8] hover:text-[#00D9FF] flex items-center gap-1 cursor-pointer"
              >
                <RefreshCw className="w-3 h-3" /> {pickLang(language, "刷新状态", "Refresh", "更新", "刷新狀態")}
              </button>
            )}
          </div>

          <div className="space-y-2.5 text-xs font-mono">
            <div className="flex items-center justify-between gap-2">
              <div>
                <div className="text-[#D7E2EC] font-semibold">
                  {pickLang(language, "Windows 开机自动运行", "Start with Windows", "Windows 起動時に自動起動", "Windows 開機自動運行")}
                </div>
                <div className="text-[10px] text-[#8295A8]">
                  {pickLang(
                    language,
                    "重启电脑后自动启动 FCOS 并无感拉起 QTS 后端与 DPAPI 令牌",
                    "Auto-launch FCOS on login and seamlessly boot QTS backend + DPAPI token"
                  )}
                </div>
              </div>
              <button
                type="button"
                disabled={autostartBusy}
                onClick={() => void handleToggleAutostart()}
                className={`px-3 py-1 rounded-lg border text-[11px] font-bold transition cursor-pointer disabled:opacity-50 ${
                  autostartEnabled
                    ? "bg-emerald-500/20 border-emerald-400 text-emerald-300"
                    : "bg-[#050B14] border-slate-700 text-[#8295A8] hover:text-[#D7E2EC]"
                }`}
              >
                {autostartEnabled
                  ? pickLang(language, "已开启", "Enabled", "有効", "已開啟")
                  : pickLang(language, "未开启", "Disabled", "無効", "未開啟")}
              </button>
            </div>

            <details className="rounded-lg bg-[#050B14]/70 border border-slate-800/90 text-[11px]">
              <summary className="px-2.5 py-2 cursor-pointer select-none flex items-center justify-between text-[#94A8BE] hover:text-[#D7E2EC]">
                <span>{pickLang(language, "底层服务与 DPAPI 令牌维护", "Backend & DPAPI Token Maintenance")}</span>
                <span className={bridgeStatus?.qts_apid_online ? "text-emerald-400 font-bold" : "text-amber-400 font-bold"}>
                  {bridgeStatus?.qts_apid_online ? "● 在线" : "○ 离线"}
                </span>
              </summary>
              <div className="px-2.5 pb-2.5 pt-1 space-y-2 border-t border-slate-800/80">
                <div className="flex items-center justify-between">
                  <span className="text-[#8295A8]">{pickLang(language, "QTS 后端 (apid :8730)", "QTS Backend (apid :8730)")}</span>
                  <span
                    className={
                      bridgeStatus?.qts_apid_online
                        ? "text-emerald-400 font-bold"
                        : "text-amber-400 font-bold"
                    }
                  >
                    {bridgeStatus?.qts_apid_online
                      ? bridgeStatus.qts_managed_by_fcos
                        ? pickLang(language, "● 在线（FCOS 自动托管）", "● Online (Managed by FCOS)")
                        : pickLang(language, "● 在线（外部进程）", "● Online (External)")
                      : pickLang(language, "○ 离线", "○ Offline")}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-[#8295A8]">{pickLang(language, "DPAPI 免密令牌托管", "DPAPI Token Vault")}</span>
                  <span
                    className={
                      bridgeStatus?.qts_auto_auth_ready
                        ? "text-sky-300 font-bold"
                        : "text-slate-400"
                    }
                  >
                    {bridgeStatus?.qts_auto_auth_ready
                      ? pickLang(
                          language,
                          `已就绪 · ${bridgeStatus.qts_token_id_hint || "DPAPI"}（30天续期）`,
                          `Ready · ${bridgeStatus.qts_token_id_hint || "DPAPI"} (30d)`
                        )
                      : pickLang(language, "尚未接管", "Not provisioned")}
                  </span>
                </div>
                {onStartApid && (
                  <div className="flex flex-wrap items-center gap-1.5 pt-1">
                    <button
                      type="button"
                      disabled={startingApid || restartingApid}
                      onClick={() => onStartApid(false)}
                      className="flex-1 min-w-[110px] px-2 py-1 rounded bg-sky-500/20 hover:bg-sky-500/30 border border-sky-400/50 text-sky-200 text-[10px] font-bold cursor-pointer disabled:opacity-50"
                    >
                      {startingApid ? "处理中..." : pickLang(language, "校验/启动托管", "Start / Verify")}
                    </button>
                    <button
                      type="button"
                      disabled={startingApid || restartingApid}
                      onClick={() => void handleRestartManagedApid("用户手动重启托管 apid")}
                      className="px-2 py-1 rounded bg-amber-500/15 hover:bg-amber-500/25 border border-amber-400/40 text-amber-200 text-[10px] cursor-pointer disabled:opacity-50"
                    >
                      {restartingApid ? "重启中..." : pickLang(language, "重启 apid", "Restart apid")}
                    </button>
                    <button
                      type="button"
                      disabled={startingApid || restartingApid}
                      onClick={() => onStartApid(true)}
                      className="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 border border-slate-600 text-slate-200 text-[10px] cursor-pointer disabled:opacity-50"
                    >
                      {pickLang(language, "轮换令牌", "Rotate Token")}
                    </button>
                  </div>
                )}
              </div>
            </details>

            {/* Close-to-Tray Background Continuity Toggle */}
            <div className="flex items-center justify-between gap-2 pt-2 border-t border-slate-800">
              <div>
                <div className="text-[#D7E2EC] font-semibold">
                  {pickLang(language, "关闭窗口隐藏至系统托盘（后台无人值守）", "Hide to System Tray on Close (Background Autopilot)")}
                </div>
                <div className="text-[10px] text-[#8295A8]">
                  {pickLang(
                    language,
                    "开启后点击右上角 × 不中断全自动巡检与守护进程；右键托盘图标可一键紧急停单或彻底退出",
                    "Keeps QTS daemons & autopilot running when window closes; right-click tray icon to HALT or Quit"
                  )}
                </div>
              </div>
              <button
                type="button"
                onClick={() => void handleToggleCloseToTray()}
                className={`px-3 py-1 rounded-lg border text-[11px] font-bold transition cursor-pointer shrink-0 ${
                  closeToTray
                    ? "bg-emerald-500/20 border-emerald-400 text-emerald-300"
                    : "bg-[#050B14] border-slate-700 text-[#8295A8] hover:text-[#D7E2EC]"
                }`}
              >
                {closeToTray
                  ? pickLang(language, "后台常驻", "Tray ON")
                  : pickLang(language, "直接退出", "Exit Direct")}
              </button>
            </div>

            {/* Managed PAPER Autopilot Stack (tradingd + workerd + guardd, strictly 127.0.0.1:7497 DU*) */}
            <div className="p-2.5 rounded-lg bg-[#050B14]/85 border border-sky-500/30 space-y-2 text-[11px]">
              <div className="flex items-center justify-between gap-2">
                <span className={qtsMode === "LIVE" ? "text-orange-400 font-bold" : "text-sky-300 font-bold"}>
                  {qtsMode === "LIVE"
                    ? pickLang(
                        language,
                        `实盘全自动执行栈（LIVE${qtsAccountMasked ? ` · ${qtsAccountMasked}` : ""}）`,
                        `LIVE Autonomous Stack (${qtsAccountMasked || "LIVE"})`
                      )
                    : pickLang(
                        language,
                        `模拟盘全自动执行栈（PAPER${qtsAccountMasked ? ` · ${qtsAccountMasked}` : " · IBKR :7497"}）`,
                        `PAPER Autonomous Stack (${qtsAccountMasked || "IBKR :7497"})`
                      )}
                </span>
                <span className={paperStack.running ? "text-emerald-400 font-bold" : "text-slate-400"}>
                  {paperStack.running
                    ? `● T:${paperStack.tradingd_managed ? "ON" : "—"} W:${paperStack.workerd_managed ? "ON" : "—"} G:${paperStack.guardd_managed ? "ON" : "—"}`
                    : pickLang(language, "○ 待机（实盘 100% 硬锁）", "○ Standby (LIVE Locked)")}
                </span>
              </div>
              <div className="text-[10px] text-[#8295A8] leading-relaxed">
                {paperStack.message ||
                  pickLang(
                    language,
                    "仅允许以 DU 开头的 IBKR 模拟账户（加密存于 DPAPI），自动挂载 MARS 策略与 guardd 撤单看门狗，人工看盘分析零干扰。",
                    "Strictly DU* paper accounts only (sealed in DPAPI). Runs tradingd/workerd/guardd in isolated OS processes."
                  )}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <input
                  value={paperAcctInput}
                  onChange={(e) => setPaperAcctInput(e.target.value)}
                  placeholder={
                    paperStack.account_hint
                      ? pickLang(language, `已存账户 ${paperStack.account_hint}（留空沿用）`, `Saved ${paperStack.account_hint}`)
                      : pickLang(language, "模拟账户 DUxxxxxx（加密存 DPAPI）", "IBKR Paper Account DUxxxxxx")
                  }
                  className="flex-1 min-w-[160px] px-2 py-1 rounded bg-[#0C1628] border border-slate-700 text-[#D7E2EC] text-[11px] font-mono"
                />
                <button
                  type="button"
                  disabled={paperBusy}
                  onClick={() => void handleStartPaperStack()}
                  className="px-2.5 py-1 rounded bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/50 text-emerald-300 font-bold cursor-pointer disabled:opacity-50"
                >
                  {paperBusy ? "..." : pickLang(language, "启动模拟盘全自动", "Start PAPER Stack")}
                </button>
                {paperStack.running && (
                  <button
                    type="button"
                    disabled={paperBusy}
                    onClick={() => void handleStopPaperStack()}
                    className="px-2.5 py-1 rounded bg-rose-500/20 hover:bg-rose-500/30 border border-rose-400/50 text-rose-300 font-bold cursor-pointer disabled:opacity-50"
                  >
                    {pickLang(language, "停止执行栈", "Stop Stack")}
                  </button>
                )}
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-slate-800/80 text-[10px]">
                <span className="text-[#94A8BE]">
                  {rustDaemonStatus?.last_summary ||
                    pickLang(
                      language,
                      "Rust 24×7 后台市场检索引擎每 5 分钟独立扫描 SEC/新闻/宏观并向 QTS 推送核验信号（托盘隐藏不节流）",
                      "Rust 24/7 background market scanner active (immune to WebView2 tray throttling)"
                    )}
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => void handleTogglePaperAutostart()}
                    className={`px-2 py-0.5 rounded border cursor-pointer font-bold ${
                      paperAutostart
                        ? "bg-emerald-500/15 border-emerald-400/40 text-emerald-300"
                        : "bg-slate-800 border-slate-600 text-slate-400"
                    }`}
                  >
                    {paperAutostart
                      ? pickLang(language, "登录自启栈: 开", "Auto-Start Stack: ON")
                      : pickLang(language, "登录自启栈: 关", "Auto-Start Stack: OFF")}
                  </button>
                  <button
                    type="button"
                    disabled={rustScanBusy}
                    onClick={() => void handleTriggerRustScan()}
                    className="px-2 py-0.5 rounded bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-400/40 text-cyan-300 cursor-pointer disabled:opacity-50"
                  >
                    {rustScanBusy
                      ? "..."
                      : pickLang(language, "立即后台扫盘", "Run Rust Scan")}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* 右栏（5/12）：手机端主动战报推送告警 + QTS 历史行情数据湖状态 */}
        <div className="col-span-12 xl:col-span-5 flex flex-col gap-3">
        {/* 手机端主动战报与异常告警（Webhook · Windows DPAPI 加密 · 严格反 SSRF） */}
        <div className="nexus-panel rounded-xl p-4 space-y-3 border border-cyan-500/25">
          <div className="flex items-center justify-between border-b border-[#00D9FF]/15 pb-2 flex-wrap gap-2">
            <span className="flex items-center gap-2 text-[#00D9FF] text-xs font-mono uppercase tracking-wider font-bold">
              <Bell className="w-4 h-4" />
              {pickLang(
                language,
                "手机端主动战报与异常推送（Webhook · DPAPI 加密）",
                "Active Mobile Push Alerts (Encrypted Webhook)"
              )}
            </span>
            <label className="flex items-center gap-1.5 text-[11px] font-mono text-[#D7E2EC] cursor-pointer">
              <input
                type="checkbox"
                checked={webhookCfg.enabled}
                onChange={(e) => setWebhookCfg((prev) => ({ ...prev, enabled: e.target.checked }))}
              />
              {webhookCfg.enabled
                ? pickLang(language, "主动推送：已启用", "Enabled")
                : pickLang(language, "主动推送：未启用", "Disabled")}
            </label>
          </div>
          <p className="text-[11px] font-mono text-[#94A8BE] leading-relaxed">
            {pickLang(
              language,
              "Webhook 地址经 Windows DPAPI 加密保存且永不进入迁移包，仅允许标准 443 公网 HTTPS 域名并自动防 SSRF。触发急停、0DTE 熔断、08:45 盘前自愈、盘后战报或周六周报时自动推送手机端。",
              "Encrypted via Windows DPAPI (never exported), HTTPS-only with DNS anti-SSRF pinning. Sends HALT, 0DTE lockout, 08:45 ET self-heal, daily & weekly reviews."
            )}
          </p>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-2 text-[11px] font-mono">
            <select
              value={webhookCfg.provider}
              onChange={(e) =>
                setWebhookCfg((prev) => ({
                  ...prev,
                  provider: e.target.value as WebhookConfigView["provider"],
                }))
              }
              className="px-2.5 py-1.5 rounded bg-[#0C1628] border border-slate-700 text-[#D7E2EC]"
            >
              <option value="feishu">{pickLang(language, "飞书机器人 (Feishu)", "Feishu Bot")}</option>
              <option value="dingtalk">{pickLang(language, "钉钉机器人 (DingTalk)", "DingTalk Bot")}</option>
              <option value="wecom">{pickLang(language, "企业微信机器人 (WeCom)", "WeCom Bot")}</option>
              <option value="telegram">Telegram Bot API</option>
              <option value="custom">{pickLang(language, "自定义 JSON Webhook", "Custom JSON HTTPS")}</option>
            </select>
            <input
              type="password"
              value={webhookUrlInput}
              onChange={(e) => setWebhookUrlInput(e.target.value)}
              placeholder={
                webhookCfg.has_url
                  ? pickLang(language, `已加密保存 ${webhookCfg.masked_url}（留空保持）`, `Saved ${webhookCfg.masked_url}`)
                  : "https://open.feishu.cn/open-apis/bot/v2/hook/..."
              }
              className="md:col-span-2 px-2.5 py-1.5 rounded bg-[#0C1628] border border-slate-700 text-[#D7E2EC]"
            />
          </div>
          {webhookCfg.provider === "telegram" && (
            <div className="text-[11px] font-mono">
              <input
                value={webhookCfg.telegram_chat_id}
                onChange={(e) => setWebhookCfg((prev) => ({ ...prev, telegram_chat_id: e.target.value }))}
                placeholder={pickLang(language, "Telegram Chat ID（如 -1001234567890）", "Telegram Chat ID")}
                className="w-full px-2.5 py-1.5 rounded bg-[#0C1628] border border-slate-700 text-[#D7E2EC]"
              />
            </div>
          )}
          <div className="flex flex-wrap items-center gap-3 text-[11px] font-mono text-[#B7C7D9]">
            {(
              [
                ["notify_halt", pickLang(language, "全局急停 HALT", "Global HALT")],
                ["notify_0dte_lockout", pickLang(language, "0DTE 连亏/日亏熔断", "0DTE Lockout")],
                ["notify_premarket_selfheal", pickLang(language, "08:45 ET 盘前自愈", "08:45 ET Self-Heal")],
                ["notify_daily_review", pickLang(language, "每日盘后战报", "Daily Review")],
                ["notify_weekly_review", pickLang(language, "周六周度复盘", "Weekly Review")],
              ] as const
            ).map(([field, label]) => (
              <label key={field} className="flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={webhookCfg[field]}
                  onChange={(e) =>
                    setWebhookCfg((prev) => ({ ...prev, [field]: e.target.checked }))
                  }
                />
                {label}
              </label>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              disabled={webhookBusy}
              onClick={() => void handleSaveWebhook(false)}
              className="px-3 py-1 rounded bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-400/50 text-cyan-200 text-[11px] font-mono font-bold cursor-pointer disabled:opacity-50"
            >
              {webhookBusy ? "..." : pickLang(language, "保存加密配置", "Save Encrypted Config")}
            </button>
            <button
              type="button"
              disabled={webhookTesting || !webhookCfg.has_url}
              onClick={() => void handleTestWebhook()}
              className="px-3 py-1 rounded bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/50 text-emerald-200 text-[11px] font-mono font-bold cursor-pointer disabled:opacity-40"
            >
              {webhookTesting ? "..." : pickLang(language, "发送测试推送", "Send Test Push")}
            </button>
            {webhookCfg.has_url && (
              <button
                type="button"
                disabled={webhookBusy}
                onClick={() => void handleSaveWebhook(true)}
                className="px-2.5 py-1 rounded bg-rose-500/15 hover:bg-rose-500/25 border border-rose-400/40 text-rose-300 text-[11px] font-mono cursor-pointer disabled:opacity-50"
              >
                {pickLang(language, "清除 URL", "Clear URL")}
              </button>
            )}
          </div>
        </div>

        {/* 轻量单行数据湖联动条（详细调度与清洗质检统一归属 QTS 数据湖） */}
        <div className="nexus-panel rounded-xl px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs font-mono">
          <div className="flex flex-wrap items-center gap-2">
            <Database className="w-3.5 h-3.5 text-[#00D9FF] shrink-0" />
            <span className="font-bold text-[#00D9FF]">
              {pickLang(language, "QTS 历史行情数据湖", "QTS Market Lake")}
            </span>
            <span className="text-[#8295A8]">
              · {mktCatalog ? `${mktCatalog.symbols.length} 标的` : pickLang(language, "待联机", "Standby")}
              {bridgeStatus?.qts_apid_online
                ? ` · ${mktCfg.enabled ? `自动更新 ET ${mktCfg.primary_time_et} (${formatEtToBeijingHint(mktCfg.primary_time_et, language)})` : "自动更新已暂停"}`
                : ""}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => void loadMarketSync()}
              className="p-1 rounded bg-[#050B14] border border-slate-700 text-[#8295A8] hover:text-[#00D9FF] cursor-pointer"
              title={pickLang(language, "刷新数据湖状态", "Refresh Lake Status")}
            >
              <RefreshCw className="w-3 h-3" />
            </button>
            {onJumpQts && (
              <button
                type="button"
                onClick={() => onJumpQts("marketLake")}
                className="px-2.5 py-1 rounded-lg bg-[#00D9FF]/20 hover:bg-[#00D9FF]/30 border border-[#00D9FF]/50 text-[#00D9FF] text-[11px] font-bold flex items-center gap-1 cursor-pointer transition"
              >
                {pickLang(language, "前往 QTS 数据湖管理 →", "Manage in QTS Lake →")}
                <ArrowUpRight className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>
        </div>
      </div>
      </div>
      )}

      {/* TAB 3: 外观与数据治理（顶部一行精炼外观设置条 + 下方 2×2 等高均衡网格，消除半屏留白） */}
      {activeSection === "prefs_data" && (
      <div className="flex flex-col gap-3 flex-1 min-h-0 overflow-y-auto pr-1">
        {/* 顶部全宽紧凑设置条：系统语言 | 字体大小 | 操作界面主题 */}
        <div className="nexus-panel rounded-xl px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 shrink-0 text-xs">
          <div className="flex items-center gap-2 text-[#00D9FF] shrink-0">
            <Sliders className="w-4 h-4 shrink-0" />
            <span className="font-mono uppercase tracking-wider font-bold">
              {strings.appearanceTitle}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-4">
            {/* Language */}
            <div className="flex items-center gap-2">
              <span className="text-[#8295A8] font-mono flex items-center gap-1">
                <Languages className="w-3.5 h-3.5 text-[#00D9FF]" /> {strings.languageLabel}
              </span>
              <div className="flex gap-1">
                {(
                  [
                    { id: "zh-CN", label: "简体中文" },
                    { id: "zh-TW", label: "繁體中文" },
                    { id: "en", label: "English" },
                    { id: "ja", label: "日本語" },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
                    onClick={() => {
                      onChangeLanguage(opt.id);
                      onToast(
                        pickLang(
                          opt.id,
                          `语言已切换为 ${opt.label}`,
                          `Language switched to ${opt.label}`,
                          `表示言語を ${opt.label} に切り替えました`,
                          `語言已切換為 ${opt.label}`
                        )
                      );
                    }}
                    className={`px-2 py-1 rounded-lg font-mono border transition cursor-pointer ${
                      language === opt.id
                        ? "bg-[#00D9FF]/20 border-[#00D9FF] text-[#00D9FF] font-bold"
                        : "bg-[#050B14] border-slate-700 text-[#8295A8] hover:text-[#D7E2EC]"
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Font Size */}
            <div className="flex items-center gap-2">
              <span className="text-[#8295A8] font-mono flex items-center gap-1">
                <Type className="w-3.5 h-3.5 text-[#00D9FF]" /> {strings.fontSizeLabel}
              </span>
              <div className="flex gap-1">
                {(
                  [
                    { id: "small", label: strings.fontSmall },
                    { id: "medium", label: strings.fontMedium },
                    { id: "large", label: strings.fontLarge },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
                    onClick={() => {
                      onChangeFontSize(opt.id);
                      onToast(`${strings.fontSizeLabel}: ${opt.label}`);
                    }}
                    className={`px-2.5 py-1 rounded-lg font-mono border transition cursor-pointer ${
                      fontSize === opt.id
                        ? "bg-[#00D9FF]/20 border-[#00D9FF] text-[#00D9FF] font-bold"
                        : "bg-[#050B14] border-slate-700 text-[#8295A8] hover:text-[#D7E2EC]"
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Theme Mode */}
            <div className="flex items-center gap-2">
              <span className="text-[#8295A8] font-mono flex items-center gap-1">
                <SunMoon className="w-3.5 h-3.5 text-[#00D9FF]" /> {strings.themeLabel}
              </span>
              <div className="flex gap-1">
                {(
                  [
                    { id: "dark", label: strings.themeDark },
                    { id: "light", label: strings.themeLight },
                    { id: "system", label: strings.themeSystem },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
                    onClick={() => {
                      onChangeThemeMode(opt.id);
                      onToast(`${strings.themeLabel}: ${opt.label}`);
                    }}
                    className={`px-2 py-1 rounded-lg font-mono border transition cursor-pointer ${
                      themeMode === opt.id
                        ? "bg-[#00D9FF]/20 border-[#00D9FF] text-[#00D9FF] font-bold"
                        : "bg-[#050B14] border-slate-700 text-[#8295A8] hover:text-[#D7E2EC]"
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>

        {/* 下方 2×2 等高均衡网格：内嵌数据中心迁移 | 第三方容灾 | 数据清零与重置 | 轻量 JSON 偏好快照 */}
        <DataMigrationAndDrPanel
          language={language}
          onJumpAiHub={onJumpAiHub}
          onToast={onToast}
          extraCard={
            <div className="nexus-panel rounded-xl p-4 flex flex-col justify-between gap-3">
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-2 border-b border-[#00D9FF]/15 pb-2">
                  <div className="flex items-center gap-2 text-[#00D9FF]">
                    <HardDrive className="w-4 h-4 shrink-0" />
                    <span className="text-xs font-mono uppercase tracking-wider font-bold">
                      {pickLang(
                        language,
                        "轻量界面 JSON 快照与高级维护",
                        "Lightweight UI JSON Snapshot",
                        "軽量UIスナップショット",
                        "輕量介面 JSON 快照與進階維護"
                      )}
                    </span>
                  </div>
                  <span className="text-[10px] font-mono text-[#00E5A8] font-bold">JSON + .bak</span>
                </div>

                <p className="text-[11px] text-[#8295A8] leading-relaxed">
                  {pickLang(
                    language,
                    "将自选标的、SCIIE 产业链图谱、情报记录、自定义日历、AI 经验与工作流以原子替换（.tmp/.bak）落盘至 %LOCALAPPDATA%\\FCOS\\workspace（不含任何明文密钥），并支持跨机 JSON 快速导入导出。",
                    "Atomically backs up watchlists, SCIIE graph, briefings, custom calendar, AI memory & workflows to %LOCALAPPDATA%\\FCOS\\workspace (zero plaintext secrets), with 1-click JSON export/import."
                  )}
                </p>

                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <button
                    type="button"
                    disabled={snapshotBusy}
                    onClick={() => void handleMirrorSnapshot()}
                    className="px-2.5 py-1.5 rounded-lg bg-[#00D9FF]/20 hover:bg-[#00D9FF]/30 border border-[#00D9FF]/50 text-[#00D9FF] text-[11px] font-mono font-bold flex items-center gap-1 cursor-pointer disabled:opacity-50"
                  >
                    <Save className="w-3.5 h-3.5" />
                    {pickLang(language, "立即备份至本地磁盘", "Backup to Disk")}
                  </button>
                  <button
                    type="button"
                    disabled={snapshotBusy}
                    onClick={() => void handleRestoreFromDisk()}
                    className="px-2.5 py-1.5 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 border border-amber-400/40 text-amber-300 text-[11px] font-mono font-bold flex items-center gap-1 cursor-pointer disabled:opacity-50"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    {pickLang(language, "从磁盘快照恢复", "Restore from Disk")}
                  </button>
                  <button
                    type="button"
                    onClick={handleExportSnapshotFile}
                    className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-600 text-slate-200 text-[11px] font-mono flex items-center gap-1 cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5" />
                    {pickLang(language, "导出 JSON", "Export JSON")}
                  </button>
                  <button
                    type="button"
                    onClick={() => snapshotFileRef.current?.click()}
                    className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-600 text-slate-200 text-[11px] font-mono flex items-center gap-1 cursor-pointer"
                  >
                    <Upload className="w-3.5 h-3.5" />
                    {pickLang(language, "导入恢复", "Import JSON")}
                  </button>
                  <input
                    ref={snapshotFileRef}
                    type="file"
                    accept="application/json,.json"
                    className="hidden"
                    onChange={(e) => {
                      const file = e.target.files?.[0] ?? null;
                      e.target.value = "";
                      void handleImportSnapshotFile(file);
                    }}
                  />
                </div>
              </div>
              {snapshotStatus ? (
                <div className="text-[11px] font-mono text-[#00E5A8] border-t border-slate-800 pt-2">{snapshotStatus}</div>
              ) : null}
            </div>
          }
        />
      </div>
      )}

      {/* TAB 2: 保险库与数据源（全宽双列网格 + 安全护栏凭证库收起到右上角弹窗，彻底消除左下空白） */}
      {activeSection === "vault" && (
      <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
      <div className="flex-1 nexus-panel rounded-xl p-4 flex flex-col gap-3 min-h-0 overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#00D9FF]/15 pb-2.5 shrink-0">
          <div className="flex items-center gap-2 text-[#00D9FF]">
            <Database className="w-4 h-4" />
            <span className="text-xs font-mono font-bold uppercase tracking-wider">
              {pickLang(
                language,
                `分类接入数据源与模型接口 (${sources.length})`,
                `Categorized Data Sources & Models (${sources.length})`,
                `分類データソース・モデル接続 (${sources.length})`,
                `分類接入資料源與模型介面 (${sources.length})`
              )}
            </span>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setShowVaultGuardModal(true)}
              className="px-2.5 py-1 rounded-lg bg-emerald-500/10 hover:bg-emerald-500/20 border border-emerald-500/40 text-emerald-500 text-xs font-mono font-bold flex items-center gap-1.5 cursor-pointer"
              title={pickLang(language, "查看 Windows DPAPI 专用凭证库与物理安全护栏详情", "Inspect DPAPI Vault & Security Guardrails")}
            >
              <Shield className="w-3.5 h-3.5" />
              <span>
                {pickLang(language, "安全护栏与凭证库", "Vault & Guardrails")} ({vaultInfo.isNativeDpapi ? "DPAPI" : "AES"} · {vaultInfo.count})
              </span>
            </button>

            <button
              type="button"
              onClick={openAddForm}
              className="px-2.5 py-1 rounded-lg bg-[#00D9FF]/20 hover:bg-[#00D9FF]/30 border border-[#00D9FF]/50 text-[#00D9FF] text-xs font-mono font-bold flex items-center gap-1 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              {pickLang(language, "新增接入源", "Add Source", "ソース追加", "新增接入源")}
            </button>
          </div>
        </div>

        {/* Category Filter Tabs */}
        <div className="flex items-center gap-1.5 overflow-x-auto pb-1 shrink-0 text-[11px] font-mono">
          {(["all", "llm", "news_search", "market_data", "macro_filing", "custom"] as const).map(
            (cat) => {
              const count =
                cat === "all"
                  ? sources.length
                  : sources.filter((s) => s.category === cat).length;
              return (
                <button
                  key={cat}
                  type="button"
                  onClick={() => setCatFilter(cat)}
                  className={`px-2.5 py-1 rounded-lg border whitespace-nowrap transition cursor-pointer ${
                    catFilter === cat
                      ? "fcos-keep-color bg-[#2563EB] text-white border-[#2563EB] font-bold shadow-sm"
                      : "border-slate-400/50 opacity-80 hover:opacity-100"
                  }`}
                >
                  {getCategoryLabel(cat, language)} ({count})
                </button>
              );
            }
          )}
        </div>

        {/* Inline Edit / Add Data Source & Dedicated Credential Form */}
        {(isAddingNew || editingId) && (
          <form
            onSubmit={handleSaveSource}
            className="rounded-xl border border-[#00D9FF]/50 bg-[#050B14]/90 p-3.5 space-y-2.5 text-xs shrink-0"
          >
            <div className="flex items-center justify-between border-b border-slate-700/60 pb-2">
              <span className="font-mono font-bold flex items-center gap-1.5 text-[#00D9FF]">
                <KeyRound className="w-3.5 h-3.5" />
                {isAddingNew
                  ? pickLang(language, "新增接入数据源与加密凭证", "Add Data Source & Encrypted Key", "新規データソース追加", "新增接入資料源與加密憑證")
                  : pickLang(language, `编辑接入源: ${draftName}`, `Edit Source: ${draftName}`, `編集: ${draftName}`, `編輯接入源: ${draftName}`)}
              </span>
              <button
                type="button"
                onClick={closeEditor}
                className="p-1 rounded hover:bg-slate-200/10 cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>

            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label className="block text-[10px] font-mono opacity-75 mb-1">
                  {pickLang(language, "平台名称", "Platform Name", "プラットフォーム名", "平台名稱")}
                </label>
                <input
                  required
                  value={draftName}
                  onChange={(e) => setDraftName(e.target.value)}
                  placeholder="例如：Anthropic Claude / Polygon / 自建网关"
                  className="w-full px-2.5 py-1.5 rounded-lg bg-[#0A1625] border border-slate-700 text-xs font-mono"
                />
              </div>

              <div>
                <label className="block text-[10px] font-mono opacity-75 mb-1">
                  {pickLang(language, "接入类别", "Category", "カテゴリ", "接入類別")}
                </label>
                <select
                  value={draftCat}
                  onChange={(e) => setDraftCat(e.target.value as DataSourceCategory)}
                  className="w-full px-2.5 py-1.5 rounded-lg bg-[#0A1625] border border-slate-700 text-xs font-mono"
                >
                  {(["llm", "news_search", "market_data", "macro_filing", "custom"] as const).map(
                    (c) => (
                      <option key={c} value={c}>
                        {getCategoryLabel(c, language)}
                      </option>
                    )
                  )}
                </select>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label className="block text-[10px] font-mono opacity-75 mb-1">Base URL</label>
                <input
                  required
                  value={draftBaseUrl}
                  onChange={(e) => setDraftBaseUrl(e.target.value)}
                  placeholder="https://api.example.com/v1"
                  className="w-full px-2.5 py-1.5 rounded-lg bg-[#0A1625] border border-slate-700 text-xs font-mono"
                />
              </div>

              <div>
                <label className="block text-[10px] font-mono opacity-75 mb-1">
                  {pickLang(language, "模型 / 接口端点", "Model / Endpoint", "モデル / エンドポイント", "模型 / 介面端點")}
                </label>
                <input
                  value={draftModel}
                  onChange={(e) => setDraftModel(e.target.value)}
                  placeholder="gpt-4.1 / /v2/aggs"
                  className="w-full px-2.5 py-1.5 rounded-lg bg-[#0A1625] border border-slate-700 text-xs font-mono"
                />
              </div>
            </div>

            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="text-[10px] font-mono opacity-75 flex items-center gap-1">
                  <Lock className="w-3 h-3 text-[#00E5A8]" />
                  {pickLang(
                    language,
                    "API Key / 访问密钥（自动通过专用凭证库加密封存，不存明文）",
                    "API Key (Sealed into Dedicated Encrypted Vault, zero plaintext)",
                    "APIキー（専用保管庫で暗号化保存、平文保存なし）",
                    "API Key / 訪問金鑰（自動透過專用憑證庫加密封存，不存明文）"
                  )}
                </label>
              </div>
              <div className="flex items-center gap-1.5">
                <input
                  type={revealKey ? "text" : "password"}
                  value={draftApiKey}
                  onChange={(e) => setDraftApiKey(e.target.value)}
                  placeholder={
                    !isAddingNew && isTauriDesktop()
                      ? "留空保留当前已封存 DPAPI 密钥；输入新密钥将覆盖"
                      : "sk-... (留空则清除当前凭证)"
                  }
                  autoComplete="off"
                  className="flex-1 px-2.5 py-1.5 rounded-lg bg-[#0A1625] border border-slate-700 text-xs font-mono"
                />
                {!isAddingNew && editingId && sources.find((s) => s.id === editingId)?.hasCredential && (
                  <button
                    type="button"
                    onClick={() => {
                      const targetId = editingId;
                      void vaultDeleteSecret(targetId).then((info) => {
                        setVaultInfo(info);
                        const nextList = sources.map((s) =>
                          s.id === targetId ? { ...s, hasCredential: false, maskedCredential: "" } : s
                        );
                        setSources(nextList);
                        saveDataSources(nextList);
                        setDraftApiKey("");
                        onToast("已从专用凭证库彻底清除该数据源 API Key");
                      });
                    }}
                    className="px-2 py-1.5 rounded-lg border border-rose-500/50 text-rose-300 hover:bg-rose-500/15 text-[11px] font-mono shrink-0 cursor-pointer"
                    title="彻底删除已封存的 API Key"
                  >
                    清除密钥
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setRevealKey((v) => !v)}
                  className="p-1.5 rounded-lg border border-slate-700 hover:bg-slate-200/10 cursor-pointer"
                  title={revealKey ? "隐藏" : "临时明文查看"}
                >
                  {revealKey ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                </button>
              </div>
            </div>

            <div className="flex items-center justify-between gap-2 pt-1">
              <input
                value={draftNote}
                onChange={(e) => setDraftNote(e.target.value)}
                placeholder={pickLang(language, "用途备注（可选）...", "Usage note (optional)...", "メモ（任意）...", "用途備註（可選）...")}
                className="flex-1 px-2.5 py-1.5 rounded-lg bg-[#0A1625] border border-slate-700 text-xs"
              />
              <button
                type="submit"
                disabled={savingSource}
                className="px-3.5 py-1.5 rounded-lg bg-[#00D9FF]/20 hover:bg-[#00D9FF]/30 border border-[#00D9FF]/50 text-[#00D9FF] font-mono font-bold flex items-center gap-1.5 cursor-pointer shrink-0"
              >
                <Save className="w-3.5 h-3.5" />
                {savingSource
                  ? pickLang(language, "加密保存中...", "Sealing...", "暗号化中...", "加密保存中...")
                  : pickLang(language, "加密保存至凭证库", "Save & Seal to Vault", "暗号化して保存", "加密保存至憑證庫")}
              </button>
            </div>
          </form>
        )}

        {/* Categorized Data Sources Scroll List (Full-Width 2-Column Balanced Grid) */}
        <div className="flex-1 overflow-y-auto grid grid-cols-1 xl:grid-cols-2 gap-2.5 content-start pr-1">
          {visibleSources.map((src) => (
            <div
              key={src.id}
              className="rounded-xl border border-slate-700/70 bg-[#050B14]/75 p-3 flex flex-col gap-1.5 hover:border-[#00D9FF]/45 transition"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <button
                    type="button"
                    onClick={() => handleToggleEnabled(src.id)}
                    className={`w-2.5 h-2.5 rounded-full shrink-0 cursor-pointer ${
                      src.enabled ? "bg-emerald-500" : "bg-slate-600"
                    }`}
                    title={src.enabled ? "已启用（点击停用）" : "已停用（点击启用）"}
                  />
                  <span className="text-xs font-mono font-bold truncate">{src.name}</span>
                  <span className="px-1.5 py-0.5 rounded border border-slate-600 text-[10px] font-mono shrink-0">
                    {getCategoryLabel(src.category, language)}
                  </span>
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  {src.hasCredential ? (
                    <span className="fcos-keep-color px-1.5 py-0.5 rounded border border-emerald-500/40 bg-emerald-500/10 text-emerald-500 text-[10px] font-mono flex items-center gap-1">
                      <Lock className="w-2.5 h-2.5" /> {src.maskedCredential}
                    </span>
                  ) : (
                    <span className="px-1.5 py-0.5 rounded border border-slate-600 text-[10px] font-mono opacity-65">
                      {pickLang(language, "无密钥 / 开放信源", "No Key / Open", "キー未設定", "無金鑰 / 開放信源")}
                    </span>
                  )}

                  <button
                    type="button"
                    onClick={() => openEditForm(src)}
                    className="px-2 py-0.5 rounded border border-slate-600 text-[10px] font-mono flex items-center gap-1 hover:bg-slate-200/15 cursor-pointer"
                  >
                    <Edit3 className="w-3 h-3" /> {pickLang(language, "编辑", "Edit", "編集", "編輯")}
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDeleteSource(src)}
                    className="p-1 rounded border border-slate-600 text-[10px] hover:bg-red-500/15 cursor-pointer"
                    title={pickLang(language, "删除接入源", "Delete Source", "削除", "刪除接入源")}
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono opacity-80">
                <span className="truncate">
                  Base URL: <strong>{src.baseUrl}</strong>
                </span>
                <span className="truncate">{src.modelOrEndpoint}</span>
              </div>

              {src.note && (
                <div className="text-[11px] opacity-65 leading-snug">{src.note}</div>
              )}
            </div>
          ))}
        </div>
      </div>
      </div>
      )}

      {/* 安全护栏与专用凭证库详情弹窗（按需查看，不占用主界面左侧空间） */}
      {showVaultGuardModal && (
        <div
          className="fixed inset-0 z-50 bg-black/55 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setShowVaultGuardModal(false)}
        >
          <div
            className="nexus-panel rounded-2xl w-full max-w-lg overflow-hidden shadow-2xl border border-[#00D9FF]/35"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-4 py-3 flex items-center justify-between gap-2 border-b border-slate-700/40">
              <div className="flex items-center gap-2 text-[#00D9FF] font-mono text-xs font-bold">
                <Shield className="w-4 h-4 shrink-0" />
                <span>
                  {pickLang(
                    language,
                    "安全护栏与专用凭证库详情",
                    "Security Guardrails & Vault Details",
                    "セキュリティ保護と保管庫詳細",
                    "安全護欄與專用憑證庫詳情"
                  )}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <span className="fcos-keep-color px-2 py-0.5 rounded border border-emerald-500/40 bg-emerald-500/10 text-emerald-500 text-[10px] font-mono flex items-center gap-1 font-bold">
                  <Lock className="w-2.5 h-2.5" /> {vaultInfo.isNativeDpapi ? "DPAPI" : "AES-GCM"} ({vaultInfo.count})
                </span>
                <button
                  type="button"
                  onClick={() => setShowVaultGuardModal(false)}
                  className="p-1 rounded hover:bg-slate-200/15 cursor-pointer"
                  aria-label="Close"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="p-4 space-y-3">
              <div className="rounded-lg bg-[#050B14]/70 border border-slate-800 p-3 space-y-1.5 text-xs font-mono">
                <div className="flex justify-between gap-2">
                  <span className="opacity-75">
                    {pickLang(language, "专用凭证驱动:", "Vault Engine:", "保管庫エンジン:", "專用憑證驅動:")}
                  </span>
                  <span className="font-bold text-right truncate">{vaultInfo.backend}</span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="opacity-75">
                    {pickLang(language, "已加密封存凭证:", "Sealed Credentials:", "暗号化済キー数:", "已加密封存憑證:")}
                  </span>
                  <span className="font-bold text-[#00E5A8]">{vaultInfo.count}</span>
                </div>
                <div className="text-[11px] opacity-65 break-all pt-1.5 border-t border-slate-800">
                  {vaultInfo.vaultPath}
                </div>
              </div>

              <div className="space-y-2 text-xs">
                <div className="flex justify-between text-[#8295A8]">
                  <span>{strings.securityPrompt}</span>
                  <span className="text-[#00E5A8] font-mono flex items-center gap-1">
                    <CheckCircle2 className="w-3.5 h-3.5" /> {strings.enforced}
                  </span>
                </div>
                <div className="flex justify-between text-[#8295A8]">
                  <span>{strings.securityBroker}</span>
                  <span className="text-[#00E5A8] font-mono">{strings.blocked}</span>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
