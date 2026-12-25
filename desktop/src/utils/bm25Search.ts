/**
 * 纯本地零依赖中英文 BM25 全库检索引擎 + Obsidian 风格 `[[标的]]` 双向反向链接引擎。
 *
 * 特点：
 * - 0 第三方依赖、0 外网请求、毫秒级内存倒排索引；
 * - 支持英文词元/股票代码精确分词 + 中文单字/双字切词（CJK Unigram + Bigram）；
 * - 支持标题（3.0x）、标的（2.5x）、分类（1.5x）、正文（1.0x）多字段加权 BM25 相关性排序；
 * - 同时支撑「知识资料库全局搜索」「`[[标的]]` 反向链接聚合」以及「AI 对话本地 RAG 记忆召回」。
 */

export type IndexedDocKind = "daily_note" | "research_doc" | "experience" | "briefing";

export interface KnowledgeIndexDoc {
  id: string;
  kind: IndexedDocKind;
  title: string;
  tickers: string[];
  category: string;
  date: string;
  body: string;
  badge?: string;
}

export interface Bm25SearchHit {
  doc: KnowledgeIndexDoc;
  score: number;
  matchedTerms: string[];
}

const CJK_CHAR_RE = /[\u4e00-\u9fff]/;

/** 中英文混合分词：英文按字母数字切分，中文同时生成双字词组与单字，兼顾召回率与精准度。 */
export function tokenizeBilingual(raw: string): string[] {
  if (!raw) return [];
  const lower = raw.toLowerCase();
  const tokens: string[] = [];

  // 1. 英文单词、数字与股票代码
  const asciiMatches = lower.match(/[a-z0-9][a-z0-9._-]{0,24}/g);
  if (asciiMatches) {
    for (const m of asciiMatches) {
      if (m.length >= 2 || /^[a-z]$/.test(m)) tokens.push(m);
    }
  }

  // 2. 中文连续片段 -> Bigram + Unigram
  const cjkRuns = lower.match(/[\u4e00-\u9fff]+/g);
  if (cjkRuns) {
    for (const run of cjkRuns) {
      const chars = Array.from(run);
      for (let i = 0; i < chars.length; i++) {
        tokens.push(chars[i]);
        if (i + 1 < chars.length) {
          tokens.push(chars[i] + chars[i + 1]);
        }
      }
    }
  }
  return tokens;
}

/** 从文本中解析 `@NVDA` / `[[NVDA]]` / `$NVDA` 等显式引用标签。 */
export function extractExplicitContextRefs(prompt: string): {
  tickers: string[];
  keywords: string[];
} {
  const tickers = new Set<string>();
  const keywords = new Set<string>();
  const wikiRe = /\[\[([^\]]{1,24})\]\]/g;
  let m: RegExpExecArray | null;
  while ((m = wikiRe.exec(prompt)) !== null) {
    const val = m[1].trim();
    if (/^[A-Za-z]{1,5}$/.test(val)) {
      tickers.add(val.toUpperCase());
    } else if (val) {
      keywords.add(val);
    }
  }
  const atRe = /(?:^|\s)[@$]([A-Za-z0-9\u4e00-\u9fff_-]{2,16})/g;
  while ((m = atRe.exec(prompt)) !== null) {
    const val = m[1].trim();
    if (/^(agy|claude|codex|gemini|api|all)$/i.test(val)) continue;
    if (/^[A-Za-z]{2,5}$/.test(val)) {
      tickers.add(val.toUpperCase());
    } else if (val) {
      keywords.add(val);
    }
  }
  return {
    tickers: Array.from(tickers),
    keywords: Array.from(keywords),
  };
}

interface IndexedCorpus {
  avgLen: number;
  docStats: { doc: KnowledgeIndexDoc; tf: Map<string, number>; len: number }[];
}

const CORPUS_INDEX_CACHE = new WeakMap<KnowledgeIndexDoc[], IndexedCorpus>();

