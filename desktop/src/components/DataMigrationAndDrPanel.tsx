import { useEffect, useState } from "react";
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  Cloud,
  Database,
  Download,
  FolderSync,
  HardDrive,
  Lock,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
} from "lucide-react";
import { AppLanguage, pickLang } from "../i18n/translations";
import {
  AiTerminalReadinessInfo,
  askAiWizardAssistant,
  checkAiTerminalReadiness,
  clearBrowserStorageForReset,
  DataCenterInfo,
  DR_SCHEMA_BLUEPRINT,
  DrDaemonStatus,
  DrLocalConfig,
  DrProviderChoice,
  executeFactoryResetAllData,
  exportUnifiedMigrationBundle,
  getDataCenterInfo,
  getDrDaemonStatus,
  getResetPasswordStatus,
  importUnifiedMigrationBundle,
  initAndTestObsidianDr,
  loadDrConfig,
  loadNotionDrToken,
  pickMigrationZipDialog,
  provisionNotionDrDatabases,
  ResetPasswordStatus,
  saveDrConfig,
  saveNotionDrToken,
  selftestNotionDr,
  setResetPassword,
  syncDrDaemonConfig,
  syncNotionDrIncremental,
  syncObsidianDrFull,
} from "../utils/disasterRecovery";

interface DataMigrationAndDrPanelProps {
  language: AppLanguage;
  onJumpAiHub?: () => void;
  onToast: (msg: string) => void;
  extraCard?: React.ReactNode;
}

