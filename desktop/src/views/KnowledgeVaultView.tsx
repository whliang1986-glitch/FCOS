import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import {
  BookOpen,
  Bot,
  Brain,
  Clock,
  FolderOpen,
  FolderSync,
  Globe,
  Link2,
  Plus,
  Search,
  Sparkles,
  Target,
  Trash2,
  Upload,
} from "lucide-react";
import { BriefingEntry, GraphRelationItem, UniverseAsset } from "../data/fcosData";
import { recordEditLog } from "../utils/editHistory";
import { AppLanguage, pickLang } from "../i18n/translations";
import { consolidateDailyJournalNotes, getTodayEtDate } from "../utils/autopilotSop";
import {
  buildTickerBacklinks,
  collectLocalFcosKnowledgeDocs,
  searchDocsBm25,
} from "../utils/bm25Search";
import {
  fetchCleanArticleText,
  getMarkdownVaultInfo,
  openMarkdownVaultDir,
  scanLocalMarkdownVaultDocs,
  syncLocalMarkdownVault,
} from "../utils/localVault";
import { autoDiscoverFactorsWithAgent } from "../utils/intelScanner";
import { fetchQtsLearningFeedback } from "../utils/qtsBridge";
import {
  AgentCalibrationPlaybook,
  distillAgentPlaybook,
  loadCalibrationPlaybook,
  loadLearnedExperiences,
  pruneLearnedExperienceByNoteId,
  STORAGE_EXP_KEY,
  StoredExperienceItem,
} from "../utils/agentLearning";
import type { DailyMarketNote } from "./MarketIntelView";

export interface KnowledgeDocItem {
  id: string;
  title: string;
  ticker: string;
  category: "财报披露" | "产业链调研" | "宏观纪要" | "复盘档案";
  date: string;
  summary: string;
}

type VaultFolderId = "exp_bank" | "daily_archive" | "research_docs" | "backlinks";

interface KnowledgeVaultViewProps {
  language?: AppLanguage;
  assets: UniverseAsset[];
  relations: GraphRelationItem[];
  onClickTicker: (ticker: string) => void;
  onToast?: (msg: string) => void;
}

function todayStr(): string {
  return getTodayEtDate();
}

