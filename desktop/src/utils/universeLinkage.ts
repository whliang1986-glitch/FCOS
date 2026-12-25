import type { BriefingEntry, GraphRelationItem, UniverseAsset } from "../data/fcosData";

export interface OutsideUniverseOpportunity {
  id: string;
  ticker: string;
  allTickers: string[];
  title: string;
  summary: string;
  source: string;
  tier: "S1" | "S2";
  confidence: number;
  observedAt: string;
}

const OUTSIDE_OPPS_STORAGE_KEY = "fcos_outside_opportunities_v1";

const BROAD_MACRO_TICKERS = new Set(["SPY", "QQQ", "IWM", "DIA", "VIX", "TLT", "GLD", "USO", "DXY", "MACRO"]);

const KNOWN_SUPPLY_LINKS: readonly [string, string, string, string][] = [
  ["ASML", "TSM", "EUV 光刻机核心供应", "ASML 垄断极紫外光刻机，直接决定 TSM 先进制程扩产节奏"],
  ["TSM", "NVDA", "先进制程与 CoWoS 封装", "台积电承接 NVIDIA AI GPU 晶圆代工与 CoWoS 先进封装"],
  ["TSM", "AAPL", "旗舰芯片独家代工", "台积电承接苹果 A/M 系列芯片最先进制程代工"],
  ["TSM", "AMD", "AI 加速器与 CPU 代工", "台积电为 AMD 提供 MI 系列与 EPYC 先进制程代工"],
  ["TSM", "AVGO", "定制 AI ASIC 代工", "台积电承接博通定制化 AI ASIC 芯片制造"],
  ["MU", "NVDA", "HBM3E 高带宽存储供应", "美光 HBM3E 供应 NVIDIA AI 算力卡"],
  ["NVDA", "MSFT", "AI 算力集群供应", "微软 Azure 资本开支高度拉动 NVIDIA GPU 采购"],
  ["NVDA", "AMZN", "云端 AI 算力供应", "AWS AI 训练与推理集群采购 NVIDIA GPU"],
  ["NVDA", "GOOGL", "云端 AI 算力供应", "Google Cloud 采购 GPU 与自研 TPU 并行"],
  ["NVDA", "META", "AI 大模型集群采购", "Meta 大规模采购 NVIDIA GPU 支撑 Llama 与推荐系统"],
  ["NVDA", "TSLA", "自动驾驶训练集群", "特斯拉 FSD 训练算力集群采购 NVIDIA GPU"],
  ["NVDA", "SMCI", "AI 服务器整机集成", "超微电脑集成 NVIDIA GPU 交付液冷 AI 服务器"],
  ["VRT", "NVDA", "液冷与电源基础设施", "Vertiv 为 NVIDIA 高功耗 AI 机柜提供液冷与 UPS"],
  ["VRT", "MSFT", "数据中心散热电力", "Vertiv 受益于云厂商 AI 数据中心配电与液冷建设"],
  ["VST", "MSFT", "核电与稳定电力供应", "Vistra 核电/气电装机受益于 AI 数据中心长期购电"],
  ["CEG", "MSFT", "核电长期 PPA 供电", "Constellation 核电为微软数据中心提供零碳基荷电力"],
  ["ETN", "VRT", "电网配电协同", "伊顿电气设备与数据中心供配电基础设施高度协同"],
  ["ARM", "AAPL", "芯片指令集架构授权", "苹果自研芯片基于 ARM 架构授权"],
  ["ARM", "NVDA", "Grace CPU 架构授权", "NVIDIA Grace CPU 采用 ARM 架构"],
  ["AVGO", "GOOGL", "定制 TPU 联合设计", "博通参与谷歌定制 AI 芯片 TPU 后端设计与互联"],
  ["AVGO", "META", "定制 AI 芯片与网络", "博通为 Meta 提供定制 ASIC 与高速以太网交换芯片"],
];

function pairExists(
  relations: GraphRelationItem[],
  a: string,
  b: string
): boolean {
  const au = a.toUpperCase();
  const bu = b.toUpperCase();
  return relations.some(
    (r) =>
      (r.source_ticker.toUpperCase() === au && r.target_ticker.toUpperCase() === bu) ||
      (r.source_ticker.toUpperCase() === bu && r.target_ticker.toUpperCase() === au)
  );
}