export function DataMigrationAndDrPanel({
  language,
  onJumpAiHub,
  onToast,
  extraCard,
}: DataMigrationAndDrPanelProps) {
  const [dcInfo, setDcInfo] = useState<DataCenterInfo | null>(null);
  const [drDaemon, setDrDaemon] = useState<DrDaemonStatus | null>(null);
  const [aiReady, setAiReady] = useState<AiTerminalReadinessInfo | null>(null);
  const [loadingInfo, setLoadingInfo] = useState(false);

  // Migration state
  const [exportBusy, setExportBusy] = useState(false);
  const [lastExportPath, setLastExportPath] = useState("");
  const [importPath, setImportPath] = useState("");
  const [importBusy, setImportBusy] = useState(false);

  // Third-party DR optional config + 4-step wizard
  const [drCfg, setDrCfg] = useState<DrLocalConfig>(() => loadDrConfig());
  const [wizardStep, setWizardStep] = useState<1 | 2 | 3 | 4>(1);
  const [notionTokenDraft, setNotionTokenDraft] = useState("");
  const [notionTokenSaved, setNotionTokenSaved] = useState(false);
  const [drBusy, setDrBusy] = useState(false);
  const [lastDrError, setLastDrError] = useState("");
  const [lastDrMessage, setLastDrMessage] = useState("");

  // AI wizard assistant
  const [aiAdviceBusy, setAiAdviceBusy] = useState(false);
  const [aiAdviceText, setAiAdviceText] = useState("");
  const [aiAdviceVia, setAiAdviceVia] = useState("");

  // Password-protected one-click factory reset
  const [resetPwdStatus, setResetPwdStatus] = useState<ResetPasswordStatus | null>(null);
  const [showChangePwd, setShowChangePwd] = useState(false);
  const [curPwdDraft, setCurPwdDraft] = useState("");
  const [newPwdDraft, setNewPwdDraft] = useState("");
  const [confirmPwdDraft, setConfirmPwdDraft] = useState("");
  const [pwdBusy, setPwdBusy] = useState(false);
  const [resetVerifyPwd, setResetVerifyPwd] = useState("");
  const [resetBackupFirst, setResetBackupFirst] = useState(true);
  const [resetIncludeCreds, setResetIncludeCreds] = useState(false);
  const [resetBusy, setResetBusy] = useState(false);
  const [resetMsg, setResetMsg] = useState("");
  const [resetErr, setResetErr] = useState("");

  const refreshAll = async (forceCli = false) => {
    setLoadingInfo(true);
    try {
      const [info, ready, savedTok, daemonSt, pwdSt] = await Promise.all([
        getDataCenterInfo(),
        checkAiTerminalReadiness(forceCli),
        loadNotionDrToken(),
        getDrDaemonStatus(),
        getResetPasswordStatus(),
      ]);
      setDcInfo(info);
      setAiReady(ready);
      setResetPwdStatus(pwdSt);
      setNotionTokenSaved(Boolean(savedTok));
      setDrDaemon(daemonSt);
      void syncDrDaemonConfig(drCfg);
      if (info?.default_obsidian_dr_dir && !drCfg.obsidianVaultDir) {
        const next = { ...drCfg, obsidianVaultDir: info.default_obsidian_dr_dir };
        setDrCfg(next);
        saveDrConfig(next);
      }
    } finally {
      setLoadingInfo(false);
    }
  };

  useEffect(() => {
    void refreshAll(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const updateDr = (patch: Partial<DrLocalConfig>) => {
    setDrCfg((prev) => {
      const next = { ...prev, ...patch };
      saveDrConfig(next);
      void getDrDaemonStatus().then((st) => {
        if (st) setDrDaemon(st);
      });
      return next;
    });
  };

  const handleExportMigration = async () => {
    setExportBusy(true);
    try {
      const res = await exportUnifiedMigrationBundle();
      if (!res) {
        onToast("仅 Tauri 桌面端支持原生打包导出，请在桌面客户端中执行");
        return;
      }
      if (res.ok) {
        setLastExportPath(res.bundle_path);
        onToast(res.message || "无凭据全量迁移包导出成功");
        void refreshAll(false);
      } else {
        onToast(`导出失败：${res.error}`);
      }
    } finally {
      setExportBusy(false);
    }
  };

  const handleImportMigration = async () => {
    const clean = importPath.trim();
    if (!clean) {
      onToast("请先填写待导入的 .zip 迁移包完整路径");
      return;
    }
    setImportBusy(true);
    try {
      const res = await importUnifiedMigrationBundle(clean);
      if (!res) {
        onToast("仅 Tauri 桌面端支持原生导入恢复");
        return;
      }
      if (res.ok) {
        onToast(`${res.message} · 正在重载工作台以加载恢复后的全量数据...`);
        (window as unknown as { __fcosSuppressStorageFlush?: boolean }).__fcosSuppressStorageFlush = true;
        window.setTimeout(() => window.location.reload(), 650);
      } else {
        onToast(`导入失败：${res.error}`);
      }
    } finally {
      setImportBusy(false);
    }
  };

  const handleSaveNotionToken = async () => {
    const clean = notionTokenDraft.trim();
    if (!clean) {
      onToast("请先输入 Notion Integration Token 再点击保存");
      return;
    }
    const ok = await saveNotionDrToken(clean);
    if (ok) {
      setNotionTokenSaved(true);
      setNotionTokenDraft("");
      onToast("Notion Integration Token 已加密存入本机 DPAPI 保险库（绝不进入迁移包）");
    } else {
      onToast("保存 Notion Token 失败");
    }
  };

  const handleClearNotionToken = async () => {
    if (!window.confirm("确认从本机 DPAPI 保险库清除已保存的 Notion Integration Token 吗？")) return;
    const ok = await saveNotionDrToken("");
    if (ok) {
      setNotionTokenSaved(false);
      setNotionTokenDraft("");
      updateDr({ notionVerified: false });
      onToast("已从本机 DPAPI 保险库清除 Notion Token");
    } else {
      onToast("清除 Notion Token 失败");
    }
  };

  const handleInitAndBuildSchemas = async () => {
    setDrBusy(true);
    setLastDrError("");
    setLastDrMessage("");
    try {
      const msgs: string[] = [];
      if (drCfg.provider === "obsidian" || drCfg.provider === "both") {
        const ob = await initAndTestObsidianDr(drCfg.obsidianVaultDir);
        if (!ob) {
          setLastDrError("当前非桌面端环境，无法操作本地 Obsidian 目录");
          return;
        }
        if (!ob.ok) {
          setLastDrError(`Obsidian 建库失败：${ob.error}`);
          return;
        }
        updateDr({ obsidianVaultDir: ob.vault_dir, obsidianVerified: true });
        msgs.push(`Obsidian：${ob.detail}`);
      }

      if (drCfg.provider === "notion" || drCfg.provider === "both") {
        const tok = notionTokenDraft.trim() || (await loadNotionDrToken());
        if (!tok) {
          setLastDrError("请先在第 2 步录入并保存 Notion Integration Token");
          return;
        }
        if (notionTokenDraft.trim()) {
          await saveNotionDrToken(tok);
          setNotionTokenSaved(true);
          setNotionTokenDraft("");
        }
        const nt = await provisionNotionDrDatabases(tok, drCfg.notionParentPageInput);
        if (!nt) {
          setLastDrError("当前非桌面端环境，无法调用本机 Notion 建库通道");
          return;
        }
        if (!nt.ok) {
          setLastDrError(`Notion 自动建库失败：${nt.error}`);
          return;
        }
        updateDr({
          notionParentPageInput: nt.parent_page_id,
          notionDatabaseIds: nt.database_ids,
        });
        msgs.push(`Notion：${nt.detail}`);
      }

      const summary = msgs.join("；") || "已完成标准结构初始化";
      setLastDrMessage(summary);
      onToast(summary);
      setWizardStep(4);
    } finally {
      setDrBusy(false);
    }
  };

  const handleRunSelftest = async () => {
    setDrBusy(true);
    setLastDrError("");
    setLastDrMessage("");
    try {
      const msgs: string[] = [];
      if (drCfg.provider === "obsidian" || drCfg.provider === "both") {
        const ob = await initAndTestObsidianDr(drCfg.obsidianVaultDir);
        if (!ob?.ok) {
          setLastDrError(`Obsidian 自检失败：${ob?.error || "不可用"}`);
          return;
        }
        updateDr({ obsidianVerified: true });
        msgs.push(ob.detail);
      }
      if (drCfg.provider === "notion" || drCfg.provider === "both") {
        const tok = await loadNotionDrToken();
        if (!tok) {
          setLastDrError("未找到本机 DPAPI 中的 Notion Token，请返回第 2 步录入");
          return;
        }
        const nt = await selftestNotionDr(
          tok,
          drCfg.notionParentPageInput,
          drCfg.notionDatabaseIds
        );
        if (!nt?.ok) {
          setLastDrError(`Notion 自检失败：${nt?.error || "不可用"}`);
          return;
        }
        updateDr({ notionVerified: true });
        msgs.push(nt.detail);
      }
      const okMsg = msgs.join("；");
      setLastDrMessage(okMsg);
      onToast("容灾连通性与格式验真全部通过！");
    } finally {
      setDrBusy(false);
    }
  };

  const handleSyncNow = async () => {
    setDrBusy(true);
    setLastDrError("");
    setLastDrMessage("");
    try {
      const msgs: string[] = [];
      if (drCfg.provider === "obsidian" || drCfg.provider === "both") {
        const ob = await syncObsidianDrFull(drCfg.obsidianVaultDir);
        if (!ob?.ok) {
          setLastDrError(`Obsidian 同步失败：${ob?.error || "不可用"}`);
          return;
        }
        msgs.push(ob.detail);
      }
      if (drCfg.provider === "notion" || drCfg.provider === "both") {
        const tok = await loadNotionDrToken();
        if (!tok) {
          setLastDrError("未找到本机 Notion Token，请先保存");
          return;
        }
        const nt = await syncNotionDrIncremental(tok, drCfg.notionDatabaseIds);
        if (!nt?.ok) {
          setLastDrError(`Notion 同步失败：${nt?.error || "不可用"}`);
          return;
        }
        msgs.push(nt.detail);
      }
      const nowIso = new Date().toISOString();
      updateDr({ lastSyncAt: nowIso });
      const done = msgs.join("；") || "容灾同步完成";
      setLastDrMessage(done);
      onToast(done);
    } finally {
      setDrBusy(false);
    }
  };

  const handleAskAiGuide = async () => {
    if (!aiReady?.connected) {
      onToast("请先连接至少一个 AI 终端后再调用向导助手");
      return;
    }
    setAiAdviceBusy(true);
    try {
      const res = await askAiWizardAssistant({
        provider: drCfg.provider,
        step: wizardStep,
        lastError: lastDrError,
        obsidianDir: drCfg.obsidianVaultDir,
        hasNotionToken: notionTokenSaved || Boolean(notionTokenDraft.trim()),
        hasNotionParent: Boolean(drCfg.notionParentPageInput.trim()),
      });
      setAiAdviceText(res.advice);
      setAiAdviceVia(res.via);
    } finally {
      setAiAdviceBusy(false);
    }
  };

  const needsObsidian = drCfg.provider === "obsidian" || drCfg.provider === "both";
  const needsNotion = drCfg.provider === "notion" || drCfg.provider === "both";

  return (
    <div className="grid grid-cols-1 xl:grid-cols-2 gap-3 items-stretch">
      {/* 区块 A：内嵌统一数据中心与无凭据跨设备完整迁移 */}
      <div className="nexus-panel nexus-panel-active rounded-xl p-4 space-y-3">
        <div className="flex items-center justify-between border-b border-[#00D9FF]/15 pb-2 gap-2 flex-wrap">
          <span className="flex items-center gap-2 text-[#00D9FF] text-xs font-mono uppercase tracking-wider font-bold">
            <Database className="w-4 h-4" />
            {pickLang(
              language,
              "内嵌统一数据中心 & 跨设备无凭据迁移",
              "Embedded Data Center & Credential-Free Migration"
            )}
          </span>
          <button
            type="button"
            disabled={loadingInfo}
            onClick={() => void refreshAll(true)}
            className="text-[11px] font-mono text-[#8295A8] hover:text-[#00D9FF] flex items-center gap-1 cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3 h-3 ${loadingInfo ? "animate-spin" : ""}`} />
            {pickLang(language, "刷新盘点", "Refresh")}
          </button>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-2 text-xs font-mono">
          <div className="rounded-lg bg-[#050B14]/75 border border-slate-800 p-2.5">
            <div className="text-[10px] text-[#8295A8]">主数据库架构</div>
            <div className="text-emerald-300 font-bold mt-0.5">
              {dcInfo?.db_backend === "postgresql"
                ? "PostgreSQL 专业版后端"
                : "桌面端内嵌 SQLite 主库"}
            </div>
            <div className="text-[10px] text-[#8295A8] mt-1">
              专业版可通过 `.env` 随时切换 PostgreSQL
            </div>
          </div>

          <div className="rounded-lg bg-[#050B14]/75 border border-slate-800 p-2.5">
            <div className="text-[10px] text-[#8295A8]">升级隔离与全量收敛</div>
            <div className="text-[#D7E2EC] font-bold mt-0.5">
              AI 对话 {dcInfo?.ai_turns_persisted ?? 0} 条 · QTS 库{" "}
              {dcInfo?.qts_dbs_found.length ?? 0} 个
            </div>
            <div className="text-[10px] text-emerald-400/90 mt-1">
              数据目录与软件安装包物理隔离，更新零丢失
            </div>
          </div>

          <div className="rounded-lg bg-[#050B14]/75 border border-slate-800 p-2.5">
            <div className="text-[10px] text-[#8295A8]">桥接信封与安全边界</div>
            <div className="text-[#D7E2EC] font-bold mt-0.5">
              Outbox {dcInfo?.bridge_outbox_files ?? 0} 份 · 零凭据迁移
            </div>
            <div className="text-[10px] text-amber-300/90 mt-1 flex items-center gap-1">
              <Lock className="w-3 h-3 shrink-0" /> 严禁携带任何密钥/券商凭据
            </div>
          </div>
        </div>

        {dcInfo?.data_root && (
          <div className="text-[11px] font-mono text-[#94A8BE] bg-[#050B14]/60 border border-slate-800/80 rounded-lg px-2.5 py-1.5 flex items-center gap-2">
            <HardDrive className="w-3.5 h-3.5 text-[#00D9FF] shrink-0" />
            <span className="truncate">统一数据根目录：{dcInfo.data_root}</span>
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 pt-1">
          <div className="rounded-lg border border-slate-800 bg-[#050B14]/60 p-3 space-y-2">
            <div className="text-xs font-mono font-bold text-[#D7E2EC] flex items-center gap-1.5">
              <Download className="w-3.5 h-3.5 text-[#00D9FF]" />
              一键导出换机全量迁移包 (.zip)
            </div>
            <p className="text-[11px] text-[#8295A8] leading-relaxed">
              完整打包 FCOS 内嵌主库、AI 终端全部对话历史、QTS 交易/执行/自选/实验内嵌库、桥接 Outbox 与非敏感工作区；自动剔除 DPAPI 密钥、API Key、Notion Token 及 QTS 令牌库。
            </p>
            <button
              type="button"
              disabled={exportBusy}
              onClick={() => void handleExportMigration()}
              className="px-3 py-1.5 rounded-lg bg-[#00D9FF]/20 hover:bg-[#00D9FF]/30 border border-[#00D9FF]/50 text-[#00D9FF] text-xs font-mono font-bold transition cursor-pointer disabled:opacity-50"
            >
              {exportBusy ? "正在打包校验..." : "导出无凭据全量迁移包"}
            </button>
            {lastExportPath && (
              <div className="text-[10px] font-mono text-emerald-300 break-all">
                已导出至：{lastExportPath}
              </div>
            )}
          </div>

          <div className="rounded-lg border border-slate-800 bg-[#050B14]/60 p-3 space-y-2">
            <div className="text-xs font-mono font-bold text-[#D7E2EC] flex items-center gap-1.5">
              <Upload className="w-3.5 h-3.5 text-emerald-400" />
              新设备导入迁移包（完整恢复）
            </div>
            <div className="flex items-center gap-1.5">
              <input
                value={importPath}
                onChange={(e) => setImportPath(e.target.value)}
                placeholder="点击右侧「选择 .zip」或粘贴完整路径"
                className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg bg-[#0A1625] border border-slate-700 text-xs font-mono text-[#D7E2EC]"
              />
              <button
                type="button"
                disabled={importBusy}
                onClick={async () => {
                  const picked = await pickMigrationZipDialog();
                  if (picked) {
                    setImportPath(picked);
                    onToast(`已选择迁移包：${picked.split(/[\\/]/).pop()}`);
                  }
                }}
                className="px-2.5 py-1.5 rounded-lg bg-[#00D9FF]/15 hover:bg-[#00D9FF]/25 border border-[#00D9FF]/45 text-[#00D9FF] text-xs font-mono font-bold transition cursor-pointer shrink-0 disabled:opacity-50"
              >
                选择 .zip
              </button>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-[10px] text-amber-300/85">
                导入前强制扫描并拦截含敏感凭据的压缩包
              </span>
              <button
                type="button"
                disabled={importBusy}
                onClick={() => void handleImportMigration()}
                className="px-3 py-1.5 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/50 text-emerald-300 text-xs font-mono font-bold transition cursor-pointer disabled:opacity-50 shrink-0"
              >
                {importBusy ? "正在校验恢复..." : "校验并恢复"}
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* 区块 B：可选第三方容灾备份（Obsidian / Notion）+ AI 终端四步引导向导 */}
      <div className="nexus-panel rounded-xl p-4 space-y-3 border border-slate-700/70">
        <div className="flex items-center justify-between border-b border-slate-700/60 pb-2 gap-2 flex-wrap">
          <div className="flex items-center gap-2">
            <Cloud className="w-4 h-4 text-[#00D9FF]" />
            <span className="text-xs font-mono font-bold text-[#D7E2EC] uppercase tracking-wider">
              第三方容灾备份中心（可选：Obsidian / Notion）
            </span>
          </div>
          <button
            type="button"
            onClick={() => {
              const nextEnabled = !drCfg.enabled;
              updateDr({
                enabled: nextEnabled,
                provider: nextEnabled && drCfg.provider === "none" ? "obsidian" : drCfg.provider,
              });
            }}
            className={`px-3 py-1 rounded-lg border text-[11px] font-mono font-bold transition cursor-pointer ${
              drCfg.enabled
                ? "bg-emerald-500/20 border-emerald-400 text-emerald-300"
                : "bg-[#050B14] border-slate-700 text-[#8295A8] hover:text-[#D7E2EC]"
            }`}
          >
            {drCfg.enabled ? "已开启第三方容灾（点击关闭）" : "未开启（自由选择配置）"}
          </button>
        </div>

        <p className="text-[11px] font-mono text-[#8295A8] leading-relaxed">
          你可以完全不配置本项（本地内嵌库与迁移包已足够日常使用）；如希望在项目之外建立异地容灾库，可在
          <strong className="text-[#D7E2EC]">已连接 AI 终端</strong>
          的前提下，按四步向导完成 Obsidian 或 Notion 标准化建库与增量同步。
        </p>
        {drDaemon && (
          <div className="text-[10px] font-mono px-2.5 py-1.5 rounded-lg border border-slate-700/70 bg-[#050B14]/60 flex items-center justify-between gap-2 flex-wrap">
            <span className={drDaemon.active ? "text-emerald-400 font-bold" : "text-slate-400"}>
              {drDaemon.active
                ? `● Rust 24×7 后台容灾守护运行中（每 ${Math.round(drDaemon.interval_secs / 60)} 分钟自动增量备份 · 托盘最小化不中断）`
                : "○ Rust 后台自动容灾待机（完成第 4 步验真并开启自动同步后立即接管）"}
            </span>
            {drDaemon.total_runs > 0 && (
              <span className="text-slate-400">
                已后台同步 {drDaemon.total_runs} 次 · {drDaemon.last_summary}
              </span>
            )}
          </div>
        )}

        {/* AI 终端前置门控状态栏 */}
        <div
          className={`rounded-lg p-2.5 border text-xs font-mono flex items-center justify-between gap-2 flex-wrap ${
            aiReady?.connected
              ? "bg-emerald-500/10 border-emerald-500/35 text-emerald-200"
              : "bg-amber-500/10 border-amber-500/40 text-amber-200"
          }`}
        >
          <div className="flex items-center gap-2">
            {aiReady?.connected ? (
              <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
            ) : (
              <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
            )}
            <span>
              前置条件校验（AI 终端连接）：{aiReady?.summary ?? "正在检测 AI 终端状态..."}
            </span>
          </div>
          <button
            type="button"
            onClick={() => void refreshAll(true)}
            className="px-2.5 py-1 rounded border border-current/30 text-[10px] hover:bg-white/10 cursor-pointer"
          >
            重新检测 AI 终端
          </button>
        </div>

        {drCfg.enabled && !aiReady?.connected && (
          <div className="rounded-lg border border-amber-500/35 bg-[#050B14]/70 p-3 text-xs font-mono text-amber-200 space-y-2">
            <div className="font-bold">请先连接至少一个 AI 终端后再进入容灾配置向导</div>
            <div className="text-[11px] text-[#94A8BE]">
              前往「订阅智能体 / AI 终端」登录 Antigravity / Claude Code / Codex / Ollama，或在本页「保险库与数据源」配置任意 LLM API Key 后点击上方「重新检测 AI 终端」。
            </div>
            {onJumpAiHub && (
              <button
                type="button"
                onClick={onJumpAiHub}
                className="px-3 py-1.5 rounded-lg bg-[#00D9FF]/20 hover:bg-[#00D9FF]/30 border border-[#00D9FF]/50 text-[#00D9FF] text-[11px] font-bold cursor-pointer"
              >
                前往连接 AI 终端 →
              </button>
            )}
          </div>
        )}

        {drCfg.enabled && aiReady?.connected && (
          <div className="space-y-3 pt-1">
            {/* 四步进度条 */}
            <div className="grid grid-cols-4 gap-1.5 text-[11px] font-mono">
              {(
                [
                  { step: 1, title: "1. 选择引擎" },
                  { step: 2, title: "2. 逐步配置" },
                  { step: 3, title: "3. 格式与建库" },
                  { step: 4, title: "4. 验真与同步" },
                ] as const
              ).map((s) => (
                <button
                  key={s.step}
                  type="button"
                  onClick={() => setWizardStep(s.step)}
                  className={`py-1.5 px-2 rounded-lg border text-center transition cursor-pointer ${
                    wizardStep === s.step
                      ? "bg-[#00D9FF]/20 border-[#00D9FF]/60 text-[#00D9FF] font-bold"
                      : "bg-[#050B14]/60 border-slate-800 text-[#8295A8] hover:text-[#D7E2EC]"
                  }`}
                >
                  {s.title}
                </button>
              ))}
            </div>

            {/* STEP 1: 选择容灾引擎 */}
            {wizardStep === 1 && (
              <div className="rounded-lg border border-slate-800 bg-[#050B14]/70 p-3 space-y-3">
                <div className="text-xs font-mono font-bold text-[#D7E2EC]">
                  第 1 步：选择第三方容灾引擎（可随时更改）
                </div>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-2 text-xs font-mono">
                  {(
                    [
                      {
                        id: "obsidian",
                        name: "Obsidian 本地/云盘双写",
                        desc: "零限流、免费、标准 YAML Frontmatter + [[标的]] 双向链接，配合 iCloud/OneDrive/Git 即可异地容灾。",
                      },
                      {
                        id: "notion",
                        name: "Notion 云端结构化库",
                        desc: "自动在你的 Notion 父页面下建立 4 张结构化 Database，手机/电脑随时远程检索交易、情报与 AI 记录。",
                      },
                      {
                        id: "both",
                        name: "Obsidian + Notion 双保险",
                        desc: "本地 Markdown 全量落盘 + Notion 云端结构化双通道容灾，互为备份。",
                      },
                    ] as Array<{ id: DrProviderChoice; name: string; desc: string }>
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => updateDr({ provider: opt.id })}
                      className={`text-left p-3 rounded-lg border transition cursor-pointer ${
                        drCfg.provider === opt.id
                          ? "bg-[#00D9FF]/15 border-[#00D9FF]/60 text-[#D7E2EC]"
                          : "bg-[#0A1625]/70 border-slate-800 text-[#8295A8] hover:border-slate-600"
                      }`}
                    >
                      <div className="font-bold text-[#D7E2EC]">{opt.name}</div>
                      <div className="text-[10px] mt-1 leading-relaxed opacity-85">{opt.desc}</div>
                    </button>
                  ))}
                </div>
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={() => setWizardStep(2)}
                    className="px-3.5 py-1.5 rounded-lg bg-[#00D9FF]/20 border border-[#00D9FF]/50 text-[#00D9FF] text-xs font-mono font-bold cursor-pointer"
                  >
                    下一步：进入分步配置指引 →
                  </button>
                </div>
              </div>
            )}

            {/* STEP 2: 分步配置指引 + AI 助手 */}
            {wizardStep === 2 && (
              <div className="rounded-lg border border-slate-800 bg-[#050B14]/70 p-3 space-y-3 text-xs font-mono">
                <div className="flex items-center justify-between flex-wrap gap-2">
                  <span className="font-bold text-[#D7E2EC]">
                    第 2 步：按指引完成外部容灾库接入配置
                  </span>
                  <button
                    type="button"
                    disabled={aiAdviceBusy}
                    onClick={() => void handleAskAiGuide()}
                    className="px-2.5 py-1 rounded-lg bg-purple-500/20 border border-purple-400/50 text-purple-200 text-[11px] flex items-center gap-1.5 hover:bg-purple-500/30 cursor-pointer disabled:opacity-50"
                  >
                    <Bot className="w-3.5 h-3.5" />
                    {aiAdviceBusy ? "AI 终端思考中..." : "呼叫 AI 终端一步步指导 / 诊断"}
                  </button>
                </div>

                {needsObsidian && (
                  <div className="rounded-lg border border-slate-800 bg-[#0A1625]/70 p-3 space-y-2">
                    <div className="font-bold text-[#00D9FF] flex items-center gap-1.5">
                      <FolderSync className="w-3.5 h-3.5" /> Obsidian 容灾库配置（3 步）
                    </div>
                    <ol className="list-decimal list-inside text-[11px] text-[#94A8BE] space-y-1">
                      <li>打开 Obsidian，新建或选择一个独立 Vault 目录（建议位于 OneDrive / iCloud / Dropbox 或独立备份盘）。</li>
                      <li>将该目录完整路径粘贴到下方输入框（留空则使用默认隔离目录）。</li>
                      <li>无需配置密钥；系统会自动在目录内建立 5 个标准化子目录，绝不写入任何 API Key。</li>
                    </ol>
                    <input
                      value={drCfg.obsidianVaultDir}
                      onChange={(e) => updateDr({ obsidianVaultDir: e.target.value })}
                      placeholder={dcInfo?.default_obsidian_dr_dir || "例如 D:\\Obsidian\\FCOS-DR-Vault"}
                      className="w-full px-2.5 py-1.5 rounded-lg bg-[#050B14] border border-slate-700 text-xs font-mono text-[#D7E2EC]"
                    />
                  </div>
                )}

                {needsNotion && (
                  <div className="rounded-lg border border-slate-800 bg-[#0A1625]/70 p-3 space-y-2">
                    <div className="font-bold text-[#00D9FF] flex items-center gap-1.5">
                      <Cloud className="w-3.5 h-3.5" /> Notion 云端容灾库配置（4 步）
                    </div>
                    <ol className="list-decimal list-inside text-[11px] text-[#94A8BE] space-y-1">
                      <li>访问 <code className="text-[#D7E2EC]">https://www.notion.so/profile/integrations</code> 新建一个 Internal Integration（命名如 FCOS-DR），勾选 Read / Update / Insert content 权限并复制 Secret Token。</li>
                      <li>在下方粘贴 Token 并点击「加密存入 DPAPI」：密钥仅存本机安全保险库，不落盘明文、不进迁移包。</li>
                      <li>在你的 Notion 工作区新建一个空白父页面（例如「FCOS 容灾中心」），点击页面右上角 <code className="text-[#D7E2EC]">··· → Connections → Add connections</code>，勾选刚才创建的 FCOS-DR。</li>
                      <li>复制该父页面的浏览器 URL 或 32 位页面 ID 粘贴到下方输入框。</li>
                    </ol>
                    <div className="flex gap-2">
                      <input
                        type="password"
                        value={notionTokenDraft}
                        onChange={(e) => setNotionTokenDraft(e.target.value)}
                        placeholder={
                          notionTokenSaved
                            ? "已加密保存于本机 DPAPI（如需更换请重新输入）"
                            : "粘贴 Notion Integration Token (ntn_... 或 secret_...)"
                        }
                        className="flex-1 px-2.5 py-1.5 rounded-lg bg-[#050B14] border border-slate-700 text-xs font-mono text-[#D7E2EC]"
                      />
                      <button
                        type="button"
                        disabled={!notionTokenDraft.trim()}
                        onClick={() => void handleSaveNotionToken()}
                        className="px-3 py-1.5 rounded-lg bg-emerald-500/20 border border-emerald-400/50 text-emerald-300 text-xs font-bold cursor-pointer shrink-0 disabled:opacity-45 disabled:cursor-not-allowed"
                      >
                        加密存入 DPAPI
                      </button>
                      {notionTokenSaved && (
                        <button
                          type="button"
                          onClick={() => void handleClearNotionToken()}
                          className="px-2.5 py-1.5 rounded-lg bg-rose-500/15 border border-rose-400/45 text-rose-300 text-xs font-bold cursor-pointer shrink-0"
                          title="显式清除已保存的 Notion Token"
                        >
                          清除
                        </button>
                      )}
                    </div>
                    <input
                      value={drCfg.notionParentPageInput}
                      onChange={(e) => updateDr({ notionParentPageInput: e.target.value })}
                      placeholder="粘贴已授权的 Notion 父页面 URL 或 32 位 Page ID"
                      className="w-full px-2.5 py-1.5 rounded-lg bg-[#050B14] border border-slate-700 text-xs font-mono text-[#D7E2EC]"
                    />
                  </div>
                )}

                <div className="flex items-center justify-between pt-1">
                  <button
                    type="button"
                    onClick={() => setWizardStep(1)}
                    className="px-3 py-1.5 rounded-lg border border-slate-700 text-[#8295A8] hover:text-[#D7E2EC] cursor-pointer"
                  >
                    ← 上一步
                  </button>
                  <button
                    type="button"
                    onClick={() => setWizardStep(3)}
                    className="px-3.5 py-1.5 rounded-lg bg-[#00D9FF]/20 border border-[#00D9FF]/50 text-[#00D9FF] font-bold cursor-pointer"
                  >
                    下一步：预览数据格式并一键建库 →
                  </button>
                </div>
              </div>
            )}

            {/* STEP 3: 标准化数据格式预览 & 一键建库 */}
            {wizardStep === 3 && (
              <div className="rounded-lg border border-slate-800 bg-[#050B14]/70 p-3 space-y-3 text-xs font-mono">
                <div className="flex items-center justify-between flex-wrap gap-2">
                  <span className="font-bold text-[#D7E2EC]">
                    第 3 步：标准容灾数据格式（4 大核心集合）与一键建库
                  </span>
                  <span className="text-[10px] text-[#8295A8]">
                    高频 K 线行情保留在本地迁移包，第三方库专注结构化业务与 AI 对话
                  </span>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse text-[11px]">
                    <thead>
                      <tr className="border-b border-slate-700/80 text-[#8295A8]">
                        <th className="py-1.5 pr-2">集合名称</th>
                        <th className="py-1.5 pr-2">Obsidian 目录</th>
                        <th className="py-1.5 pr-2">Notion Database</th>
                        <th className="py-1.5">标准字段 Schema</th>
                      </tr>
                    </thead>
                    <tbody>
                      {DR_SCHEMA_BLUEPRINT.map((col) => (
                        <tr key={col.key} className="border-b border-slate-800/70">
                          <td className="py-1.5 pr-2 font-bold text-[#D7E2EC] whitespace-nowrap">
                            {col.displayName}
                          </td>
                          <td className="py-1.5 pr-2 text-[#00D9FF] whitespace-nowrap">
                            {col.obsidianFolder}/
                          </td>
                          <td className="py-1.5 pr-2 text-emerald-300 whitespace-nowrap">
                            {col.notionDbTitle}
                          </td>
                          <td className="py-1.5 text-[#94A8BE]">{col.fields.join(", ")}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {needsNotion && Object.keys(drCfg.notionDatabaseIds).length > 0 && (
                  <div className="rounded-lg bg-emerald-500/10 border border-emerald-500/30 p-2 text-[10px] text-emerald-200">
                    已绑定 Notion 容灾表：{Object.entries(drCfg.notionDatabaseIds)
                      .map(([k, v]) => `${k}=${v.slice(0, 8)}...`)
                      .join(" · ")}
                  </div>
                )}

                <div className="flex items-center justify-between flex-wrap gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => setWizardStep(2)}
                    className="px-3 py-1.5 rounded-lg border border-slate-700 text-[#8295A8] hover:text-[#D7E2EC] cursor-pointer"
                  >
                    ← 上一步
                  </button>
                  <button
                    type="button"
                    disabled={drBusy}
                    onClick={() => void handleInitAndBuildSchemas()}
                    className="px-4 py-1.5 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/60 text-emerald-200 font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    {drBusy ? "正在初始化标准库结构..." : "一键创建标准容灾库结构"}
                  </button>
                </div>
              </div>
            )}

            {/* STEP 4: 连通性验真与增量同步 */}
            {wizardStep === 4 && (
              <div className="rounded-lg border border-slate-800 bg-[#050B14]/70 p-3 space-y-3 text-xs font-mono">
                <div className="flex items-center justify-between flex-wrap gap-2">
                  <span className="font-bold text-[#D7E2EC] flex items-center gap-1.5">
                    <ShieldCheck className="w-4 h-4 text-emerald-400" />
                    第 4 步：连通性验真与增量容灾同步
                  </span>
                  {drCfg.lastSyncAt && (
                    <span className="text-[10px] text-[#8295A8]">
                      最近同步：{new Date(drCfg.lastSyncAt).toLocaleString()}
                    </span>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={drBusy}
                    onClick={() => void handleRunSelftest()}
                    className="px-3 py-1.5 rounded-lg bg-[#00D9FF]/20 hover:bg-[#00D9FF]/30 border border-[#00D9FF]/50 text-[#00D9FF] font-bold cursor-pointer disabled:opacity-50"
                  >
                    {drBusy ? "校验中..." : "执行连通性与格式验真"}
                  </button>
                  <button
                    type="button"
                    disabled={drBusy}
                    onClick={() => void handleSyncNow()}
                    className="px-3 py-1.5 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/50 text-emerald-300 font-bold cursor-pointer disabled:opacity-50"
                  >
                    {drBusy ? "同步中..." : "立即执行增量容灾同步"}
                  </button>
                  <button
                    type="button"
                    onClick={() => updateDr({ autoSyncEnabled: !drCfg.autoSyncEnabled })}
                    className={`px-3 py-1.5 rounded-lg border font-bold cursor-pointer ${
                      drCfg.autoSyncEnabled
                        ? "bg-emerald-500/20 border-emerald-400 text-emerald-300"
                        : "bg-[#0A1625] border-slate-700 text-[#8295A8]"
                    }`}
                  >
                    {drCfg.autoSyncEnabled ? "自动增量容灾：已开启" : "自动增量容灾：已关闭"}
                  </button>
                </div>

                <div className="flex items-center justify-between pt-1">
                  <button
                    type="button"
                    onClick={() => setWizardStep(3)}
                    className="px-3 py-1.5 rounded-lg border border-slate-700 text-[#8295A8] hover:text-[#D7E2EC] cursor-pointer"
                  >
                    ← 返回查看格式
                  </button>
                  <button
                    type="button"
                    disabled={aiAdviceBusy}
                    onClick={() => void handleAskAiGuide()}
                    className="px-2.5 py-1 rounded-lg bg-purple-500/15 border border-purple-400/40 text-purple-200 text-[11px] flex items-center gap-1 cursor-pointer disabled:opacity-50"
                  >
                    <Bot className="w-3.5 h-3.5" />
                    {aiAdviceBusy ? "AI 诊断中..." : "AI 终端诊断当前状态"}
                  </button>
                </div>
              </div>
            )}

            {/* 报错 / 成功回显与 AI 终端指导输出 */}
            {lastDrError && (
              <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 p-2.5 text-xs font-mono text-rose-200">
                {lastDrError}
              </div>
            )}
            {lastDrMessage && !lastDrError && (
              <div className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 p-2.5 text-xs font-mono text-emerald-200">
                {lastDrMessage}
              </div>
            )}
            {aiAdviceText && (
              <div className="rounded-lg border border-purple-500/40 bg-purple-500/10 p-3 text-xs font-mono space-y-1.5">
                <div className="flex items-center justify-between text-purple-200 font-bold">
                  <span className="flex items-center gap-1.5">
                    <Bot className="w-3.5 h-3.5" /> AI 终端分步指导（{aiAdviceVia}）
                  </span>
                  <button
                    type="button"
                    onClick={() => setAiAdviceText("")}
                    className="text-[10px] opacity-70 hover:opacity-100 cursor-pointer"
                  >
                    收起
                  </button>
                </div>
                <pre className="whitespace-pre-wrap text-[11px] text-[#D7E2EC] leading-relaxed font-mono">
                  {aiAdviceText}
                </pre>
              </div>
            )}
          </div>
        )}
      </div>

      {/* 区块 3：安全危险区 —— 密码保护一键数据清零 */}
      <div className="rounded-xl border border-rose-500/35 bg-[#0A1625]/75 p-4 space-y-3">
        <div className="flex items-center justify-between flex-wrap gap-2">
          <div className="flex items-center gap-2">
            <Trash2 className="w-4 h-4 text-rose-400" />
            <h4 className="text-sm font-bold text-[#D7E2EC] font-mono">
              {pickLang(
                language,
                "数据清零与出厂重置（密码保护）",
                "Factory Data Reset (Password Protected)"
              )}
            </h4>
            <span
              className={`px-2 py-0.5 rounded-full text-[10px] font-mono border ${
                resetPwdStatus?.configured
                  ? "bg-emerald-500/15 border-emerald-500/30 text-emerald-300"
                  : "bg-amber-500/15 border-amber-500/30 text-amber-300"
              }`}
            >
              {resetPwdStatus?.configured ? "已启用密码锁" : "待设置清零密码"}
            </span>
          </div>
          {resetPwdStatus?.configured && (
            <button
              type="button"
              onClick={() => {
                setShowChangePwd((v) => !v);
                setResetErr("");
                setResetMsg("");
              }}
              className="px-2.5 py-1 rounded-lg border border-slate-700 text-[11px] font-mono text-[#94A8BE] hover:text-[#D7E2EC] cursor-pointer"
            >
              {showChangePwd ? "收起修改密码" : "修改清零密码"}
            </button>
          )}
        </div>

        <p className="text-[11px] text-[#94A8BE] font-mono leading-relaxed">
          一键清空本机全部业务数据（FCOS 情报库、预测与复盘记录、AI 终端会话、工作区快照、QTS 模拟盘账本/策略/因子/审批库与跨系统 Outbox），回到干净初始状态。
          清零密码经盐值迭代哈希后加密存放在 Windows DPAPI 安全保险库中，连续输错 5 次自动锁定 5 分钟。
        </p>

        {/* 未设置密码 或 主动修改密码 */}
        {(!resetPwdStatus?.configured || showChangePwd) && (
          <div className="rounded-lg border border-slate-800 bg-[#050B14]/70 p-3 space-y-2.5 text-xs font-mono">
            <div className="font-bold text-[#D7E2EC] flex items-center gap-1.5">
              <Lock className="w-3.5 h-3.5 text-amber-400" />
              {resetPwdStatus?.configured ? "修改清零保护密码" : "首次设置清零保护密码（至少 6 位）"}
            </div>
            {resetPwdStatus?.configured && (
              <input
                type="password"
                value={curPwdDraft}
                onChange={(e) => setCurPwdDraft(e.target.value)}
                placeholder="输入当前清零保护密码"
                className="w-full px-2.5 py-1.5 rounded-lg bg-[#0A1625] border border-slate-700 text-xs font-mono text-[#D7E2EC]"
              />
            )}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
              <input
                type="password"
                value={newPwdDraft}
                onChange={(e) => setNewPwdDraft(e.target.value)}
                placeholder="输入新密码（至少 6 位字符）"
                className="w-full px-2.5 py-1.5 rounded-lg bg-[#0A1625] border border-slate-700 text-xs font-mono text-[#D7E2EC]"
              />
              <input
                type="password"
                value={confirmPwdDraft}
                onChange={(e) => setConfirmPwdDraft(e.target.value)}
                placeholder="再次确认新密码"
                className="w-full px-2.5 py-1.5 rounded-lg bg-[#0A1625] border border-slate-700 text-xs font-mono text-[#D7E2EC]"
              />
            </div>
            <button
              type="button"
              disabled={pwdBusy}
              onClick={async () => {
                setResetErr("");
                setResetMsg("");
                if (newPwdDraft.trim().length < 6) {
                  setResetErr("密码长度至少需要 6 位字符");
                  return;
                }
                if (newPwdDraft.trim() !== confirmPwdDraft.trim()) {
                  setResetErr("两次输入的新密码不一致");
                  return;
                }
                setPwdBusy(true);
                try {
                  const res = await setResetPassword(
                    newPwdDraft.trim(),
                    resetPwdStatus?.configured ? curPwdDraft.trim() : undefined
                  );
                  if (res.ok) {
                    setCurPwdDraft("");
                    setNewPwdDraft("");
                    setConfirmPwdDraft("");
                    setShowChangePwd(false);
                    setResetMsg(res.message);
                    onToast(res.message);
                    const st = await getResetPasswordStatus();
                    setResetPwdStatus(st);
                  } else {
                    setResetErr(res.error || "保存清零密码失败");
                  }
                } finally {
                  setPwdBusy(false);
                }
              }}
              className="px-3.5 py-1.5 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/50 text-amber-200 font-bold cursor-pointer disabled:opacity-50"
            >
              {pwdBusy ? "正在加密写入 DPAPI..." : resetPwdStatus?.configured ? "保存新密码" : "启用清零保护密码"}
            </button>
          </div>
        )}

        {/* 已设置密码时显示一键清零执行区 */}
        {resetPwdStatus?.configured && (
          <div className="rounded-lg border border-rose-500/30 bg-rose-950/20 p-3 space-y-2.5 text-xs font-mono">
            <label className="flex items-center gap-2 text-[#D7E2EC] cursor-pointer select-none">
              <input
                type="checkbox"
                checked={resetBackupFirst}
                onChange={(e) => setResetBackupFirst(e.target.checked)}
                className="accent-emerald-400"
              />
              <span>清零前自动导出无凭据应急备份（.zip）到桌面（强烈推荐）</span>
            </label>
            <label className="flex items-center gap-2 text-rose-200 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={resetIncludeCreds}
                onChange={(e) => setResetIncludeCreds(e.target.checked)}
                className="accent-rose-500"
              />
              <span>同时清空 DPAPI 中的 API Key、券商模拟账号与 Notion 容灾令牌（彻底恢复出厂；清零密码本身保留）</span>
            </label>

            <div className="flex flex-col md:flex-row gap-2 pt-1">
              <input
                type="password"
                value={resetVerifyPwd}
                onChange={(e) => setResetVerifyPwd(e.target.value)}
                placeholder="输入清零保护密码以授权执行一键清零"
                className="flex-1 px-2.5 py-1.5 rounded-lg bg-[#050B14] border border-rose-500/40 text-xs font-mono text-[#D7E2EC]"
              />
              <button
                type="button"
                disabled={resetBusy || !resetVerifyPwd.trim()}
                onClick={async () => {
                  setResetErr("");
                  setResetMsg("");
                  setResetBusy(true);
                  try {
                    const res = await executeFactoryResetAllData({
                      password: resetVerifyPwd.trim(),
                      includeCredentials: resetIncludeCreds,
                      exportBackupFirst: resetBackupFirst,
                    });
                    if (!res.ok) {
                      setResetErr(res.error || "数据清零失败");
                      const st = await getResetPasswordStatus();
                      setResetPwdStatus(st);
                      return;
                    }
                    clearBrowserStorageForReset(resetIncludeCreds);
                    const doneNote = res.backup_path
                      ? `${res.message}。应急备份已存至：${res.backup_path}，系统即将自动刷新。`
                      : `${res.message}，系统即将自动刷新。`;
                    setResetMsg(doneNote);
                    setResetVerifyPwd("");
                    onToast(doneNote);
                    window.setTimeout(() => {
                      window.location.reload();
                    }, 1500);
                  } finally {
                    setResetBusy(false);
                  }
                }}
                className="px-4 py-1.5 rounded-lg bg-rose-600/80 hover:bg-rose-600 border border-rose-400/60 text-white font-bold flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-45 shrink-0"
              >
                <Trash2 className="w-3.5 h-3.5" />
                {resetBusy ? "正在停止引擎并清零..." : "一键清零全部数据"}
              </button>
            </div>
          </div>
        )}

        {resetErr && (
          <div className="rounded-lg border border-rose-500/45 bg-rose-500/15 p-2.5 text-xs font-mono text-rose-200 flex items-center gap-1.5">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
            <span>{resetErr}</span>
          </div>
        )}
        {resetMsg && !resetErr && (
          <div className="rounded-lg border border-emerald-500/45 bg-emerald-500/15 p-2.5 text-xs font-mono text-emerald-200 flex items-center gap-1.5">
            <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
            <span>{resetMsg}</span>
          </div>
        )}
      </div>
      {extraCard ?? null}
    </div>
  );
}
