/**
 * Local-First Obsidian 标准 Markdown Vault & 静态网页正文净洗器 TS 桥接层（零外部依赖）。
 */
import { BriefingEntry } from "../data/fcosData";
import { loadLearnedExperiences } from "./agentLearning";
import { loadDrConfig, syncObsidianDrFull } from "./disasterRecovery";
import { getSafeHttpUrl } from "./urlSafety";

export interface CleanArticleResult {
  ok: boolean;
  url: string;
  title: string;
  author: string;
  published_at: string;
  description: string;
  markdown: string;
  char_count: number;
  error: string;
}

export interface MarkdownVaultInfo {
  ok: boolean;
  vault_dir: string;
  files_written: number;
  total_md_files: number;
  error: string;
}

export interface ScannedVaultDoc {
  id: string;
  title: string;
  ticker: string;
  category: string;
  date: string;
  summary: string;
  rel_path: string;
}

export interface MarkdownVaultScanResult {
  ok: boolean;
  vault_dir: string;
  docs: ScannedVaultDoc[];
  error: string;
}

async function tauriInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T | null> {
  const g = window as unknown as {
    __TAURI_INTERNALS__?: { invoke: (c: string, a?: Record<string, unknown>) => Promise<T> };
  };
  if (!g.__TAURI_INTERNALS__?.invoke) return null;
  try {
    return await g.__TAURI_INTERNALS__.invoke(cmd, args);
  } catch {
    return null;
  }
}

/** 通过 Rust 静态净洗器（无脚本执行、强 SSRF 校验）抓取公网 HTTPS 新闻/研报正文 Markdown。 */
export async function fetchCleanArticleText(url: string): Promise<CleanArticleResult | null> {
  const cleanUrl = url.trim();
  if (!cleanUrl.startsWith("https://")) return null;
  return await tauriInvoke<CleanArticleResult>("fetch_clean_article", { url: cleanUrl });
}

/** 读取本地 %LOCALAPPDATA%\FCOS\vault 目录状态。 */
export async function getMarkdownVaultInfo(): Promise<MarkdownVaultInfo | null> {
  return await tauriInvoke<MarkdownVaultInfo>("get_markdown_vault_info");
}

/** 在系统文件资源管理器中打开本地 Markdown Vault 目录。 */
export async function openMarkdownVaultDir(): Promise<string | null> {
  return await tauriInvoke<string>("open_markdown_vault_dir");
}

/** 反向扫描本地 Markdown Vault 目录中用户放入的 .md/.txt 笔记与研报（含 Obsidian 笔记），实现双向同步。 */
export async function scanLocalMarkdownVaultDocs(): Promise<MarkdownVaultScanResult | null> {
  return await tauriInvoke<MarkdownVaultScanResult>("scan_markdown_vault_docs");
}

/** 将当前 FCOS 复盘日记、研究资料、经验库与已核验情报双写落盘为标准 Obsidian Markdown 文件。 */
export async function syncLocalMarkdownVault(
  briefingsOverride?: BriefingEntry[]
): Promise<MarkdownVaultInfo | null> {
  const dailyRaw: Array<Record<string, unknown>> = (() => {
    try {
      const s = localStorage.getItem("fcos_daily_market_journal_v1");
      const parsed = s ? JSON.parse(s) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  })();

  const docsRaw: Array<Record<string, unknown>> = (() => {
    try {
      const s = localStorage.getItem("fcos_knowledge_items_v2");
      const parsed = s ? JSON.parse(s) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  })();

  const exps = loadLearnedExperiences();

  const briefingsSrc: BriefingEntry[] = (() => {
    if (briefingsOverride && briefingsOverride.length > 0) return briefingsOverride;
    try {
      const s =
        localStorage.getItem("fcos_briefings_v2") ??
        localStorage.getItem("fcos_intel_briefings_v1");
      const parsed = s ? JSON.parse(s) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  })();

  const payload = {
    daily_notes: dailyRaw.map((n) => ({
      id: String(n.id ?? ""),
      date: String(n.date ?? ""),
      title: String(n.title ?? n.prediction ?? "每日行情记录").slice(0, 120),
      tickers: String(n.tickers ?? ""),
      author: String(n.author ?? n.authorName ?? n.authorType ?? "FCOS"),
      prediction: String(n.prediction ?? ""),
      analysis: String(n.analysis ?? ""),
      actual: String(n.actualOutcome ?? n.actualResult ?? ""),
      review_summary: String(n.reviewSummary ?? ""),
      hit_status: String(n.hitStatus ?? "pending"),
      lesson_note: String(n.lessonNote ?? ""),
    })),
    research_docs: docsRaw.map((d) => ({
      id: String(d.id ?? ""),
      title: String(d.title ?? ""),
      ticker: String(d.ticker ?? ""),
      category: String(d.category ?? "产业链调研"),
      date: String(d.date ?? ""),
      summary: String(d.summary ?? ""),
    })),
    experiences: exps.map((e) => ({
      id: e.id,
      date: e.date,
      tickers: e.tickers,
      hit_status: e.hitStatus,
      lesson: e.lesson,
      agent: e.agentName,
    })),
    briefings: briefingsSrc
      .filter((b) => b.verified || b.tier === "S1")
      .slice(0, 100)
      .map((b) => ({
        id: b.id,
        tier: b.tier,
        category: b.intelCategory || b.category || "综合情报",
        title: b.title,
        tickers: b.tickers ?? [],
        summary: b.summary,
        source_name: b.evidenceChain?.sourceName ?? b.category ?? "",
        source_url: getSafeHttpUrl(b.evidenceChain?.sourceUrl) ?? "",
        published_at: b.publishedAt ?? "",
        verified: Boolean(b.verified),
      })),
  };

  const res = await tauriInvoke<MarkdownVaultInfo>("sync_markdown_vault", { payload });
  // 若用户已启用第三方 Obsidian 容灾库，协同双写至同一容灾目录，消除双目录割裂
  const drCfg = loadDrConfig();
  if (
    drCfg.enabled &&
    (drCfg.provider === "obsidian" || drCfg.provider === "both") &&
    drCfg.obsidianVaultDir.trim()
  ) {
    void syncObsidianDrFull(drCfg.obsidianVaultDir).catch(() => {});
  }
  return res;
}