function extractSectorKeywords(group: string): string[] {
  return group
    .split(/[、,，/|\s与和及（）()]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2 && s !== "美股" && s !== "核心" && s !== "研究" && s !== "标的" && s !== "ETF");
}

/**
 * 新标的入库资产宇宙时，自动推导供应链/同行业初始关联边（去重，最多 3 条，标注 AI 自动关联）。
 */
export function deriveAutoRelationsForNewAsset(
  newAsset: UniverseAsset,
  existingAssets: UniverseAsset[],
  existingRelations: GraphRelationItem[]
): Omit<GraphRelationItem, "id">[] {
  // ETF 不参与行业关键词联动或上下游模板推导，仅通过动态成分股持仓与个股建立「成分股归属」边
  if (isEtfAsset(newAsset)) {
    return [];
  }
  const tk = newAsset.ticker.trim().toUpperCase();
  const stockOnlyExisting = existingAssets.filter((a) => !isEtfAsset(a));
  const existingSet = new Set(stockOnlyExisting.map((a) => a.ticker.trim().toUpperCase()));
  const out: Omit<GraphRelationItem, "id">[] = [];
  const addedPairs = new Set<string>();

  const pushUnique = (
    src: string,
    dst: string,
    relation_type: string,
    evidence_tier: "A" | "B" | "C",
    mechanism: string
  ) => {
    const key = [src, dst].sort().join("::");
    if (src === dst || addedPairs.has(key) || pairExists(existingRelations, src, dst)) return;
    addedPairs.add(key);
    out.push({
      source_ticker: src,
      target_ticker: dst,
      relation_type,
      evidence_tier,
      status: "active",
      mechanism,
    });
  };

  // 1) 优先匹配已知高置信上下游供应链模板
  for (const [src, dst, relType, mech] of KNOWN_SUPPLY_LINKS) {
    if (src === tk && existingSet.has(dst)) {
      pushUnique(src, dst, `${relType}（AI 自动关联）`, "B", mech);
    } else if (dst === tk && existingSet.has(src)) {
      pushUnique(src, dst, `${relType}（AI 自动关联）`, "B", mech);
    }
    if (out.length >= 3) return out;
  }

  // 2) 若无直接上下游模板命中，按基础行业分组关键词自动关联同赛道核心个股（严格排除 ETF，优先连 T1）
  const kwNew = extractSectorKeywords(newAsset.group || "");
  if (kwNew.length > 0 && out.length < 2) {
    const tierRank = (t: string) => (t === "T1" ? 0 : t === "T2" ? 1 : 2);
    const peers = stockOnlyExisting
      .filter((a) => a.ticker.toUpperCase() !== tk)
      .sort((a, b) => tierRank(a.tier) - tierRank(b.tier));
    for (const peer of peers) {
      const kwPeer = extractSectorKeywords(peer.group || "");
      const shared = kwNew.find((k) => kwPeer.some((p) => p.includes(k) || k.includes(p)));
      if (shared) {
        pushUnique(
          peer.ticker.toUpperCase(),
          tk,
          `${shared}赛道联动（AI 自动关联）`,
          "C",
          `依据资产宇宙基础行业分组「${shared}」自动建立同赛道传导关联，可在右侧随时手动修改或删除。`
        );
        if (out.length >= 2) break;
      }
    }
  }
  return out;
}

/**
 * 从智能体已核验的多标的情报中自动提炼资产宇宙内标的的关联关系。
 */