export function KnowledgeVaultView({
  language = "zh-CN",
  assets,
  onClickTicker,
  onToast,
}: KnowledgeVaultViewProps) {
  const [activeFolder, setActiveFolder] = useState<VaultFolderId>(() => {
    const saved = localStorage.getItem("fcos_kv_active_folder");
    if (
      saved === "exp_bank" ||
      saved === "daily_archive" ||
      saved === "research_docs" ||
      saved === "backlinks"
    ) {
      try {
        localStorage.removeItem("fcos_kv_active_folder");
      } catch {
        // ignore
      }
      return saved;
    }
    return "exp_bank";
  });
  const [vaultMdCount, setVaultMdCount] = useState<number>(0);
  const [vaultSyncBusy, setVaultSyncBusy] = useState(false);
  const [selectedBacklinkTicker, setSelectedBacklinkTicker] = useState<string>(() =>
    assets[0]?.ticker?.toUpperCase() || "NVDA"
  );

  useEffect(() => {
    void getMarkdownVaultInfo().then((info) => {
      if (info?.ok) setVaultMdCount(info.total_md_files);
    });
  }, []);

  const handleSyncMdVault = async () => {
    if (vaultSyncBusy) return;
    setVaultSyncBusy(true);
    try {
      const info = await syncLocalMarkdownVault();
      if (info?.ok) {
        setVaultMdCount(info.total_md_files);
        onToast?.(
          pickLang(
            language,
            `已同步本地 Obsidian Markdown Vault（本次更新 ${info.files_written} 篇，累计 ${info.total_md_files} 篇 .md）`,
            `Synced Local Markdown Vault (${info.files_written} updated, ${info.total_md_files} .md total)`
          )
        );
      } else {
        onToast?.(pickLang(language, "请在桌面端 FCOS.exe 中使用本地 Markdown Vault 落盘", "Local Markdown Vault requires desktop app"));
      }
    } finally {
      setVaultSyncBusy(false);
    }
  };

  const handleOpenMdVault = async () => {
    const dir = await openMarkdownVaultDir();
    if (!dir) {
      onToast?.(pickLang(language, "未能打开本地 Vault 目录", "Could not open Vault folder"));
    }
  };
  const [docs, setDocs] = useState<KnowledgeDocItem[]>(() => {
    try {
      const saved = localStorage.getItem("fcos_knowledge_items_v2");
      if (saved) return JSON.parse(saved) as KnowledgeDocItem[];
    } catch {
      // ignore
    }
    return [];
  });

  const [experiences, setExperiences] = useState<StoredExperienceItem[]>(() =>
    loadLearnedExperiences()
  );
  const [dailyNotes, setDailyNotes] = useState<DailyMarketNote[]>(() => {
    try {
      const saved = localStorage.getItem("fcos_daily_market_journal_v1");
      if (saved) return consolidateDailyJournalNotes(JSON.parse(saved) as DailyMarketNote[]);
    } catch {
      // ignore
    }
    return [];
  });
  const [playbook, setPlaybook] = useState<AgentCalibrationPlaybook>(() =>
    loadCalibrationPlaybook()
  );

  const [asOfDate, setAsOfDate] = useState(() => todayStr());
  const lastAutoDateRef = useRef(todayStr());
  useEffect(() => {
    const id = window.setInterval(() => {
      const nextToday = todayStr();
      if (nextToday !== lastAutoDateRef.current) {
        const prevToday = lastAutoDateRef.current;
        lastAutoDateRef.current = nextToday;
        setAsOfDate((cur) => (cur === prevToday ? nextToday : cur));
        setNewDate((cur) => (cur === prevToday ? nextToday : cur));
      }
    }, 60_000);
    return () => window.clearInterval(id);
  }, []);
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);
  const [showAddForm, setShowAddForm] = useState(false);
  const [showClipForm, setShowClipForm] = useState(false);
  const [clipUrl, setClipUrl] = useState("");
  const [clipTicker, setClipTicker] = useState("");
  const [clipBusy, setClipBusy] = useState(false);
  const [factorBusy, setFactorBusy] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newTicker, setNewTicker] = useState("");
  const [newCat, setNewCat] = useState<KnowledgeDocItem["category"]>("产业链调研");
  const [newDate, setNewDate] = useState(() => todayStr());
  const [newSummary, setNewSummary] = useState("");
  const [agentCmd, setAgentCmd] = useState("");

  // Experience folder filter & manual entry
  const [expFilter, setExpFilter] = useState<"all" | "gaps" | "hits">("all");
  const [showAddExp, setShowAddExp] = useState(false);
  const [expTickers, setExpTickers] = useState("NVDA, SPY");
  const [expHitStatus, setExpHitStatus] = useState<"hit" | "partial" | "miss">("partial");
  const [expLesson, setExpLesson] = useState("");
  const [learningBusy, setLearningBusy] = useState(false);
  const [importBusy, setImportBusy] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const persistDocs = (next: KnowledgeDocItem[]) => {
    setDocs(next);
    try {
      localStorage.setItem("fcos_knowledge_items_v2", JSON.stringify(next));
    } catch {
      onToast?.("本地缓存接近配额上限：已保留当前会话内容并同步写入本地 Markdown Vault 磁盘目录");
    }
    void syncLocalMarkdownVault().then((info) => {
      if (info?.ok) setVaultMdCount(info.total_md_files);
    });
  };

  const persistExps = (next: StoredExperienceItem[]) => {
    setExperiences(next);
    try {
      localStorage.setItem(STORAGE_EXP_KEY, JSON.stringify(next));
    } catch {
      onToast?.("经验库本地缓存已接近上限，建议定期归档旧条目");
    }
    setPlaybook(loadCalibrationPlaybook());
    window.dispatchEvent(new Event("fcos-module-sync"));
    void syncLocalMarkdownVault().then((info) => {
      if (info?.ok) setVaultMdCount(info.total_md_files);
    });
  };

  const persistDailyNotes = (next: DailyMarketNote[]) => {
    setDailyNotes(next);
    try {
      localStorage.setItem("fcos_daily_market_journal_v1", JSON.stringify(next));
    } catch {
      onToast?.("复盘日志缓存已接近上限，完整记录已落盘至 Markdown Vault");
    }
    window.dispatchEvent(new Event("fcos-module-sync"));
    void syncLocalMarkdownVault().then((info) => {
      if (info?.ok) setVaultMdCount(info.total_md_files);
    });
  };

  useEffect(() => {
    const syncAll = () => {
      try {
        const savedDocs = localStorage.getItem("fcos_knowledge_items_v2");
        if (savedDocs) setDocs(JSON.parse(savedDocs) as KnowledgeDocItem[]);
        setExperiences(loadLearnedExperiences());
        const savedNotes = localStorage.getItem("fcos_daily_market_journal_v1");
        if (savedNotes) setDailyNotes(consolidateDailyJournalNotes(JSON.parse(savedNotes) as DailyMarketNote[]));
        setPlaybook(loadCalibrationPlaybook());
        const targetFolder = localStorage.getItem("fcos_kv_active_folder");
        if (
          targetFolder === "exp_bank" ||
          targetFolder === "daily_archive" ||
          targetFolder === "research_docs" ||
          targetFolder === "backlinks"
        ) {
          setActiveFolder(targetFolder);
          localStorage.removeItem("fcos_kv_active_folder");
        }
      } catch {
        // ignore
      }
    };
    window.addEventListener("fcos-module-sync", syncAll);
    return () => window.removeEventListener("fcos-module-sync", syncAll);
  }, []);

  const handleLearnExperiences = async () => {
    if (learningBusy) return;
    setLearningBusy(true);
    try {
      // 同步拉取 QTS 真实交易归因、0DTE 胜率与 Qlib 漂移预警，一并反哺给智能体学习
      const qtsFb = await fetchQtsLearningFeedback().catch(() => null);
      const pb = await distillAgentPlaybook(undefined, undefined, {
        includeDocuments: true,
        qtsFeedback: qtsFb,
      });
      setPlaybook(pb);
      setExperiences(loadLearnedExperiences());
      recordEditLog(
        "知识资料库 · 联合深度学习",
        `智能体已学习 ${pb.learnedCount} 条经验 + ${pb.learnedDocCount ?? 0} 份文档${qtsFb?.lessons?.length ? ` + ${qtsFb.lessons.length} 条 QTS 实盘反馈` : ""} (${pb.learnedVia})`
      );
      onToast?.(
        `深度学习完成（${pb.learnedVia}）：内化 ${pb.learnedCount} 条经验 + ${pb.learnedDocCount ?? 0} 份文档${qtsFb?.lessons?.length ? " + QTS 实盘归因" : ""}`
      );
    } catch (err) {
      onToast?.(`联合深度学习失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLearningBusy(false);
    }
  };

  /** 本地文件批量导入（.md / .txt / .csv / 文本层 .pdf），自动识别关联标的并切片入库供智能体学习。 */
  const handleImportLocalFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0 || importBusy) return;
    setImportBusy(true);
    try {
      const knownTickers = new Set(assets.map((a) => a.ticker.trim().toUpperCase()));
      const imported: KnowledgeDocItem[] = [];
      let skippedBinaryPdf = 0;

      for (const file of Array.from(fileList).slice(0, 12)) {
        const lowerName = file.name.toLowerCase();
        let text = "";
        if (lowerName.endsWith(".pdf")) {
          const buf = await file.arrayBuffer();
          const rawLatin = new TextDecoder("latin1").decode(buf);
          // 提取 PDF 文本层括号字符串 `(text) Tj` / `TJ` 与可读 UTF-8 段落（纯零依赖轻量方案）
          const chunks: string[] = [];
          const parenRe = /\(([^()\\]{3,180})\)\s*Tj/g;
          let m: RegExpExecArray | null;
          while ((m = parenRe.exec(rawLatin)) !== null && chunks.length < 400) {
            const clean = m[1].replace(/[^\x20-\x7E\u4e00-\u9fff]+/g, " ").trim();
            if (clean.length >= 3) chunks.push(clean);
          }
          text = chunks.join(" ").replace(/\s+/g, " ").trim();
          if (text.length < 40) {
            skippedBinaryPdf += 1;
            continue;
          }
        } else {
          text = (await file.text()).trim();
        }
        if (!text) continue;

        const stem = file.name.replace(/\.[^.]+$/, "");
        const upperAll = `${stem} ${text.slice(0, 1200)}`.toUpperCase();
        const matchedTks = Array.from(knownTickers).filter((tk) =>
          new RegExp(`(?:^|[^A-Z0-9])${tk.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:$|[^A-Z0-9])`).test(upperAll)
        );
        imported.push({
          id: `imp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          title: stem.slice(0, 120),
          ticker: matchedTks.slice(0, 4).join(", ") || "MACRO",
          category: lowerName.includes("10-k") || lowerName.includes("10-q") || lowerName.includes("财报") ? "财报披露" : "产业链调研",
          date: todayStr(),
          summary: text.slice(0, 8000),
        });
      }

      if (imported.length > 0) {
        persistDocs([...imported, ...docs]);
        setActiveFolder("research_docs");
        recordEditLog("知识资料库 · 文档导入", `导入 ${imported.length} 份本地文档供智能体学习`);
        onToast?.(
          `已导入 ${imported.length} 份文档入库（BM25 已切片索引；点击「深度学习」可立即提炼为智能体长期方法论）` +
            (skippedBinaryPdf > 0 ? `；另有 ${skippedBinaryPdf} 份扫描/压缩 PDF 建议另存为 .md/.txt 导入` : "")
        );
      } else if (skippedBinaryPdf > 0) {
        onToast?.("检测到加密/压缩流 PDF，请复制正文或导出为 .md / .txt 后导入");
      }
    } catch (err) {
      onToast?.(`导入本地文档失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setImportBusy(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  /** 从本地 Obsidian / Research Vault 目录反向回读用户新增的 .md/.txt 笔记。 */
  const handleScanVaultBack = async () => {
    if (vaultSyncBusy) return;
    setVaultSyncBusy(true);
    try {
      const res = await scanLocalMarkdownVaultDocs();
      if (!res?.ok) {
        onToast?.(res?.error || "请在桌面端 FCOS.exe 中使用 Vault 双向回读");
        return;
      }
      if (res.docs.length === 0) {
        onToast?.(`已扫描 Vault (${res.vault_dir})，暂无新增外部 .md/.txt 笔记（可将研报放入 inbox 目录）`);
        return;
      }
      const existingIds = new Set(docs.map((d) => d.id));
      const fresh: KnowledgeDocItem[] = res.docs
        .filter((d) => !existingIds.has(d.id))
        .map((d) => ({
          id: d.id,
          title: d.title,
          ticker: d.ticker || "MACRO",
          category: (["财报披露", "产业链调研", "宏观纪要", "复盘档案"].includes(d.category)
            ? d.category
            : "产业链调研") as KnowledgeDocItem["category"],
          date: d.date || todayStr(),
          summary: d.summary,
        }));
      if (fresh.length > 0) {
        persistDocs([...fresh, ...docs]);
        setActiveFolder("research_docs");
        recordEditLog("知识资料库 · Vault 回读", `从本地 Vault 反向导入 ${fresh.length} 篇 Obsidian/Markdown 笔记`);
        onToast?.(`已从本地 Vault 反向导入 ${fresh.length} 篇笔记，智能体已可检索学习`);
      } else {
        onToast?.(`Vault 中 ${res.docs.length} 篇外部笔记均已在库内`);
      }
    } finally {
      setVaultSyncBusy(false);
    }
  };

  const handleAddDoc = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTitle.trim()) return;
    const item: KnowledgeDocItem = {
      id: `doc-${Date.now()}`,
      title: newTitle.trim(),
      ticker: newTicker.trim().toUpperCase() || "MACRO",
      category: newCat,
      date: newDate,
      summary: newSummary.trim() || "手动录入知识资料条目",
    };
    persistDocs([item, ...docs]);
    recordEditLog("知识资料库", `新增资料「${item.title}」($${item.ticker})`);
    onToast?.(`已添加知识资料「${item.title}」`);
    setNewTitle("");
    setNewTicker("");
    setNewSummary("");
    setShowAddForm(false);
    setActiveFolder("research_docs");
  };

  const handleAddExperience = (e: React.FormEvent) => {
    e.preventDefault();
    if (!expLesson.trim()) return;
    const entry: StoredExperienceItem = {
      id: `exp-kv-${Date.now()}`,
      date: todayStr(),
      agentName: "人工提炼录入",
      tickers: expTickers.trim().toUpperCase() || "US EQUITY",
      hitStatus: expHitStatus,
      sourceType: "manual",
      lesson: expLesson.trim(),
    };
    persistExps([entry, ...experiences]);
    recordEditLog("复盘经验集中库", `新增经验规则 (${entry.tickers})`);
    onToast?.("已存入「复盘经验集中库」，智能体将在后续预判中自动引用");
    setExpLesson("");
    setShowAddExp(false);
  };

  const handleAgentExecute = (e: React.FormEvent) => {
    e.preventDefault();
    const raw = agentCmd.trim();
    if (!raw) return;
    const low = raw.toLowerCase();
    if (
      (raw.includes("学习") && raw.includes("经验")) ||
      low.includes("learn") ||
      low.includes("distill")
    ) {
      setAgentCmd("");
      handleLearnExperiences();
      return;
    }
    if (raw.includes("清空") || /\bCLEAR\b/.test(raw.toUpperCase())) {
      if (!window.confirm("确认清空投研资料目录中的全部条目吗？此操作不可撤销。")) {
        setAgentCmd("");
        return;
      }
      persistDocs([]);
      recordEditLog("智能体 · 知识库", "执行指令清空投研资料库");
      onToast?.(
        pickLang(language, "智能体已清空投研资料目录", "Agent cleared research documents folder")
      );
      setAgentCmd("");
      return;
    }
    const STOP = new Set([
      "ADD",
      "SAVE",
      "NOTE",
      "DOC",
      "DOCS",
      "LEARN",
      "FOR",
      "THE",
      "AND",
      "ABOUT",
      "MEMO",
      "REPORT",
    ]);
    const matched = (raw.match(/\b[A-Z]{2,5}\b/g) ?? []).filter((t) => !STOP.has(t));
    const tk = matched[0] ?? "MACRO";
    const item: KnowledgeDocItem = {
      id: `doc-${Date.now()}`,
      title: raw,
      ticker: tk,
      category: "产业链调研",
      date: asOfDate,
      summary: `由智能体根据指令「${raw}」自动归档入库的知识资料记录。`,
    };
    persistDocs([item, ...docs]);
    recordEditLog("智能体 · 知识库", `自动归档资料「${item.title}」`);
    onToast?.("智能体已录入知识资料");
    setAgentCmd("");
    setActiveFolder("research_docs");
  };

  const qLower = query.trim().toLowerCase();

  const expsAsOf = useMemo(
    () => experiences.filter((e) => e.date <= asOfDate),
    [experiences, asOfDate]
  );

  const visibleExps = useMemo(() => {
    return expsAsOf.filter((e) => {
      if (expFilter === "gaps" && e.hitStatus === "hit") return false;
      if (expFilter === "hits" && e.hitStatus !== "hit") return false;
      if (qLower) {
        return (
          e.lesson.toLowerCase().includes(qLower) ||
          e.tickers.toLowerCase().includes(qLower) ||
          e.agentName.toLowerCase().includes(qLower)
        );
      }
      return true;
    });
  }, [expsAsOf, expFilter, qLower]);

  const effectivePlaybook = useMemo(() => {
    const isHistorical = asOfDate < todayStr();
    if (!isHistorical) return playbook;
    const gapCount = expsAsOf.filter((e) => e.hitStatus !== "hit").length;
    return {
      ...playbook,
      learnedCount: expsAsOf.length,
      gapCount,
      summary:
        expsAsOf.length > 0
          ? `截至 ${asOfDate} 已沉淀 ${expsAsOf.length} 条历史复盘经验（含 ${gapCount} 条偏差反思，严格隔离该日期之后数据）。`
          : `截至 ${asOfDate} 尚无复盘经验沉淀。`,
      rules: expsAsOf
        .slice(0, 4)
        .map((e) => `[${e.hitStatus === "hit" ? "命中规律" : "偏差反思"}·${e.tickers}] ${e.lesson}`),
    };
  }, [asOfDate, expsAsOf, playbook]);

  const visibleDailyNotes = useMemo(() => {
    return dailyNotes.filter((n) => {
      if (n.date > asOfDate) return false;
      if (qLower) {
        return (
          n.prediction.toLowerCase().includes(qLower) ||
          n.analysis.toLowerCase().includes(qLower) ||
          n.tickers.toLowerCase().includes(qLower) ||
          (n.reviewSummary ?? "").toLowerCase().includes(qLower) ||
          (n.lessonNote ?? "").toLowerCase().includes(qLower)
        );
      }
      return true;
    });
  }, [dailyNotes, asOfDate, qLower]);

  const visibleDocs = useMemo(() => {
    return docs.filter((d) => {
      if (d.date > asOfDate) return false;
      if (qLower) {
        return (
          d.title.toLowerCase().includes(qLower) ||
          d.ticker.toLowerCase().includes(qLower) ||
          d.summary.toLowerCase().includes(qLower)
        );
      }
      return true;
    });
  }, [docs, asOfDate, qLower]);

  const allIndexedDocs = useMemo(() => {
    void experiences;
    void dailyNotes;
    void docs;
    return collectLocalFcosKnowledgeDocs().filter((d) => !d.date || d.date <= asOfDate);
  }, [experiences, dailyNotes, docs, asOfDate]);

  const bm25Hits = useMemo(() => {
    if (!deferredQuery.trim()) return [];
    return searchDocsBm25(allIndexedDocs, deferredQuery, 12);
  }, [allIndexedDocs, deferredQuery]);

  const handleClipCleanArticle = async () => {
    const rawUrl = clipUrl.trim();
    if (!rawUrl || clipBusy) return;
    setClipBusy(true);
    try {
      const cleaned = await fetchCleanArticleText(rawUrl);
      if (!cleaned?.ok || !cleaned.markdown.trim()) {
        onToast?.(cleaned?.error || "网页正文清洗失败（仅允许公网 HTTPS，已拦截非正文/内网链接）");
        return;
      }
      const item: KnowledgeDocItem = {
        id: `clip-${Date.now()}`,
        title: cleaned.title || rawUrl,
        ticker: clipTicker.trim().toUpperCase() || "MACRO",
        category: "产业链调研",
        date: todayStr(),
        summary: `${cleaned.markdown.slice(0, 1200)}\n\n来源: ${cleaned.url}`,
      };
      persistDocs([item, ...docs]);
      setClipUrl("");
      setClipTicker("");
      setShowClipForm(false);
      setActiveFolder("research_docs");
      recordEditLog("网页正文干净剪藏", `已提取 ${cleaned.char_count} 字入库并同步至 .md Vault：${item.title}`);
      onToast?.(`已干净剪藏入库（${cleaned.char_count} 字）并同步 .md Vault`);
    } finally {
      setClipBusy(false);
    }
  };

  const handleTriggerFactorDiscovery = async () => {
    if (factorBusy) return;
    setFactorBusy(true);
    try {
      let cachedBriefs: BriefingEntry[] = [];
      try {
        const s = localStorage.getItem("fcos_briefings_v2");
        const parsed = s ? JSON.parse(s) : [];
        if (Array.isArray(parsed)) cachedBriefs = parsed as BriefingEntry[];
      } catch {
        // ignore
      }
      const summary = await autoDiscoverFactorsWithAgent(cachedBriefs, true);
      if (!summary) {
        onToast?.("AI 因子挖掘未执行（请确认 QTS 后端在线且已入湖日线行情）");
        return;
      }
      onToast?.(summary);
    } finally {
      setFactorBusy(false);
    }
  };

  const backlinkTickers = useMemo(() => {
    const set = new Set<string>(assets.map((a) => a.ticker.toUpperCase()));
    for (const d of allIndexedDocs) {
      for (const t of d.tickers) set.add(t);
    }
    return Array.from(set).slice(0, 24);
  }, [assets, allIndexedDocs]);

  const backlinkItems = useMemo(
    () => buildTickerBacklinks(selectedBacklinkTicker, allIndexedDocs),
    [selectedBacklinkTicker, allIndexedDocs]
  );

  const folders: {
    id: VaultFolderId;
    name: string;
    desc: string;
    count: number;
    badge: string;
    tone: string;
  }[] = [
    {
      id: "exp_bank",
      name: pickLang(language, "复盘经验集中库", "Review Experience Bank", "振り返り経験集約庫", "複盤經驗集中庫"),
      desc: pickLang(language, "默认文件夹 · 供智能体学习校准", "Default · Used for agent calibration", "標準 · AI学習キャリブレーション用", "預設資料夾 · 供智能體學習校準"),
      count: visibleExps.length,
      badge: pickLang(language, "经验学习", "Lessons", "学習", "經驗學習"),
      tone: "text-[var(--accent-amber)]",
    },
    {
      id: "daily_archive",
      name: pickLang(language, "每日行情预判与复盘档案", "Daily Forecast & Review Archive", "日次予想・振り返りアーカイブ", "每日行情預判與複盤檔案"),
      desc: pickLang(language, "默认文件夹 · 历史预判与收盘复盘", "Default · Historical forecasts & reviews", "標準 · 過去予想と引け後レビュー", "預設資料夾 · 歷史預判與收盤複盤"),
      count: visibleDailyNotes.length,
      badge: pickLang(language, "历史档案", "Archive", "アーカイブ", "歷史檔案"),
      tone: "text-[var(--accent-purple)]",
    },
    {
      id: "research_docs",
      name: pickLang(language, "投研资料与纪要库", "Research Notes & Filings Vault", "リサーチ資料・議事録庫", "投研資料與紀要庫"),
      desc: pickLang(language, "默认文件夹 · 研报 / 财报 / 产业链", "Default · Reports / Filings / Supply Chain", "標準 · レポート / 決算 / サプライチェーン", "預設資料夾 · 研報 / 財報 / 產業鏈"),
      count: visibleDocs.length,
      badge: pickLang(language, "研究文档", "Docs", "資料", "研究文檔"),
      tone: "text-[var(--accent-cyan)]",
    },
    {
      id: "backlinks",
      name: pickLang(language, "[[标的]] 双向反向链接", "[[Ticker]] Backlinks", "[[銘柄]] バックリンク", "[[標的]] 雙向反向連結"),
      desc: pickLang(language, "Obsidian 风格 · 跨全库反查标的关联记录", "Cross-vault ticker backlinks", "全庫横断の銘柄リンク集計", "Obsidian 風格 · 跨全庫反查標的關聯"),
      count: backlinkItems.length,
      badge: `[[${selectedBacklinkTicker}]]`,
      tone: "text-emerald-400",
    },
  ];

  return (
    <div className="flex flex-col gap-0.5 h-full overflow-hidden">
      {/* Top Bar */}
      <div className="nexus-panel nexus-panel-active rounded-xl p-3 flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2.5">
          <Clock className="w-4 h-4 text-[var(--accent-cyan)]" />
          <div>
            <div className="text-xs font-mono font-bold text-[var(--accent-cyan)]">
              {pickLang(
                language,
                "KNOWLEDGE VAULT // 知识资料库（含复盘经验集中库与每日预判复盘档案）",
                "KNOWLEDGE VAULT // Experience Library & Daily Analysis Archive",
                "KNOWLEDGE VAULT // ナレッジ庫（経験集約・日次アーカイブ）",
                "KNOWLEDGE VAULT // 知識資料庫（含複盤經驗集中庫與每日預判複盤檔案）"
              )}
            </div>
            <div className="text-[11px] text-[var(--text-muted)]">
              同步承接「每日行情分析」沉淀的复盘经验、历史盘前预判与收盘复盘，并供全系统智能体统一学习调用
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-[var(--text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={pickLang(language, "检索经验 / 档案 / 代码...", "Search...", "検索...", "檢索...")}
              className="pl-8 pr-3 py-1.5 w-48 rounded-lg bg-[var(--bg-elevated)] border border-[var(--border-subtle)] text-xs text-[var(--text-primary)] focus:outline-none"
            />
          </div>
          <input
            type="date"
            value={asOfDate}
            onChange={(e) => setAsOfDate(e.target.value)}
            className="px-2.5 py-1.5 rounded-lg bg-[var(--bg-elevated)] border border-[var(--border-subtle)] text-xs font-mono text-[var(--accent-cyan)]"
            title="防前视截止日期"
          />
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept=".md,.markdown,.txt,.csv,.pdf"
            className="hidden"
            onChange={(e) => void handleImportLocalFiles(e.target.files)}
          />
          <button
            type="button"
            disabled={importBusy}
            onClick={() => fileInputRef.current?.click()}
            className="px-2.5 py-1.5 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 border border-amber-400/45 text-amber-300 text-xs font-mono flex items-center gap-1 cursor-pointer disabled:opacity-50"
            title="批量导入本地 .md / .txt / .csv / 文本层 .pdf 研报与交易笔记，切片入库供智能体学习"
          >
            <Upload className="w-3.5 h-3.5" />
            {importBusy ? "导入中..." : "导入文档"}
          </button>
          <button
            type="button"
            disabled={vaultSyncBusy}
            onClick={() => void handleScanVaultBack()}
            className="px-2.5 py-1.5 rounded-lg bg-teal-500/15 hover:bg-teal-500/25 border border-teal-400/45 text-teal-300 text-xs font-mono flex items-center gap-1 cursor-pointer disabled:opacity-50"
            title="反向扫描本地 Markdown/Obsidian Vault 目录中的新增笔记并同步进智能体记忆"
          >
            <BookOpen className="w-3.5 h-3.5" />
            回读 Vault
          </button>
          <button
            type="button"
            disabled={vaultSyncBusy}
            onClick={() => void handleSyncMdVault()}
            className="px-2.5 py-1.5 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-400/45 text-emerald-300 text-xs font-mono flex items-center gap-1 cursor-pointer disabled:opacity-50"
            title="将复盘、经验、研报与高优情报双写落盘为标准 Obsidian Markdown 文件（零密钥）"
          >
            <FolderSync className="w-3.5 h-3.5" />
            {vaultSyncBusy
              ? pickLang(language, "同步中...", "Syncing...")
              : pickLang(language, `同步 .md Vault (${vaultMdCount})`, `Sync .md (${vaultMdCount})`)}
          </button>
          <button
            type="button"
            onClick={() => void handleOpenMdVault()}
            className="px-2 py-1.5 rounded-lg bg-[var(--bg-elevated)] hover:border-[#00D9FF]/50 border border-[var(--border-subtle)] text-[var(--text-secondary)] text-xs font-mono flex items-center gap-1 cursor-pointer"
            title="在资源管理器中打开 %LOCALAPPDATA%\\FCOS\\vault"
          >
            <FolderOpen className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            disabled={factorBusy}
            onClick={() => void handleTriggerFactorDiscovery()}
            className="px-2.5 py-1.5 rounded-lg bg-violet-500/15 hover:bg-violet-500/25 border border-violet-400/45 text-violet-300 text-xs font-mono flex items-center gap-1 cursor-pointer disabled:opacity-50"
            title="基于最新已核验情报与历史回测，让智能体自动筛选并添加有效量化因子至 QTS 因子库"
          >
            <Sparkles className="w-3.5 h-3.5" />
            {factorBusy
              ? pickLang(language, "挖掘中...", "Mining...")
              : pickLang(language, "AI 因子挖掘", "AI Factors")}
          </button>
          <button
            type="button"
            onClick={() => {
              setShowClipForm((v) => !v);
              setShowAddForm(false);
            }}
            className="px-2.5 py-1.5 rounded-lg bg-sky-500/15 hover:bg-sky-500/25 border border-sky-400/45 text-sky-300 text-xs font-mono flex items-center gap-1 cursor-pointer"
            title="使用 Rust 静态正文清洗器（零 JS 执行 / 阻断 SSRF 与提示注入）剪藏公网 HTTPS 研报/新闻"
          >
            <Globe className="w-3.5 h-3.5" />
            {pickLang(language, "网页剪藏", "Web Clip")}
          </button>
          <button
            type="button"
            onClick={() => {
              setShowAddForm((v) => !v);
              setShowClipForm(false);
            }}
            className="px-2.5 py-1.5 rounded-lg bg-[#00D9FF]/20 hover:bg-[#00D9FF]/30 border border-[#00D9FF]/50 text-[var(--accent-cyan)] text-xs font-mono flex items-center gap-1 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" /> 新增资料
          </button>
        </div>
      </div>

      {/* Rust 静态网页正文干净剪藏条（零 JS 执行、防提示注入、直落 .md Vault） */}
      {showClipForm && (
        <div className="nexus-panel rounded-xl p-3 flex flex-wrap items-center gap-2 shrink-0 border border-sky-400/40">
          <input
            type="url"
            value={clipUrl}
            onChange={(e) => setClipUrl(e.target.value)}
            placeholder="粘贴公网 https:// 研报或新闻链接（Rust 静态清洗正文，不执行网页脚本）"
            className="flex-1 min-w-[260px] px-2.5 py-1.5 rounded bg-[var(--bg-elevated)] border border-[var(--border-subtle)] text-xs font-mono text-[var(--text-primary)]"
          />
          <input
            type="text"
            value={clipTicker}
            onChange={(e) => setClipTicker(e.target.value)}
            placeholder="关联标的 (如 NVDA)"
            className="w-32 px-2.5 py-1.5 rounded bg-[var(--bg-elevated)] border border-[var(--border-subtle)] text-xs font-mono text-[var(--text-primary)]"
          />
          <button
            type="button"
            disabled={clipBusy || !clipUrl.trim()}
            onClick={() => void handleClipCleanArticle()}
            className="px-3 py-1.5 rounded bg-sky-600 hover:bg-sky-500 text-white text-xs font-mono cursor-pointer disabled:opacity-50"
          >
            {clipBusy ? "清洗提取中..." : "干净剪藏入库"}
          </button>
          <button
            type="button"
            onClick={() => setShowClipForm(false)}
            className="px-2 py-1.5 rounded text-xs font-mono text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            取消
          </button>
        </div>
      )}

      {/* BM25 全库相关性检索结果面板（输入关键词时跨 4 大知识源实时排序呈现） */}
      {query.trim().length > 0 && (
        <div className="nexus-panel rounded-xl p-3 space-y-2 shrink-0 max-h-56 overflow-y-auto border border-emerald-400/35">
          <div className="flex items-center justify-between text-xs font-mono">
            <span className="text-emerald-300 font-bold flex items-center gap-1.5">
              <Search className="w-3.5 h-3.5" />
              {pickLang(
                language,
                `BM25 全库相关性命中 (${bm25Hits.length}) · 跨经验/复盘/研报/情报`,
                `BM25 Cross-Vault Matches (${bm25Hits.length})`
              )}
            </span>
            <button
              type="button"
              onClick={() => setQuery("")}
              className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              {pickLang(language, "清除搜索", "Clear")}
            </button>
          </div>
          {bm25Hits.length === 0 ? (
            <div className="text-[11px] text-[var(--text-muted)]">未检索到匹配记录</div>
          ) : (
            <div className="space-y-1.5">
              {bm25Hits.map((hit) => (
                <div
                  key={`${hit.doc.kind}-${hit.doc.id}`}
                  className="rounded-lg bg-[var(--bg-elevated)] border border-[var(--border-subtle)] px-2.5 py-1.5 text-xs flex items-start justify-between gap-3"
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex items-center gap-1.5 flex-wrap font-mono text-[10px]">
                      <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 font-bold">
                        {hit.doc.category}
                      </span>
                      {hit.doc.date ? <span className="text-[var(--text-muted)]">{hit.doc.date}</span> : null}
                      {hit.doc.tickers.slice(0, 4).map((tk) => (
                        <button
                          key={tk}
                          type="button"
                          onClick={() => {
                            setSelectedBacklinkTicker(tk);
                            setActiveFolder("backlinks");
                            setQuery("");
                          }}
                          className="px-1 py-0.5 rounded bg-[#00D9FF]/15 text-[var(--accent-cyan)] hover:underline cursor-pointer"
                        >
                          [[{tk}]]
                        </button>
                      ))}
                      <span className="font-sans font-bold text-xs text-[var(--text-primary)] truncate">
                        {hit.doc.title}
                      </span>
                    </div>
                    <p className="text-[11px] text-[var(--text-secondary)] line-clamp-2">{hit.doc.body}</p>
                  </div>
                  <span className="text-[10px] font-mono text-emerald-300 shrink-0">
                    BM25 {hit.score.toFixed(1)}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Agent Quick Command Bar */}
      <form
        onSubmit={handleAgentExecute}
        className="nexus-panel rounded-xl px-3 py-2 flex items-center gap-2 shrink-0"
      >
        <Bot className="w-4 h-4 text-[var(--accent-purple)] shrink-0" />
        <input
          value={agentCmd}
          onChange={(e) => setAgentCmd(e.target.value)}
          placeholder="交代智能体操作知识库：如「归档 NVDA Blackwell 调研纪要」、「学习复盘经验」..."
          className="flex-1 px-3 py-1 rounded-lg bg-[var(--bg-elevated)] border border-[var(--border-subtle)] text-xs text-[var(--text-primary)] focus:outline-none"
        />
        <button
          type="submit"
          className="px-3 py-1 rounded-lg bg-[#9575FF]/20 border border-[#9575FF]/50 text-[var(--accent-purple)] text-xs font-mono flex items-center gap-1 cursor-pointer"
        >
          <Sparkles className="w-3.5 h-3.5" /> 智能体执行
        </button>
      </form>

      {/* Add Research Document Form */}
      {showAddForm && (
        <form
          onSubmit={handleAddDoc}
          className="nexus-panel rounded-xl p-3 space-y-2 text-xs shrink-0"
        >
          <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
            <input
              required
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
              placeholder="资料标题..."
              className="sm:col-span-2 px-3 py-1.5 rounded-lg bg-[var(--bg-elevated)] border border-[var(--border-subtle)] text-[var(--text-primary)]"
            />
            <input
              value={newTicker}
              onChange={(e) => setNewTicker(e.target.value)}
              placeholder="关联代码（如 NVDA）"
              className="px-3 py-1.5 rounded-lg bg-[var(--bg-elevated)] border border-[var(--border-subtle)] text-[var(--accent-cyan)] font-mono"
            />
            <div className="flex gap-2">
              <select
                value={newCat}
                onChange={(e) => setNewCat(e.target.value as KnowledgeDocItem["category"])}
                className="flex-1 px-2 py-1.5 rounded-lg bg-[var(--bg-elevated)] border border-[var(--border-subtle)] text-[var(--text-primary)]"
              >
                <option value="产业链调研">产业链调研</option>
                <option value="财报披露">财报披露</option>
                <option value="宏观纪要">宏观纪要</option>
                <option value="复盘档案">复盘档案</option>
              </select>
              <input
                type="date"
                value={newDate}
                onChange={(e) => setNewDate(e.target.value)}
                className="px-2 py-1.5 rounded-lg bg-[var(--bg-elevated)] border border-[var(--border-subtle)] text-[var(--accent-cyan)] font-mono"
              />
            </div>
          </div>
          <div className="flex items-center gap-2">
            <input
              value={newSummary}
              onChange={(e) => setNewSummary(e.target.value)}
              placeholder="核心摘要内容..."
              className="flex-1 px-3 py-1.5 rounded-lg bg-[var(--bg-elevated)] border border-[var(--border-subtle)] text-[var(--text-primary)]"
            />
            <button
              type="submit"
              className="px-4 py-1.5 rounded-lg bg-[#00E5A8]/20 border border-[#00E5A8]/50 text-[var(--accent-emerald)] font-mono cursor-pointer"
            >
              确认保存
            </button>
          </div>
        </form>
      )}

      {/* Horizontal Folder Tabs (Full-Width Content Below) */}
      <div className="nexus-panel rounded-xl px-3 py-2 flex flex-wrap items-center gap-2 shrink-0">
        <span className="flex items-center gap-1.5 text-[11px] font-mono font-bold text-[var(--text-muted)] mr-1">
          <FolderSync className="w-3.5 h-3.5 text-[var(--accent-cyan)]" />
          <span>{pickLang(language, "知识分区", "Folders")}</span>
        </span>
        {folders.map((f) => {
          const active = activeFolder === f.id;
          return (
            <button
              key={f.id}
              type="button"
              onClick={() => setActiveFolder(f.id)}
              title={f.desc}
              className={`px-3 py-1.5 rounded-lg border text-xs font-medium flex items-center gap-2 transition cursor-pointer ${
                active
                  ? "bg-[var(--bg-elevated)] border-[#00D9FF]/60 text-[var(--text-primary)] font-bold shadow-sm"
                  : "bg-[var(--bg-surface)] border-[var(--border-subtle)] text-[var(--text-secondary)] hover:border-[#00D9FF]/35"
              }`}
            >
              <FolderOpen className={`w-3.5 h-3.5 shrink-0 ${f.tone}`} />
              <span>{f.name}</span>
              <span className="text-[10px] font-mono px-1.5 py-0.2 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[var(--text-secondary)]">
                {f.count}
              </span>
            </button>
          );
        })}
      </div>

      {/* Full-Width Active Default Folder Content */}
      <div className="nexus-panel rounded-xl p-3.5 flex flex-col gap-2.5 flex-1 min-h-0 overflow-hidden">
          {/* FOLDER 1: 复盘经验集中库 */}
          {activeFolder === "exp_bank" && (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-2 shrink-0">
                <div className="flex items-center gap-2">
                  <Target className="w-4 h-4 text-[var(--accent-amber)]" />
                  <span className="text-xs font-mono font-bold text-[var(--text-primary)]">
                    复盘经验集中库（默认文件夹 · 智能体自学习记忆核心）
                  </span>
                </div>
                <div className="flex items-center gap-1.5 text-[10px] font-mono flex-wrap">
                  {(["all", "gaps", "hits"] as const).map((f) => (
                    <button
                      key={f}
                      type="button"
                      onClick={() => setExpFilter(f)}
                      className={`px-2 py-0.5 rounded border cursor-pointer ${
                        expFilter === f
                          ? "bg-[#FFB547]/15 text-[var(--accent-amber)] border-[#FFB547]/45"
                          : "text-[var(--text-muted)] border-[var(--border-subtle)]"
                      }`}
                    >
                      {f === "all" ? `全部 (${expsAsOf.length})` : f === "gaps" ? "偏差反思" : "命中规律"}
                    </button>
                  ))}
                  <button
                    type="button"
                    onClick={() => setShowAddExp((v) => !v)}
                    className="px-2 py-0.5 rounded bg-[var(--bg-elevated)] border border-[var(--border-subtle)] text-[var(--accent-cyan)] cursor-pointer"
                  >
                    + 补充经验
                  </button>
                  <button
                    type="button"
                    disabled={learningBusy}
                    onClick={handleLearnExperiences}
                    className="px-2.5 py-0.5 rounded bg-[#9575FF]/20 hover:bg-[#9575FF]/30 border border-[#9575FF]/45 text-[var(--accent-purple)] font-bold cursor-pointer disabled:opacity-50"
                    title="联合吸收复盘经验、本地文档与 QTS 实盘/期权归因，蒸馏更新智能体长期准则与方法论"
                  >
                    {learningBusy ? "联合深度学习中..." : "深度学习（经验+文档+实盘归因）"}
                  </button>
                </div>
              </div>

              {/* Agent Distilled Calibration Playbook */}
              <div className="rounded-lg bg-[#9575FF]/10 border border-[#9575FF]/30 p-2.5 space-y-1.5 shrink-0">
                <div className="flex items-center justify-between gap-2 text-[10px] font-mono text-[var(--accent-purple)] font-bold flex-wrap">
                  <span className="flex items-center gap-1">
                    <Brain className="w-3.5 h-3.5" />
                    智能体已内化预判准则（已学 {effectivePlaybook.learnedCount} 条经验 · {effectivePlaybook.learnedDocCount ?? docs.length} 份文档 · {effectivePlaybook.gapCount} 条纠偏）
                  </span>
                  <span className="text-[9px] text-[var(--text-muted)]">
                    学习底座：{effectivePlaybook.learnedVia} · 最近校准：{effectivePlaybook.lastLearnedAt}
                  </span>
                </div>
                <p className="text-[11px] text-[var(--text-secondary)] leading-relaxed">{effectivePlaybook.summary}</p>
                {effectivePlaybook.rules.length > 0 && (
                  <ul className="space-y-0.5 text-[11px] text-[var(--text-primary)] pt-0.5">
                    {effectivePlaybook.rules.map((r, i) => (
                      <li key={i}>• {r}</li>
                    ))}
                  </ul>
                )}
                {Array.isArray(effectivePlaybook.docRules) && effectivePlaybook.docRules.length > 0 && (
                  <div className="pt-1 border-t border-[#9575FF]/20 space-y-0.5">
                    <div className="text-[10px] font-mono text-amber-300 font-bold">文档内化方法论法则</div>
                    <ul className="space-y-0.5 text-[11px] text-[var(--text-secondary)]">
                      {effectivePlaybook.docRules.map((r, i) => (
                        <li key={i}>▸ {r}</li>
                      ))}
                    </ul>
                  </div>
                )}
                {effectivePlaybook.qtsFeedbackSummary && (
                  <div className="text-[10px] font-mono text-emerald-300/90 pt-0.5 truncate" title={effectivePlaybook.qtsFeedbackSummary}>
                    QTS 实盘反哺：{effectivePlaybook.qtsFeedbackSummary}
                  </div>
                )}
              </div>

              {showAddExp && (
                <form
                  onSubmit={handleAddExperience}
                  className="rounded-lg bg-[var(--bg-elevated)] border border-[var(--border-subtle)] p-2.5 space-y-2 text-xs shrink-0"
                >
                  <div className="flex gap-2">
                    <input
                      value={expTickers}
                      onChange={(e) => setExpTickers(e.target.value)}
                      placeholder="关联标的/行业..."
                      className="w-1/2 px-2.5 py-1 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)] font-mono text-[var(--text-primary)]"
                    />
                    <select
                      value={expHitStatus}
                      onChange={(e) => setExpHitStatus(e.target.value as "hit" | "partial" | "miss")}
                      className="w-1/2 px-2.5 py-1 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[var(--accent-amber)]"
                    >
                      <option value="partial">偏差校准规则</option>
                      <option value="miss">严重误判教训</option>
                      <option value="hit">有效成功规律</option>
                    </select>
                  </div>
                  <div className="flex gap-2">
                    <input
                      value={expLesson}
                      onChange={(e) => setExpLesson(e.target.value)}
                      placeholder="输入提炼后的复盘经验，智能体在后续预判中将自动遵循..."
                      className="flex-1 px-2.5 py-1 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[var(--text-primary)]"
                    />
                    <button
                      type="submit"
                      className="px-3 py-1 rounded bg-[#FFB547]/20 border border-[#FFB547]/45 text-[var(--accent-amber)] font-mono cursor-pointer"
                    >
                      存入经验库
                    </button>
                  </div>
                </form>
              )}

              <div className="flex-1 overflow-y-auto space-y-2 pr-0.5">
                {visibleExps.length === 0 ? (
                  <div className="h-full flex flex-col items-center justify-center gap-2 text-xs text-[var(--text-muted)]">
                    <Target className="w-7 h-7 opacity-40" />
                    <div>当前筛选条件下暂无复盘经验记录</div>
                  </div>
                ) : (
                  visibleExps.map((exp) => (
                    <div
                      key={exp.id}
                      className="rounded-lg bg-[var(--bg-elevated)] border border-[var(--border-subtle)] p-2.5 space-y-1 text-xs"
                    >
                      <div className="flex items-center justify-between gap-2 text-[10px] font-mono">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="text-[var(--accent-cyan)]">{exp.date}</span>
                          <span
                            className={`px-1.5 py-0.5 rounded border ${
                              exp.hitStatus === "hit"
                                ? "bg-[#00E5A8]/15 text-[#00E5A8] border-[#00E5A8]/35"
                                : exp.hitStatus === "partial"
                                ? "bg-[#FFB547]/15 text-[#FFB547] border-[#FFB547]/35"
                                : "bg-[#FF5B6E]/15 text-[#FF5B6E] border-[#FF5B6E]/35"
                            }`}
                          >
                            {exp.hitStatus === "hit"
                              ? "命中规律"
                              : exp.hitStatus === "partial"
                              ? "偏差修正"
                              : "误判教训"}
                          </span>
                          <span className="text-[var(--text-secondary)]">{exp.tickers}</span>
                          <span className="text-[var(--text-muted)]">· {exp.agentName}</span>
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            persistExps(experiences.filter((x) => x.id !== exp.id));
                            onToast?.("已删除该条复盘经验");
                          }}
                          className="text-[var(--text-muted)] hover:text-[#FF5B6E] cursor-pointer"
                          title="删除经验"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                      <p className="text-xs text-[var(--text-primary)] leading-relaxed">{exp.lesson}</p>
                    </div>
                  ))
                )}
              </div>
            </>
          )}

          {/* FOLDER 2: 每日行情预判与复盘档案 */}
          {activeFolder === "daily_archive" && (
            <>
              <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-2 shrink-0">
                <div className="flex items-center gap-2">
                  <FolderSync className="w-4 h-4 text-[var(--accent-purple)]" />
                  <span className="text-xs font-mono font-bold text-[var(--text-primary)]">
                    每日行情预判与复盘档案（默认文件夹 · 全量历史预判与收盘复盘永久存档）
                  </span>
                </div>
                <span className="text-[10px] font-mono text-[var(--text-muted)]">
                  共归档 {visibleDailyNotes.length} 天分析记录
                </span>
              </div>

              <div className="flex-1 overflow-y-auto space-y-2.5 pr-0.5">
                {visibleDailyNotes.length === 0 ? (
                  <div className="h-full flex flex-col items-center justify-center gap-2 text-xs text-[var(--text-muted)]">
                    <BookOpen className="w-7 h-7 opacity-40" />
                    <div>当前日期前暂无已归档的每日行情预判与复盘记录</div>
                  </div>
                ) : (
                  visibleDailyNotes.map((n) => (
                    <div
                      key={n.id}
                      className="rounded-lg bg-[var(--bg-elevated)] border border-[var(--border-subtle)] p-3 space-y-2 text-xs"
                    >
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="font-mono font-bold text-[var(--accent-cyan)]">{n.date}</span>
                          <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[var(--text-secondary)]">
                            {n.author}
                          </span>
                          {n.tickers
                            .split(/[,，\s]+/)
                            .filter(Boolean)
                            .map((tk) => (
                              <button
                                key={tk}
                                type="button"
                                onClick={() => onClickTicker(tk)}
                                className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[var(--bg-surface)] text-[var(--accent-cyan)] border border-[var(--border-subtle)] hover:underline cursor-pointer"
                              >
                                ${tk}
                              </button>
                            ))}
                        </div>
                        <div className="flex items-center gap-1.5">
                          {n.hitStatus && (
                            <span
                              className={`text-[10px] font-mono px-1.5 py-0.5 rounded border ${
                                n.hitStatus === "hit"
                                  ? "bg-[#00E5A8]/15 text-[#00E5A8] border-[#00E5A8]/35"
                                  : n.hitStatus === "partial"
                                  ? "bg-[#FFB547]/15 text-[#FFB547] border-[#FFB547]/35"
                                  : "bg-[#FF5B6E]/15 text-[#FF5B6E] border-[#FF5B6E]/35"
                              }`}
                            >
                              {n.hitStatus === "hit"
                                ? "命中验证"
                                : n.hitStatus === "partial"
                                ? "部分准确·有修正"
                                : "偏差复盘"}
                            </span>
                          )}
                          <button
                            type="button"
                            onClick={() => {
                              persistDailyNotes(dailyNotes.filter((x) => x.id !== n.id));
                              const pruned = pruneLearnedExperienceByNoteId(n.id);
                              if (pruned > 0) {
                                setExperiences(loadLearnedExperiences());
                                setPlaybook(loadCalibrationPlaybook());
                              }
                              onToast?.(`已移除 ${n.date} 历史预判复盘档案${pruned > 0 ? `（并清理 ${pruned} 条关联经验）` : ""}`);
                            }}
                            className="p-1 text-[var(--text-muted)] hover:text-[#FF5B6E] cursor-pointer"
                            title="删除档案"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>

                      <div className="rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-2 space-y-1">
                        <div className="text-[10px] font-mono text-[var(--accent-cyan)]">[1] 开盘前走势预判</div>
                        <div className="font-semibold text-[var(--accent-emerald)]">{n.prediction}</div>
                        <p className="text-[11px] text-[var(--text-secondary)] leading-relaxed whitespace-pre-wrap">{n.analysis}</p>
                      </div>

                      {Array.isArray(n.intradayUpdates) && n.intradayUpdates.length > 0 && (
                        <details className="rounded bg-[var(--bg-surface)] border border-[#00D9FF]/30 p-2 space-y-1.5">
                          <summary className="cursor-pointer select-none flex items-center justify-between gap-2 text-[10px] font-mono text-[var(--accent-cyan)]">
                            <span>[2] 盘中动态修正与信号追踪（共 {n.intradayUpdates.length} 条）</span>
                            <span className="text-[9px] text-[var(--text-muted)]">{n.intradayUpdates[0]?.timeEt}</span>
                          </summary>
                          <div className="pt-1.5 space-y-1.5 border-t border-[var(--border-subtle)]/70">
                            {n.intradayUpdates.map((upd) => (
                              <div key={upd.id} className="rounded bg-[var(--bg-elevated)]/70 border border-[var(--border-subtle)] px-2 py-1 space-y-0.5">
                                <div className="flex items-center justify-between gap-2 text-[10px] font-mono flex-wrap">
                                  <span className="text-[var(--accent-cyan)]">{upd.timeEt} · {upd.source}</span>
                                  {upd.pushedToQts && (
                                    <span className="text-[9px] px-1.5 py-0.5 rounded bg-emerald-500/15 text-[var(--accent-emerald)]">已同步 QTS</span>
                                  )}
                                </div>
                                <div className="text-[11px] text-[var(--text-primary)]">{upd.summary}</div>
                              </div>
                            ))}
                          </div>
                        </details>
                      )}

                      {n.reviewSummary && (
                        <div className="rounded bg-[var(--bg-surface)] border border-[#9575FF]/30 p-2 space-y-1">
                          <div className="text-[10px] font-mono text-[var(--accent-purple)]">
                            [3] 收盘后唯一复盘与偏差总结 {n.reviewTime ? `· ${n.reviewTime}` : ""}
                          </div>
                          {n.actualOutcome && (
                            <div className="text-[11px] font-mono text-[var(--text-primary)]">{n.actualOutcome}</div>
                          )}
                          <p className="text-[11px] text-[var(--text-secondary)] leading-relaxed whitespace-pre-wrap">{n.reviewSummary}</p>
                        </div>
                      )}

                      {n.lessonNote && (
                        <div className="rounded bg-[#FFB547]/10 border border-[#FFB547]/35 px-2.5 py-1.5 text-[11px] text-[var(--text-primary)]">
                          <span className="font-mono font-bold text-[var(--accent-amber)] mr-1.5">[备注 · 提取经验]</span>
                          {n.lessonNote}
                        </div>
                      )}
                    </div>
                  ))
                )}
              </div>
            </>
          )}

          {/* FOLDER 3: 投研资料与纪要库 */}
          {activeFolder === "research_docs" && (
            <>
              <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-2 shrink-0">
                <div className="flex items-center gap-2">
                  <BookOpen className="w-4 h-4 text-[var(--accent-cyan)]" />
                  <span className="text-xs font-mono font-bold text-[var(--text-primary)]">
                    投研资料与纪要库（默认文件夹 · 研报 / 财报 / 产业链调研）
                  </span>
                </div>
              </div>

              <div className="flex-1 overflow-y-auto space-y-2 pr-0.5">
                {visibleDocs.length === 0 ? (
                  <div className="h-full flex flex-col items-center justify-center gap-2 text-xs font-mono text-[var(--text-muted)]">
                    <BookOpen className="w-8 h-8 text-[#00D9FF]/40" />
                    <div>当前投研资料目录为空（0 条资料）</div>
                    <div className="text-[11px] opacity-80">
                      可点击右上角「+ 新增资料」手动添加，或在上方输入框交代智能体归档录入
                    </div>
                  </div>
                ) : (
                  visibleDocs.map((doc) => (
                    <div
                      key={doc.id}
                      className="rounded-xl bg-[var(--bg-elevated)] border border-[var(--border-subtle)] p-3 flex items-start justify-between gap-4 text-xs"
                    >
                      <div className="space-y-1">
                        <div className="flex items-center gap-2 font-mono flex-wrap">
                          <button
                            type="button"
                            onClick={() => onClickTicker(doc.ticker)}
                            className="px-1.5 py-0.5 rounded bg-[#00D9FF]/15 text-[var(--accent-cyan)] font-bold hover:underline cursor-pointer"
                          >
                            ${doc.ticker}
                          </button>
                          <span className="px-1.5 py-0.5 rounded bg-[#9575FF]/15 text-[var(--accent-purple)] text-[10px]">
                            {doc.category}
                          </span>
                          <span className="text-[var(--text-muted)] text-[11px]">{doc.date}</span>
                          <span className="font-sans font-bold text-[var(--text-primary)] text-sm">
                            {doc.title}
                          </span>
                        </div>
                        <p className="text-[var(--text-secondary)] leading-relaxed">{doc.summary}</p>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          persistDocs(docs.filter((x) => x.id !== doc.id));
                          recordEditLog("知识资料库", `删除资料「${doc.title}」`);
                        }}
                        className="p-1 text-[var(--text-muted)] hover:text-[#FF5B6E] shrink-0 cursor-pointer"
                        title="删除该条资料"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  ))
                )}
              </div>
            </>
          )}

          {activeFolder === "backlinks" && (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-2.5 shrink-0">
                <div className="flex items-center gap-2 text-emerald-300 font-mono text-xs font-bold">
                  <Link2 className="w-4 h-4" />
                  <span>
                    {pickLang(
                      language,
                      `[[${selectedBacklinkTicker}]] 双向反向链接聚合 (${backlinkItems.length} 条跨库关联)`,
                      `[[${selectedBacklinkTicker}]] Backlinks (${backlinkItems.length} linked notes)`
                    )}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => onClickTicker(selectedBacklinkTicker)}
                  className="px-2.5 py-1 rounded-lg bg-[#00D9FF]/15 hover:bg-[#00D9FF]/25 border border-[#00D9FF]/45 text-[var(--accent-cyan)] text-[11px] font-mono font-bold cursor-pointer"
                >
                  {pickLang(language, `打开 ${selectedBacklinkTicker} 企业全景 →`, `Open ${selectedBacklinkTicker} Profile →`)}
                </button>
              </div>

              <div className="flex items-center gap-1.5 flex-wrap shrink-0">
                {backlinkTickers.map((tk) => (
                  <button
                    key={tk}
                    type="button"
                    onClick={() => setSelectedBacklinkTicker(tk)}
                    className={`px-2 py-0.5 rounded-md border text-[11px] font-mono cursor-pointer transition ${
                      selectedBacklinkTicker === tk
                        ? "bg-emerald-500/20 border-emerald-400/60 text-emerald-300 font-bold"
                        : "bg-[var(--bg-elevated)] border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    [[{tk}]]
                  </button>
                ))}
              </div>

              <div className="flex-1 overflow-y-auto space-y-2 pr-1">
                {backlinkItems.length === 0 ? (
                  <div className="h-full flex flex-col items-center justify-center gap-2 text-xs font-mono text-[var(--text-muted)]">
                    <Link2 className="w-8 h-8 text-emerald-400/40" />
                    <div>暂无提及 [[{selectedBacklinkTicker}]] 的复盘、经验、研报或情报记录</div>
                  </div>
                ) : (
                  backlinkItems.map((item) => (
                    <div
                      key={`${item.kind}-${item.id}`}
                      className="rounded-xl bg-[var(--bg-elevated)] border border-[var(--border-subtle)] p-3 space-y-1 text-xs"
                    >
                      <div className="flex items-center gap-2 font-mono flex-wrap">
                        <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 text-[10px] font-bold">
                          {item.category}
                        </span>
                        {item.badge ? (
                          <span className="px-1.5 py-0.5 rounded bg-[#9575FF]/15 text-[var(--accent-purple)] text-[10px]">
                            {item.badge}
                          </span>
                        ) : null}
                        {item.date ? <span className="text-[var(--text-muted)] text-[11px]">{item.date}</span> : null}
                        <span className="font-sans font-bold text-[var(--text-primary)]">{item.title}</span>
                      </div>
                      <p className="text-[var(--text-secondary)] leading-relaxed">{item.body}</p>
                    </div>
                  ))
                )}
              </div>
            </>
          )}
      </div>
    </div>
  );
}
