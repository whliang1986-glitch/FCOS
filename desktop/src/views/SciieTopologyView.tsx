import { memo, useEffect, useMemo, useState } from "react";
import { GitBranch, Check, X, ShieldCheck, Plus, Maximize2, Minimize2, Trash2, Edit3, Download, RefreshCw, PanelRightOpen, PanelRightClose } from "lucide-react";
import { downloadSciieJsonCanvas } from "../utils/jsonCanvas";
import { isEtfAsset } from "../utils/universeLinkage";
import {
  GraphRelationItem,
  IndustryTagItem,
  TaggedEntityItem,
  UniverseAsset,
} from "../data/fcosData";
import { ContextMenuItem } from "../components/ContextMenu";
import { ObsidianGraphView } from "../components/ObsidianGraphView";
import { AppLanguage, pickLang } from "../i18n/translations";

interface SciieTopologyViewProps {
  language?: AppLanguage;
  assets?: UniverseAsset[];
  tags?: IndustryTagItem[];
  tagMappings?: Record<string, TaggedEntityItem[]>;
  isLight?: boolean;
  isVisible?: boolean;
  relations: GraphRelationItem[];
  onReviewRelation: (id: number, decision: "active" | "rejected") => void;
  onAddRelation: (rel: Omit<GraphRelationItem, "id">) => void;
  onDeleteRelation?: (id: number) => void;
  onUpdateRelation?: (id: number, patch: Partial<GraphRelationItem>) => void;
  onSyncEtfHoldings?: () => void;
  onClickTicker: (ticker: string) => void;
  onOpenContextMenu: (e: React.MouseEvent, items: ContextMenuItem[]) => void;
  onToast?: (msg: string) => void;
}