export function deriveCoMentionRelationsFromBriefings(
  briefings: BriefingEntry[],
  assets: UniverseAsset[],
  existingRelations: GraphRelationItem[]
): Omit<GraphRelationItem, "id">[] {
  // 严格排除 ETF：避免多只 ETF 在同一条宏观新闻中被提及而错误互联
  const universeSet = new Set(
    assets.filter((a) => !isEtfAsset(a)).map((a) => a.ticker.trim().toUpperCase())
  );
  const out: Omit<GraphRelationItem, "id">[] = [];
  const added = new Set<string>();

  for (const b of briefings) {
    if (!b.verified && b.tier !== "S1") continue;
    const matched = Array.from(
      new Set(
        (b.tickers ?? [])
          .map((t) => t.trim().toUpperCase())
          .filter((t) => universeSet.has(t) && !BROAD_MACRO_TICKERS.has(t))
      )
    );
    if (matched.length < 2) continue;
    const [a, c] = [matched[0], matched[1]];
    const key = [a, c].sort().join("::");
    if (added.has(key) || pairExists(existingRelations, a, c)) continue;
    added.add(key);
    out.push({
      source_ticker: a,
      target_ticker: c,
      relation_type: "AI 情报共现传导",
      evidence_tier: b.verified ? "B" : "C",
      status: "active",
      mechanism: `智能体情报自动关联：${b.title.slice(0, 120)}`,
    });
    if (out.length >= 4) break;
  }
  return out;
}

/**
 * 按「资产宇宙 + 研究层级 (T1/T2/T3)」对实时情报进行降噪分流：
 * - T1 深度研究：全量高优保留；
 * - T2 活跃跟踪：保留 S1/S2/S3；
 * - T3 观察池：仅保留 S1/S2 重大事件；
 * - 池外标的：默认静默滤除噪音，仅「高确定性 S1 重大机会」送入右上角通知信箱。
 */
export function partitionBriefingsByUniverse(
  entries: BriefingEntry[],
  assets: UniverseAsset[]
): {
  kept: BriefingEntry[];
  outsideOpportunities: OutsideUniverseOpportunity[];
  filteredNoiseCount: number;
} {
  if (assets.length === 0) {
    return { kept: entries, outsideOpportunities: [], filteredNoiseCount: 0 };
  }
  const tierMap = new Map<string, "T1" | "T2" | "T3">();
  for (const a of assets) {
    tierMap.set(a.ticker.trim().toUpperCase(), a.tier);
  }

  const kept: BriefingEntry[] = [];
  const outsideOpportunities: OutsideUniverseOpportunity[] = [];
  let filteredNoiseCount = 0;

  for (const b of entries) {
    const rawTickers = (b.tickers ?? []).map((t) => t.trim().toUpperCase()).filter(Boolean);
    const nonMacroTickers = rawTickers.filter((t) => !BROAD_MACRO_TICKERS.has(t));

    // 纯宏观/无特定个股代码的情报保留（保障 L2 宏观大局视野）
    if (nonMacroTickers.length === 0) {
      kept.push(b);
      continue;
    }

    // 检查是否命中资产宇宙及其最高研究层级
    let bestTier: "T1" | "T2" | "T3" | null = null;
    for (const tk of nonMacroTickers) {
      const t = tierMap.get(tk);
      if (t === "T1") {
        bestTier = "T1";
        break;
      }
      if (t === "T2") bestTier = "T2";
      if (t === "T3" && bestTier === null) bestTier = "T3";
    }

    if (bestTier === "T1") {
      kept.push(b);
    } else if (bestTier === "T2") {
      if (b.tier === "S1" || b.tier === "S2" || b.tier === "S3") {
        kept.push(b);
      } else {
        filteredNoiseCount += 1;
      }
    } else if (bestTier === "T3") {
      if (b.tier === "S1" || b.tier === "S2") {
        kept.push(b);
      } else {
        filteredNoiseCount += 1;
      }
    } else {
      // 池外标的：严控噪音，仅极高确定性（S1 且置信度>=0.85 或已核验/官方源）推入右上角机会信箱
      const rawConf = b.verificationConfidence ?? (b.verified ? 0.9 : b.tier === "S1" ? 0.82 : 0.55);
      const conf = rawConf > 1 ? rawConf / 100 : rawConf;
      const srcName = b.evidenceChain?.sourceName || b.category || "实时情报源";
      const isOfficial = /sec|reuters|bloomberg|federal reserve|official|8-k|10-k|filing/i.test(
        `${srcName} ${b.title}`
      );
      if (b.tier === "S1" && (b.verified || conf >= 0.85 || isOfficial)) {
        outsideOpportunities.push({
          id: `out-${b.id}`,
          ticker: nonMacroTickers[0],
          allTickers: nonMacroTickers.slice(0, 4),
          title: b.title,
          summary: b.summary || b.title,
          source: srcName,
          tier: "S1",
          confidence: Math.min(0.99, Math.max(0.85, conf)),
          observedAt: b.publishedAt || new Date().toISOString(),
        });
      } else {
        filteredNoiseCount += 1;
      }
    }
  }

  return { kept, outsideOpportunities, filteredNoiseCount };
}