function getOrBuildCorpusIndex(docs: KnowledgeIndexDoc[]): IndexedCorpus {
  const cached = CORPUS_INDEX_CACHE.get(docs);
  if (cached) return cached;

  const docStats = docs.map((doc) => {
    const tf = new Map<string, number>();
    let totalWeight = 0;
    const addWeighted = (text: string, weight: number) => {
      const toks = tokenizeBilingual(text);
      for (const t of toks) {
        const boost = CJK_CHAR_RE.test(t) && t.length === 2 ? weight * 1.35 : weight;
        tf.set(t, (tf.get(t) ?? 0) + boost);
        totalWeight += boost;
      }
    };
    addWeighted(doc.title, 3.0);
    addWeighted(doc.tickers.join(" "), 2.5);
    addWeighted(doc.category, 1.5);
    addWeighted(doc.body, 1.0);
    return { doc, tf, len: Math.max(1, totalWeight) };
  });

  const avgLen =
    docStats.length > 0 ? docStats.reduce((acc, s) => acc + s.len, 0) / docStats.length : 1;
  const built: IndexedCorpus = { avgLen, docStats };
  CORPUS_INDEX_CACHE.set(docs, built);
  return built;
}

/** 对文档集合执行标准 BM25 (k1=1.5, b=0.75) 多字段加权检索（带 WeakMap 语料缓存，打字 0 重分词）。 */
export function searchDocsBm25(
  docs: KnowledgeIndexDoc[],
  query: string,
  limit = 12
): Bm25SearchHit[] {
  const qTerms = Array.from(new Set(tokenizeBilingual(query)));
  if (qTerms.length === 0 || docs.length === 0) return [];

  const k1 = 1.5;
  const b = 0.75;
  const nDocs = docs.length;
  const { avgLen, docStats } = getOrBuildCorpusIndex(docs);

  // 文档频率 df(t)
  const df = new Map<string, number>();
  for (const term of qTerms) {
    let count = 0;
    for (const st of docStats) {
      if (st.tf.has(term)) count += 1;
    }
    df.set(term, count);
  }

  const hits: Bm25SearchHit[] = [];
  for (const st of docStats) {
    let score = 0;
    const matchedTerms: string[] = [];
    for (const term of qTerms) {
      const f = st.tf.get(term) ?? 0;
      if (f <= 0) continue;
      matchedTerms.push(term);
      const docFreq = df.get(term) ?? 0;
      const idf = Math.log(1 + (nDocs - docFreq + 0.5) / (docFreq + 0.5));
      const denom = f + k1 * (1 - b + b * (st.len / avgLen));
      score += idf * ((f * (k1 + 1)) / denom);
    }
    if (score > 0) {
      hits.push({ doc: st.doc, score, matchedTerms });
    }
  }

  hits.sort((a, bHit) => bHit.score - a.score);
  return hits.slice(0, limit);
}

let _cachedDocsSig = "";
let _cachedDocsArr: KnowledgeIndexDoc[] = [];