export const SciieTopologyView = memo(function SciieTopologyView({
  language = "zh-CN",
  assets = [],
  tags = [],
  tagMappings = {},
  isLight = false,
  isVisible = true,
  relations,
  onReviewRelation,
  onAddRelation,
  onDeleteRelation,
  onUpdateRelation,
  onSyncEtfHoldings,
  onClickTicker,
  onOpenContextMenu,
  onToast,
}: SciieTopologyViewProps) {
  const [graphMaximized, setGraphMaximized] = useState(false);
  const [reviewQueueOpen, setReviewQueueOpen] = useState(false);
  const [editingRelId, setEditingRelId] = useState<number | null>(null);
  const [relStatusFilter, setRelStatusFilter] = useState<"ALL" | "pending_review" | "active" | "rejected">("ALL");
  const [queueVisibleLimit, setQueueVisibleLimit] = useState(40);
  const { pendingReviewCount, activeRelCount, rejectedRelCount } = useMemo(() => {
    let pending = 0;
    let active = 0;
    let rejected = 0;
    for (const r of relations) {
      if (r.status === "pending_review") pending += 1;
      else if (r.status === "active") active += 1;
      else if (r.status === "rejected") rejected += 1;
    }
    return { pendingReviewCount: pending, activeRelCount: active, rejectedRelCount: rejected };
  }, [relations]);
  const filteredQueueRelations = useMemo(() => {
    if (!reviewQueueOpen) return [];
    const rank = (s: GraphRelationItem["status"]) =>
      s === "pending_review" ? 0 : s === "active" ? 1 : 2;
    return relations
      .filter((r) => relStatusFilter === "ALL" || r.status === relStatusFilter)
      .sort((a, b) => rank(a.status) - rank(b.status));
  }, [relations, relStatusFilter, reviewQueueOpen]);
  useEffect(() => {
    setQueueVisibleLimit(40);
  }, [relStatusFilter, reviewQueueOpen]);
  // 300 标的防拥挤视图过滤：默认资产 > 30 时聚焦「已关联 + T1 核心」，可一键切「全部入库」或「仅 T1」
  const [nodeScope, setNodeScope] = useState<"linked_and_t1" | "all" | "t1_only">(() =>
    assets.length > 30 ? "linked_and_t1" : "all"
  );
  const hasUniverseEtfs = useMemo(() => assets.some(isEtfAsset), [assets]);

  const visibleGraphAssets = useMemo(() => {
    if (nodeScope === "all") return assets;
    if (nodeScope === "t1_only") return assets.filter((a) => a.tier === "T1");
    const linked = new Set<string>();
    for (const r of relations) {
      if (r.status !== "rejected") {
        linked.add(r.source_ticker.toUpperCase());
        linked.add(r.target_ticker.toUpperCase());
      }
    }
    const filtered = assets.filter((a) => a.tier === "T1" || linked.has(a.ticker.toUpperCase()));
    return filtered.length > 0 ? filtered : assets.slice(0, 40);
  }, [assets, relations, nodeScope]);

  useEffect(() => {
    if (!graphMaximized) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setGraphMaximized(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [graphMaximized]);
  const [showAddModal, setShowAddModal] = useState(false);
  const [srcTicker, setSrcTicker] = useState("");
  const [dstTicker, setDstTicker] = useState("");
  const [relType, setRelType] = useState("供应链/成分股关联");
  const [mechanism, setMechanism] = useState("");

  const buildRelMenu = (rel: GraphRelationItem): ContextMenuItem[] => [
    {
      id: "approve",
      label: "人工核准晋升 (B 级)",
      tone: "success",
      onClick: () => onReviewRelation(rel.id, "active"),
    },
    {
      id: "reject",
      label: "证伪驳回 (标记 X)",
      tone: "danger",
      onClick: () => onReviewRelation(rel.id, "rejected"),
    },
    {
      id: "src",
      label: `查看上游 ${rel.source_ticker}`,
      dividerBefore: true,
      onClick: () => onClickTicker(rel.source_ticker),
    },
    {
      id: "dst",
      label: `查看下游 ${rel.target_ticker}`,
      onClick: () => onClickTicker(rel.target_ticker),
    },
  ];

  const handleCreate = (e: React.FormEvent) => {
    e.preventDefault();
    if (!srcTicker.trim() || !dstTicker.trim() || !relType.trim()) return;
    if (editingRelId !== null && onUpdateRelation) {
      onUpdateRelation(editingRelId, {
        source_ticker: srcTicker.trim().toUpperCase(),
        target_ticker: dstTicker.trim().toUpperCase(),
        relation_type: relType.trim(),
        mechanism: mechanism.trim() || "已调整供应链传导关系",
      });
      setEditingRelId(null);
    } else {
      onAddRelation({
        source_ticker: srcTicker.trim().toUpperCase(),
        target_ticker: dstTicker.trim().toUpperCase(),
        relation_type: relType.trim(),
        evidence_tier: "C",
        status: "pending_review",
        mechanism: mechanism.trim() || "人工录入候选关系，等待 A/B 级证据核实。",
      });
    }
    setShowAddModal(false);
    setMechanism("");
  };

  return (
    <div className="grid grid-cols-12 gap-4 h-full min-h-0 overflow-hidden">
      {/* Left: Enlarged Interactive Supply Chain Graph (Full 12 cols when queue collapsed, 8 cols when expanded) */}
      <div
        className={
          graphMaximized
            ? "absolute inset-2 z-30 hud-panel hud-panel-glow rounded-xl p-4 flex flex-col min-h-0 overflow-hidden shadow-2xl"
            : `${reviewQueueOpen ? "col-span-8" : "col-span-12"} hud-panel hud-panel-glow rounded-xl p-4 flex flex-col min-h-0 overflow-hidden`
        }
      >
        <div className="flex items-center justify-between border-b border-cyan-500/15 pb-3 mb-2">
          <div className="flex items-center gap-2 text-cyan-300">
            <GitBranch className="w-4 h-4" />
            <span className="text-xs font-mono uppercase tracking-wider">
              {pickLang(language, "供应链图谱", "Supply Chain Graph", "サプライチェーン図", "供應鏈圖譜")}
            </span>
          </div>
          <div className="flex items-center gap-2 text-[11px] font-mono flex-wrap">
            <div className="flex items-center bg-[#050B14] border border-slate-700 rounded-lg p-0.5">
              {(
                [
                  ["linked_and_t1", pickLang(language, "已关联+T1", "Linked+T1")],
                  ["all", pickLang(language, `全部入库(${assets.length})`, `All(${assets.length})`)],
                  ["t1_only", pickLang(language, "仅 T1", "T1 Only")],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setNodeScope(id)}
                  className={`px-2 py-0.5 rounded cursor-pointer ${
                    nodeScope === id ? "bg-cyan-500/20 text-cyan-300 font-bold" : "text-[#8295A8]"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
            {hasUniverseEtfs && onSyncEtfHoldings && (
              <button
                type="button"
                onClick={onSyncEtfHoldings}
                className="px-2 py-1 rounded-lg border bg-cyan-500/15 hover:bg-cyan-500/25 border-cyan-400/45 text-cyan-300 flex items-center gap-1 transition cursor-pointer"
                title={pickLang(language, "从公开数据源实时拉取已入库 ETF 最新成分股持仓并自动更新图谱关联", "Refresh live ETF holdings and reconcile constituent links")}
              >
                <RefreshCw className="w-3 h-3" /> {pickLang(language, "刷新 ETF 持仓", "Sync ETF Holdings")}
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                const n = downloadSciieJsonCanvas(relations, assets);
                onToast?.(
                  pickLang(
                    language,
                    `已按 JSON Canvas 1.0 标准导出 SCIIE 图谱（${n} 节点 · 可直接用 Obsidian Canvas 打开）`,
                    `Exported SCIIE graph as JSON Canvas 1.0 (${n} nodes)`
                  )
                );
              }}
              className="px-2 py-1 rounded-lg border bg-emerald-500/15 hover:bg-emerald-500/25 border-emerald-400/45 text-emerald-300 flex items-center gap-1 transition cursor-pointer"
              title={pickLang(language, "按 Obsidian JSON Canvas 1.0 开放规范导出 .canvas 文件", "Export as JSON Canvas 1.0 (.canvas)")}
            >
              <Download className="w-3 h-3" /> {pickLang(language, "导出 .canvas", "Export .canvas")}
            </button>
            <button
              type="button"
              onClick={() => setReviewQueueOpen((v) => !v)}
              className={`px-2 py-1 rounded-lg border flex items-center gap-1 transition cursor-pointer ${
                reviewQueueOpen
                  ? "bg-cyan-500/20 border-cyan-400/50 text-cyan-200 font-bold"
                  : "bg-[#050B14]/80 hover:bg-[#102235] border-slate-700 text-slate-300"
              }`}
              title={reviewQueueOpen ? pickLang(language, "收起右侧审核队列", "Collapse Review Queue") : pickLang(language, "展开右侧审核队列", "Expand Review Queue")}
            >
              {reviewQueueOpen ? <PanelRightClose className="w-3.5 h-3.5" /> : <PanelRightOpen className="w-3.5 h-3.5" />}
              {pickLang(language, "审核队列", "Queue")} ({relations.length})
              {pendingReviewCount > 0 && (
                <span className="ml-0.5 px-1 rounded-full bg-amber-500/25 text-amber-300 text-[10px]">
                  {pendingReviewCount}
                </span>
              )}
            </button>
            <button
              onClick={() => setGraphMaximized((v) => !v)}
              className={`px-2 py-1 rounded-lg border flex items-center gap-1 transition cursor-pointer ${
                graphMaximized
                  ? "bg-[#FFB547]/20 border-[#FFB547]/50 text-[#FFB547]"
                  : "bg-[#050B14]/80 hover:bg-[#102235] border-[#00D9FF]/30 text-[#00D9FF]"
              }`}
              title={graphMaximized ? pickLang(language, "最小化恢复", "Minimize", "縮小", "最小化恢復") : pickLang(language, "最大化铺满工作区", "Maximize", "最大化", "最大化鋪滿工作區")}
            >
              {graphMaximized ? (
                <>
                  <Minimize2 className="w-3 h-3" /> {pickLang(language, "最小化", "Minimize", "縮小", "最小化")}
                </>
              ) : (
                <>
                  <Maximize2 className="w-3 h-3" /> {pickLang(language, "最大化", "Maximize", "最大化", "最大化")}
                </>
              )}
            </button>
          </div>
        </div>

        <ObsidianGraphView
          language={language}
          assets={visibleGraphAssets}
          relations={relations}
          tags={tags}
          tagMappings={tagMappings}
          isLight={isLight}
          isVisible={isVisible}
          onClickTicker={onClickTicker}
          onAddRelation={onAddRelation}
          onDeleteRelation={onDeleteRelation}
          onUpdateRelation={onUpdateRelation}
          onToast={onToast}
        />
      </div>

      {/* Right: Human-in-the-loop Relation Review Queue (Collapsible, default collapsed) */}
      {reviewQueueOpen && !graphMaximized && (
      <div className="col-span-4 hud-panel rounded-xl p-3 flex flex-col gap-2.5 overflow-y-auto">
        <div className="flex flex-wrap items-center justify-between gap-1.5 border-b border-cyan-500/15 pb-2">
          <span className="text-xs font-mono font-bold flex items-center gap-1.5">
            <ShieldCheck className="w-3.5 h-3.5" /> {pickLang(language, "审核队列", "Review Queue")} ({relations.length})
          </span>
          <div className="flex items-center gap-1">
            <button
              onClick={() => {
                setEditingRelId(null);
                setSrcTicker("");
                setDstTicker("");
                setRelType("产业链供应");
                setMechanism("");
                setShowAddModal(true);
              }}
              className="px-2 py-1 rounded border border-slate-700 text-[10px] font-mono flex items-center gap-0.5 cursor-pointer"
            >
              <Plus className="w-3 h-3" /> {pickLang(language, "新增", "Add", "追加", "新增")}
            </button>
            <button
              type="button"
              onClick={() => setReviewQueueOpen(false)}
              className="p-1 rounded border border-slate-700 text-slate-400 hover:text-slate-100 cursor-pointer"
              title={pickLang(language, "收起审核队列", "Collapse Queue")}
            >
              <PanelRightClose className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {/* Status Filter Pills (Pending Review Sorted First) */}
        <div className="flex items-center gap-1 flex-wrap text-[10px] font-mono shrink-0">
          {(
            [
              { id: "ALL", label: pickLang(language, "全部", "All"), cnt: relations.length },
              {
                id: "pending_review",
                label: pickLang(language, "待核准", "Pending"),
                cnt: pendingReviewCount,
              },
              {
                id: "active",
                label: pickLang(language, "已生效", "Active"),
                cnt: activeRelCount,
              },
              {
                id: "rejected",
                label: pickLang(language, "已驳回", "Rejected"),
                cnt: rejectedRelCount,
              },
            ] as const
          ).map((f) => (
            <button
              key={f.id}
              type="button"
              onClick={() => setRelStatusFilter(f.id)}
              className={`px-2 py-0.5 rounded border cursor-pointer transition ${
                relStatusFilter === f.id
                  ? "bg-cyan-500/20 border-cyan-400 text-cyan-200 font-bold"
                  : "border-slate-700 text-slate-400 hover:text-slate-200"
              }`}
            >
              {f.label} ({f.cnt})
            </button>
          ))}
        </div>

        {filteredQueueRelations.slice(0, queueVisibleLimit).map((rel) => (
          <div
            key={rel.id}
            onContextMenu={(e) => {
              e.preventDefault();
              onOpenContextMenu(e, buildRelMenu(rel));
            }}
            className="rounded-lg bg-slate-950/75 border border-slate-800 p-2.5 flex flex-col gap-1.5 transition"
          >
            <div className="flex items-center justify-between gap-1">
              <div className="font-mono text-xs font-bold">
                <button
                  onClick={() => onClickTicker(rel.source_ticker)}
                  className="hover:underline"
                >
                  {rel.source_ticker}
                </button>{" "}
                <span>→</span>{" "}
                <button
                  onClick={() => onClickTicker(rel.target_ticker)}
                  className="hover:underline"
                >
                  {rel.target_ticker}
                </button>
              </div>
              <div className="flex items-center gap-1">
                <span className="text-[10px] font-mono px-1.5 py-0.5 rounded border border-slate-700">
                  {pickLang(language, `${rel.evidence_tier}级`, `Tier ${rel.evidence_tier}`)}
                </span>
                <button
                  onClick={() => {
                    setEditingRelId(rel.id);
                    setSrcTicker(rel.source_ticker);
                    setDstTicker(rel.target_ticker);
                    setRelType(rel.relation_type);
                    setMechanism(rel.mechanism);
                    setShowAddModal(true);
                  }}
                  className="p-0.5 hover:opacity-75 cursor-pointer"
                  title={pickLang(language, "调整连接关系", "Edit relation")}
                >
                  <Edit3 className="w-3 h-3" />
                </button>
                <button
                  onClick={() => {
                    if (
                      window.confirm(
                        pickLang(
                          language,
                          `确认删除关系「${rel.source_ticker} → ${rel.target_ticker}」吗？`,
                          `Delete relation "${rel.source_ticker} → ${rel.target_ticker}"?`
                        )
                      )
                    ) {
                      onDeleteRelation?.(rel.id);
                    }
                  }}
                  className="p-0.5 hover:text-red-600 cursor-pointer"
                  title={pickLang(language, "删除该关系", "Delete relation")}
                >
                  <Trash2 className="w-3 h-3" />
                </button>
              </div>
            </div>

            <div className="text-xs text-cyan-300 font-medium">{rel.relation_type}</div>
            <p className="text-xs text-slate-400 leading-relaxed">{rel.mechanism}</p>

            {rel.status === "pending_review" && (
              <div className="flex items-center gap-2 pt-1">
                <button
                  onClick={() => onReviewRelation(rel.id, "active")}
                  className="flex-1 py-1.5 rounded bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/40 text-emerald-300 text-xs font-mono flex items-center justify-center gap-1 transition cursor-pointer"
                >
                  <Check className="w-3.5 h-3.5" /> {pickLang(language, "人工核准 (晋升 B)", "Approve (→ B)", "承認 (Bへ)", "人工核准 (晉升 B)")}
                </button>
                <button
                  onClick={() => onReviewRelation(rel.id, "rejected")}
                  className="flex-1 py-1.5 rounded bg-rose-500/20 hover:bg-rose-500/30 border border-rose-500/40 text-rose-300 text-xs font-mono flex items-center justify-center gap-1 transition cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" /> {pickLang(language, "证伪驳回 (标 X)", "Reject (→ X)", "却下 (X)", "證偽駁回 (標 X)")}
                </button>
              </div>
            )}
          </div>
        ))}
        {filteredQueueRelations.length > queueVisibleLimit && (
          <button
            type="button"
            onClick={() => setQueueVisibleLimit((n) => n + 50)}
            className="w-full py-1.5 rounded-lg border border-slate-700 bg-slate-900/60 hover:bg-slate-800/80 text-[11px] font-mono text-cyan-300 cursor-pointer shrink-0"
          >
            {pickLang(
              language,
              `加载更多（已显示 ${queueVisibleLimit} / ${filteredQueueRelations.length}）`,
              `Load more (${queueVisibleLimit} / ${filteredQueueRelations.length})`
            )}
          </button>
        )}
      </div>
      )}

      {/* Add Candidate Relation Modal */}
      {showAddModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm">
          <form
            onSubmit={handleCreate}
            className="w-[420px] hud-panel hud-panel-glow rounded-2xl p-5 space-y-4"
          >
            <div className="flex items-center justify-between border-b border-cyan-500/20 pb-3">
              <span className="text-sm font-bold text-cyan-200">
                {editingRelId !== null
                  ? pickLang(language, "编辑供应链关系", "Edit Supply-Chain Relation")
                  : pickLang(language, "录入候选供应链关系 (C 级)", "Add Candidate Supply-Chain Link (Tier C)")}
              </span>
              <button
                type="button"
                onClick={() => setShowAddModal(false)}
                className="text-slate-400 hover:text-slate-100 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="space-y-3 text-xs">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-slate-400 mb-1">
                    {pickLang(language, "上游/供应方代码", "Upstream / Supplier Ticker")}
                  </label>
                  <input
                    required
                    value={srcTicker}
                    onChange={(e) => setSrcTicker(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-slate-100 font-mono"
                  />
                </div>
                <div>
                  <label className="block text-slate-400 mb-1">
                    {pickLang(language, "下游/客户方代码", "Downstream / Customer Ticker")}
                  </label>
                  <input
                    required
                    value={dstTicker}
                    onChange={(e) => setDstTicker(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-slate-100 font-mono"
                  />
                </div>
              </div>
              <div>
                <label className="block text-slate-400 mb-1">
                  {pickLang(language, "关系类型", "Relation Type")}
                </label>
                <input
                  required
                  value={relType}
                  onChange={(e) => setRelType(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-slate-100"
                />
              </div>
              <div>
                <label className="block text-slate-400 mb-1">
                  {pickLang(language, "传导机制说明", "Transmission Mechanism")}
                </label>
                <textarea
                  rows={3}
                  value={mechanism}
                  onChange={(e) => setMechanism(e.target.value)}
                  placeholder={pickLang(language, "说明供需/产能/价格传导路径...", "Describe supply/capacity/price transmission path...")}
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-slate-100"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowAddModal(false)}
                className="px-4 py-1.5 rounded-lg border border-slate-700 text-slate-300 text-xs cursor-pointer"
              >
                {pickLang(language, "取消", "Cancel", "キャンセル", "取消")}
              </button>
              <button
                type="submit"
                className="px-4 py-1.5 rounded-lg bg-cyan-500/25 border border-cyan-400 text-cyan-200 text-xs font-semibold cursor-pointer"
              >
                {editingRelId !== null
                  ? pickLang(language, "保存修改", "Save Changes")
                  : pickLang(language, "提交至审核队列", "Submit to Review Queue")}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
});