export function isEtfAsset(asset: UniverseAsset): boolean {
  const at = (asset.asset_type || "").trim().toUpperCase();
  const fr = (asset.filing_regime || "").trim().toUpperCase();
  if (at === "ETF" || fr === "ETF") return true;
  if (at === "REIT" || at === "COMMON_STOCK" || at === "STOCK" || at === "ADR") return false;
  const text = `${asset.issuer || ""} ${asset.group || ""}`.toUpperCase();
  if (
    text.includes("REALTY") ||
    text.includes("REIT") ||
    text.includes("PROPERTY") ||
    text.includes("BANCORP") ||
    text.includes("NORTHERN TRUST") ||
    text.includes("BANK")
  ) {
    return false;
  }
  if (text.includes("ETF") || text.includes("INDEX FUND")) return true;
  return (
    text.includes("TRUST") &&
    (text.includes("SPDR") ||
      text.includes("ISHARES") ||
      text.includes("INVESCO") ||
      text.includes("VANECK") ||
      text.includes("SELECT SECTOR") ||
      text.includes("QQQ") ||
      text.includes("S&P") ||
      text.includes("RUSSELL") ||
      text.includes("NASDAQ") ||
      text.includes("DOW JONES"))
  );
}

/**
 * 清理历史上误生成的 ETF ↔ ETF 自动关联边（例如同属「指数与主题 ETF」分组触发的虚线联动）。
 */
export function pruneAutoEtfToEtfRelations(
  relations: GraphRelationItem[],
  assets: UniverseAsset[]
): GraphRelationItem[] {
  const etfSet = new Set(
    assets.filter(isEtfAsset).map((a) => a.ticker.trim().toUpperCase())
  );
  if (etfSet.size < 2) return relations;
  const filtered = relations.filter((r) => {
    const src = r.source_ticker.trim().toUpperCase();
    const dst = r.target_ticker.trim().toUpperCase();
    if (!etfSet.has(src) || !etfSet.has(dst)) return true;
    const isAuto =
      r.evidence_tier === "C" ||
      /自动关联|赛道联动|情报共现|成分股|同行业 ETF/i.test(r.relation_type) ||
      /自动建立同赛道|智能体情报自动关联/i.test(r.mechanism);
    return !isAuto;
  });
  return filtered.length === relations.length ? relations : filtered;
}

/**
 * 第一层：根据 Rust 动态拉取的实时 ETF 持仓（零硬编码）与 FCOS 资产宇宙做交集对账：
 * - 新增：已在资产宇宙中且存在于最新持仓中的标的 → 自动建立 `成分股归属` 边；
 * - 剔除：若持仓已完整拉取（>= 15 只），此前标记为 `成分股归属` 但已不在最新持仓中的旧边 → 自动移除。
 */