/** 从本地存储汇聚 FCOS 四大投研知识源（带指纹缓存，确保 WeakMap BM25 倒排索引 100% 复用）。 */
export function collectLocalFcosKnowledgeDocs(): KnowledgeIndexDoc[] {
  let rawNotes = "";
  let rawDocs = "";
  let rawExps = "";
  let rawBriefs = "";
  try {
    rawNotes = localStorage.getItem("fcos_daily_market_journal_v1") || "";
    rawDocs = localStorage.getItem("fcos_knowledge_items_v2") || "";
    rawExps = localStorage.getItem("fcos_agent_learned_exp_v1") || "";
    rawBriefs =
      localStorage.getItem("fcos_briefings_v2") ??
      localStorage.getItem("fcos_intel_briefings_v1") ??
      "";
  } catch {
    // ignore storage read error
  }
  const sig = `${rawNotes.length}:${rawDocs.length}:${rawExps.length}:${rawBriefs.length}|${rawNotes.slice(0, 64)}|${rawDocs.slice(0, 64)}|${rawExps.slice(0, 64)}|${rawBriefs.slice(0, 64)}`;
  if (sig === _cachedDocsSig && _cachedDocsArr.length > 0) {
    return _cachedDocsArr;
  }

  const out: KnowledgeIndexDoc[] = [];

  const splitTks = (raw: unknown): string[] =>
    String(raw ?? "")
      .split(/[,，\s/;]+/)
      .map((s) => s.replace(/^\$/, "").trim().toUpperCase())
      .filter((s) => /^[A-Z0-9.-]{1,8}$/.test(s));

  try {
    const notes = JSON.parse(rawNotes || "[]");
    if (Array.isArray(notes)) {
      for (const n of notes) {
        if (!n || typeof n !== "object") continue;
        out.push({
          id: String(n.id ?? `note-${out.length}`),
          kind: "daily_note",
          title: String(n.prediction || n.title || "每日行情记录").slice(0, 96),
          tickers: splitTks(n.tickers),
          category: "每日复盘",
          date: String(n.date ?? ""),
          body: [n.prediction, n.analysis, n.actualOutcome ?? n.actualResult, n.reviewSummary, n.lessonNote]
            .filter(Boolean)
            .join(" "),
          badge: String(n.hitStatus ?? "pending"),
        });
      }
    }
  } catch {
    // ignore
  }

  try {
    const docs = JSON.parse(rawDocs || "[]");
    if (Array.isArray(docs)) {
      for (const d of docs) {
        if (!d || typeof d !== "object") continue;
        const fullBody = String(d.summary ?? "");
        const baseId = String(d.id ?? `doc-${out.length}`);
        const baseTitle = String(d.title ?? "未命名研报");
        const baseTickers = splitTks(d.ticker);
        const baseCat = String(d.category ?? "研究资料");
        const baseDate = String(d.date ?? "");
        // 长文档自动按 ~700 字符重叠切片，避免深研报告/书籍核心数据被单段截断淹没
        if (fullBody.length > 900) {
          const chunkSize = 700;
          const step = 580;
          let part = 0;
          for (let pos = 0; pos < fullBody.length && part < 6; pos += step) {
            const slice = fullBody.slice(pos, pos + chunkSize).trim();
            if (!slice) break;
            part += 1;
            out.push({
              id: `${baseId}#p${part}`,
              kind: "research_doc",
              title: `${baseTitle} (节选 ${part})`,
              tickers: baseTickers,
              category: baseCat,
              date: baseDate,
              body: slice,
            });
          }
        } else {
          out.push({
            id: baseId,
            kind: "research_doc",
            title: baseTitle,
            tickers: baseTickers,
            category: baseCat,
            date: baseDate,
            body: fullBody,
          });
        }
      }
    }
  } catch {
    // ignore
  }

  try {
    const exps = JSON.parse(rawExps || "[]");
    if (Array.isArray(exps)) {
      for (const e of exps) {
        if (!e || typeof e !== "object") continue;
        out.push({
          id: String(e.id ?? `exp-${out.length}`),
          kind: "experience",
          title: `经验 · ${String(e.tickers || "通用")}`,
          tickers: splitTks(e.tickers),
          category: "复盘经验库",
          date: String(e.date ?? ""),
          body: String(e.lesson ?? ""),
          badge: String(e.hitStatus ?? "hit"),
        });
      }
    }
  } catch {
    // ignore
  }

  try {
    const briefs = JSON.parse(rawBriefs || "[]");
    if (Array.isArray(briefs)) {
      for (const b of briefs.slice(0, 120)) {
        if (!b || typeof b !== "object") continue;
        out.push({
          id: String(b.id ?? `brief-${out.length}`),
          kind: "briefing",
          title: String(b.title ?? ""),
          tickers: Array.isArray(b.tickers) ? b.tickers.map((t: unknown) => String(t).toUpperCase()) : [],
          category: String(b.intelCategory || b.category || "高优情报"),
          date: String(b.publishedAt ?? "").slice(0, 10),
          body: String(b.summary ?? ""),
          badge: b.verified ? `${b.tier ?? "S2"}·已核验` : String(b.tier ?? "S2"),
        });
      }
    }
  } catch {
    // ignore
  }

  _cachedDocsSig = sig;
  _cachedDocsArr = out;
  return out;
}

/** 按 Obsidian `[[TICKER]]` 双向链接逻辑，聚合全库所有提及该标的的复盘、经验、研报与情报。 */
export function buildTickerBacklinks(
  ticker: string,
  docs?: KnowledgeIndexDoc[]
): KnowledgeIndexDoc[] {
  const clean = ticker.trim().toUpperCase();
  if (!clean) return [];
  const all = docs ?? collectLocalFcosKnowledgeDocs();
  const re = new RegExp(`(?:^|[^A-Z0-9])${clean.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:$|[^A-Z0-9])`);
  return all.filter(
    (d) =>
      d.tickers.includes(clean) ||
      re.test(d.title.toUpperCase()) ||
      re.test(d.body.toUpperCase())
  );
}