export function reconcileEtfHoldingRelations(
  etfTicker: string,
  holdings: Array<{ symbol: string; name?: string; weight_pct?: number }>,
  universeAssets: UniverseAsset[],
  existingRelations: GraphRelationItem[],
  asOf: string,
  source: string
): {
  toAdd: Omit<GraphRelationItem, "id">[];
  toRemoveIds: number[];
} {
  const etf = etfTicker.trim().toUpperCase();
  const holdingMap = new Map<string, { name: string; weight_pct: number }>();
  for (const h of holdings) {
    const s = h.symbol.trim().toUpperCase();
    if (s && s !== etf) {
      holdingMap.set(s, { name: h.name || "", weight_pct: h.weight_pct ?? 0 });
    }
  }

  const universeMap = new Map<string, UniverseAsset>();
  for (const a of universeAssets) {
    universeMap.set(a.ticker.trim().toUpperCase(), a);
  }

  const toAdd: Omit<GraphRelationItem, "id">[] = [];
  const added = new Set<string>();

  for (const [sym, info] of holdingMap.entries()) {
    const asset = universeMap.get(sym);
    if (!asset || isEtfAsset(asset)) continue;
    if (added.has(sym) || pairExists(existingRelations, sym, etf)) continue;
    added.add(sym);
    const wt = info.weight_pct > 0 ? `（权重 ${info.weight_pct.toFixed(2)}%）` : "";
    toAdd.push({
      source_ticker: sym,
      target_ticker: etf,
      relation_type: "成分股归属",
      evidence_tier: "B",
      status: "active",
      mechanism: `${asset.issuer || sym} 为 ${etf} 成分股${wt}（动态持仓同步 · ${source} · ${asOf}）`,
    });
  }

  // 仅当本次拉取到较完整持仓（>= 15 只）时才执行自动剔除，防止 Top-10 兜底误删第 11~100 名成分股
  const toRemoveIds: number[] = [];
  if (holdingMap.size >= 15) {
    for (const r of existingRelations) {
      const isConstituentEdge =
        r.relation_type.includes("成分股") &&
        (r.target_ticker.toUpperCase() === etf || r.source_ticker.toUpperCase() === etf);
      if (!isConstituentEdge) continue;
      const member =
        r.target_ticker.toUpperCase() === etf
          ? r.source_ticker.toUpperCase()
          : r.target_ticker.toUpperCase();
      if (!holdingMap.has(member)) {
        toRemoveIds.push(r.id);
      }
    }
  }

  return { toAdd, toRemoveIds };
}

/**
 * 第二层：从实时情报中侦测指数/ETF 调仓公告（纳入/剔除/季度调样），
 * 立即触发受影响 ETF 持仓缓存强刷，并按公告增量修正资产宇宙内标的的成分股关联。
 */
export function detectRebalanceAnnouncements(
  briefings: BriefingEntry[],
  universeAssets: UniverseAsset[],
  existingRelations: GraphRelationItem[]
): {
  etfsToForceRefresh: string[];
  toAdd: Omit<GraphRelationItem, "id">[];
  toRemoveIds: number[];
} {
  const universeEtfs = universeAssets.filter(isEtfAsset).map((a) => a.ticker.trim().toUpperCase());
  if (universeEtfs.length === 0) {
    return { etfsToForceRefresh: [], toAdd: [], toRemoveIds: [] };
  }
  const universeEtfSet = new Set(universeEtfs);
  const universeStocks = new Set(
    universeAssets.filter((a) => !isEtfAsset(a)).map((a) => a.ticker.trim().toUpperCase())
  );

  const rebalanceRe =
    /rebalance|constituent|index\s+(add|remov|chang|review)|added\s+to\s+(the\s+)?(s&p|nasdaq|russell|dow)|join(s|ing)?\s+(the\s+)?(s&p|nasdaq|russell|dow)|removed\s+from\s+(the\s+)?(s&p|nasdaq|russell|dow)|dropped\s+from|成分股调整|成分股|季度调样|调入|调出|纳入.*指数|剔除.*指数/i;
  const removeCueRe = /removed\s+from|dropped\s+from|excluded\s+from|剔除|调出|移出成分/i;
  const addCueRe = /added\s+to|join(s|ing)?\s+(the\s+)?|included\s+in|纳入|调入|新增成分/i;

  const etfsToForceRefresh = new Set<string>();
  const toAdd: Omit<GraphRelationItem, "id">[] = [];
  const toRemoveIds = new Set<number>();
  const addedKeys = new Set<string>();

  for (const b of briefings) {
    const text = `${b.title || ""} ${b.summary || ""}`;
    if (!rebalanceRe.test(text)) continue;

    // 匹配用户资产宇宙里实际持有的对应 ETF
    const hitEtfs = new Set<string>();
    for (const tk of b.tickers ?? []) {
      const up = tk.trim().toUpperCase();
      if (universeEtfSet.has(up)) hitEtfs.add(up);
    }
    if (/s&p\s*500|标普\s*500/i.test(text)) {
      for (const e of ["SPY", "VOO", "IVV"]) if (universeEtfSet.has(e)) hitEtfs.add(e);
    }
    if (/nasdaq[\s-]*100|纳斯达克\s*100|纳指\s*100/i.test(text)) {
      for (const e of ["QQQ", "QQQM"]) if (universeEtfSet.has(e)) hitEtfs.add(e);
    }
    if (/russell\s*2000|罗素\s*2000/i.test(text) && universeEtfSet.has("IWM")) {
      hitEtfs.add("IWM");
    }
    if (/dow\s*jones|道琼斯/i.test(text) && universeEtfSet.has("DIA")) {
      hitEtfs.add("DIA");
    }
    if (hitEtfs.size === 0) continue;

    hitEtfs.forEach((e) => etfsToForceRefresh.add(e));

    const hitStocks = (b.tickers ?? [])
      .map((t) => t.trim().toUpperCase())
      .filter((t) => universeStocks.has(t));
    if (hitStocks.length === 0) continue;

    const isRemove = removeCueRe.test(text) && !addCueRe.test(text);
    const isAdd = addCueRe.test(text);

    for (const etf of hitEtfs) {
      for (const st of hitStocks) {
        if (isRemove) {
          for (const r of existingRelations) {
            if (
              r.relation_type.includes("成分股") &&
              ((r.source_ticker.toUpperCase() === st && r.target_ticker.toUpperCase() === etf) ||
                (r.source_ticker.toUpperCase() === etf && r.target_ticker.toUpperCase() === st))
            ) {
              toRemoveIds.add(r.id);
            }
          }
        } else if (isAdd) {
          const key = `${st}::${etf}`;
          if (!addedKeys.has(key) && !pairExists(existingRelations, st, etf)) {
            addedKeys.add(key);
            toAdd.push({
              source_ticker: st,
              target_ticker: etf,
              relation_type: "成分股归属",
              evidence_tier: b.verified ? "A" : "B",
              status: "active",
              mechanism: `依据指数/ETF 调仓公告自动新增：${b.title.slice(0, 100)}`,
            });
          }
        }
      }
    }
  }

  return {
    etfsToForceRefresh: Array.from(etfsToForceRefresh),
    toAdd,
    toRemoveIds: Array.from(toRemoveIds),
  };
}

/**
 * 第三层兜底：当公开 ETF 持仓接口临时不可用时，仅按动态画像行业分组建立 C 级弱关联（可手动编辑/驳回）。
 */
export function deriveSectorEtfFallbackRelations(
  etfAsset: UniverseAsset,
  universeAssets: UniverseAsset[],
  existingRelations: GraphRelationItem[]
): Omit<GraphRelationItem, "id">[] {
  const etf = etfAsset.ticker.trim().toUpperCase();
  const etfKw = extractSectorKeywords(`${etfAsset.group || ""} ${etfAsset.issuer || ""}`);
  if (etfKw.length === 0) return [];
  const out: Omit<GraphRelationItem, "id">[] = [];
  for (const a of universeAssets) {
    const sym = a.ticker.trim().toUpperCase();
    if (sym === etf || isEtfAsset(a) || pairExists(existingRelations, sym, etf)) continue;
    const stockKw = extractSectorKeywords(a.group || "");
    const shared = etfKw.find((k) => stockKw.some((p) => p.includes(k) || k.includes(p)));
    if (shared) {
      out.push({
        source_ticker: sym,
        target_ticker: etf,
        relation_type: `同行业 ETF 候选（${shared}）`,
        evidence_tier: "C",
        status: "pending_review",
        mechanism: `暂未获取到 ${etf} 实时持仓明细，依据基础行业分组「${shared}」生成 C 级候选关联，可在右侧核准或驳回。`,
      });
    }
  }
  return out;
}

export function loadOutsideOpportunities(): OutsideUniverseOpportunity[] {
  try {
    const raw = localStorage.getItem(OUTSIDE_OPPS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as OutsideUniverseOpportunity[];
    return Array.isArray(parsed) ? parsed.slice(0, 30) : [];
  } catch {
    return [];
  }
}

export function saveOutsideOpportunities(items: OutsideUniverseOpportunity[]): void {
  try {
    localStorage.setItem(OUTSIDE_OPPS_STORAGE_KEY, JSON.stringify(items.slice(0, 30)));
  } catch {
    // ignore storage quota errors
  }
}
