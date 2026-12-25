import { useEffect, useRef, useState } from "react";
import {
  Search,
  Plus,
  Database,
  MoreHorizontal,
  X,
  Trash2,
  Loader2,
  AlertTriangle,
  CheckCircle2,
  GripVertical,
  Layers,
} from "lucide-react";
import { INITIAL_UNIVERSE, UniverseAsset } from "../data/fcosData";
import { ContextMenuItem } from "../components/ContextMenu";
import { recordEditLog } from "../utils/editHistory";
import { AppLanguage, pickLang } from "../i18n/translations";
import { lookupTickerProfile, TickerProfileLookupResult } from "../utils/qtsBridge";

interface UniverseManagerViewProps {
  language?: AppLanguage;
  assets: UniverseAsset[];
  onSelectAsset: (asset: UniverseAsset) => void;
  onAddAsset: (asset: UniverseAsset) => void;
  onAddAssetsBatch?: (assets: UniverseAsset[]) => void;
  onDeleteAsset?: (ticker: string) => void;
  onReorderAssets?: (nextAssets: UniverseAsset[]) => void;
  onOpenContextMenu: (e: React.MouseEvent, items: ContextMenuItem[]) => void;
  onChangeTier: (ticker: string, tier: UniverseAsset["tier"]) => void;
  onChangeStatus: (ticker: string, status: UniverseAsset["status"]) => void;
  onOpenAddTagModal: (ticker: string) => void;
  onToast: (msg: string) => void;
}

export function UniverseManagerView({
  language = "zh-CN",
  assets,
  onSelectAsset,
  onAddAsset,
  onAddAssetsBatch,
  onDeleteAsset,
  onReorderAssets,
  onOpenContextMenu,
  onChangeTier,
  onChangeStatus,
  onOpenAddTagModal,
  onToast,
}: UniverseManagerViewProps) {
  const [search, setSearch] = useState("");
  const [tierFilter, setTierFilter] = useState<"ALL" | "T1" | "T2" | "T3">("ALL");
  const [groupFilter, setGroupFilter] = useState<string>("ALL");
  const [showAddModal, setShowAddModal] = useState(false);
  const [addMode, setAddMode] = useState<"single" | "batch">("single");
  const [batchInput, setBatchInput] = useState("");
  const [batchTier, setBatchTier] = useState<"T1" | "T2" | "T3">("T2");
  const [batchBusy, setBatchBusy] = useState(false);
  const [dragTicker, setDragTicker] = useState<string | null>(null);
  const [dragOverTicker, setDragOverTicker] = useState<string | null>(null);
  const dragTickerRef = useRef<string | null>(null);
  const dragOverRef = useRef<string | null>(null);
  const tableScrollRef = useRef<HTMLDivElement | null>(null);
  const assetsRef = useRef(assets);
  assetsRef.current = assets;
  const onReorderRef = useRef(onReorderAssets);
  onReorderRef.current = onReorderAssets;

  const moveAssetByTicker = (ticker: string, delta: -1 | 1 | "top") => {
    if (!onReorderAssets) return;
    const idx = assets.findIndex((a) => a.ticker === ticker);
    if (idx < 0) return;
    const next = [...assets];
    if (delta === "top") {
      if (idx === 0) return;
      const [item] = next.splice(idx, 1);
      next.unshift(item);
      onReorderAssets(next);
      return;
    }
    // 按当前可见列表寻找相邻项交换位置，避免筛选状态下与隐藏行互换导致界面无变化
    const visIdx = filtered.findIndex((a) => a.ticker === ticker);
    const neighborVis = visIdx >= 0 ? filtered[visIdx + delta] : undefined;
    if (!neighborVis) return;
    const neighborIdx = assets.findIndex((a) => a.ticker === neighborVis.ticker);
    if (neighborIdx < 0) return;
    const [item] = next.splice(idx, 1);
    next.splice(neighborIdx, 0, item);
    onReorderAssets(next);
  };

  const dropAssetOnTarget = (fromTicker: string, toTicker: string) => {
    const reorder = onReorderRef.current;
    const cur = assetsRef.current;
    if (!reorder || !fromTicker || !toTicker || fromTicker === toTicker) return;
    const fromIdx = cur.findIndex((a) => a.ticker === fromTicker);
    const toIdx = cur.findIndex((a) => a.ticker === toTicker);
    if (fromIdx < 0 || toIdx < 0) return;
    const next = [...cur];
    const [moved] = next.splice(fromIdx, 1);
    next.splice(toIdx, 0, moved);
    reorder(next);
    recordEditLog("资产宇宙", `手动调整 $${fromTicker} 排序位置`);
  };

  // 原生 Pointer 事件拖拽排序 + 边缘自动平滑滚动（绕过 Windows WebView2 dragDropEnabled 拦截，支持超屏长列表）
  useEffect(() => {
    if (!dragTicker) return;
    const prevUserSelect = document.body.style.userSelect;
    document.body.style.userSelect = "none";
    let lastClientX = 0;
    let lastClientY = 0;
    let hasPointer = false;
    let rafId = 0;

    const updateTargetFromPoint = (cx: number, cy: number) => {
      const el = document.elementFromPoint(cx, cy);
      const row = el?.closest("tr[data-ticker]") as HTMLElement | null;
      const target = row?.dataset.ticker || null;
      if (target && target !== dragOverRef.current) {
        dragOverRef.current = target;
        setDragOverTicker(target);
      }
    };

    const tickAutoScroll = () => {
      if (hasPointer && tableScrollRef.current) {
        const container = tableScrollRef.current;
        const rect = container.getBoundingClientRect();
        const edge = 56;
        let delta = 0;
        if (lastClientY < rect.top + edge) {
          const ratio = Math.min(1, Math.max(0.15, (rect.top + edge - lastClientY) / edge));
          delta = -Math.round(4 + ratio * 12);
        } else if (lastClientY > rect.bottom - edge) {
          const ratio = Math.min(1, Math.max(0.15, (lastClientY - (rect.bottom - edge)) / edge));
          delta = Math.round(4 + ratio * 12);
        }
        if (delta !== 0) {
          const before = container.scrollTop;
          container.scrollTop += delta;
          if (container.scrollTop !== before) {
            const clampedY = Math.max(rect.top + 8, Math.min(rect.bottom - 8, lastClientY));
            updateTargetFromPoint(lastClientX, clampedY);
          }
        }
      }
      rafId = window.requestAnimationFrame(tickAutoScroll);
    };

    const handleMove = (e: PointerEvent) => {
      lastClientX = e.clientX;
      lastClientY = e.clientY;
      hasPointer = true;
      updateTargetFromPoint(e.clientX, e.clientY);
    };
    const handleUp = () => {
      const from = dragTickerRef.current;
      const to = dragOverRef.current;
      if (from && to && from !== to) {
        dropAssetOnTarget(from, to);
      }
      dragTickerRef.current = null;
      dragOverRef.current = null;
      setDragTicker(null);
      setDragOverTicker(null);
    };
    rafId = window.requestAnimationFrame(tickAutoScroll);
    window.addEventListener("pointermove", handleMove);
    window.addEventListener("pointerup", handleUp);
    window.addEventListener("pointercancel", handleUp);
    return () => {
      window.cancelAnimationFrame(rafId);
      document.body.style.userSelect = prevUserSelect;
      window.removeEventListener("pointermove", handleMove);
      window.removeEventListener("pointerup", handleUp);
      window.removeEventListener("pointercancel", handleUp);
    };
  }, [dragTicker]);

  const handleBatchImport = async (e: React.FormEvent) => {
    e.preventDefault();
    if (batchBusy) return;
    const existingSet = new Set(assets.map((a) => a.ticker.trim().toUpperCase()));
    const rawTokens = Array.from(
      new Set(
        (batchInput.toUpperCase().match(/\b[A-Z]{1,5}(?:[.-][A-Z])?\b/g) ?? []).map((t) => t.trim())
      )
    );
    const toAdd = rawTokens.filter((tk) => !existingSet.has(tk));
    if (toAdd.length === 0) {
      onToast(
        rawTokens.length > 0
          ? pickLang(language, "输入的代码均已在资产宇宙中", "All entered tickers are already in Universe")
          : pickLang(language, "请输入至少 1 个美股代码，例如：NVDA, TSM, AAPL", "Enter at least one ticker, e.g. NVDA, TSM, AAPL")
      );
      return;
    }
    setBatchBusy(true);
    try {
      const resolved = await Promise.all(
        toAdd.map(async (tk) => {
          const ref = INITIAL_UNIVERSE.find((u) => u.ticker === tk);
          if (ref) return { ...ref, tier: batchTier };
          const prof = await lookupTickerProfile(tk).catch(() => null);
          return {
            ticker: tk,
            issuer: prof?.found && prof.issuer ? prof.issuer : `${tk} Corp.`,
            group: prof?.found && prof.group ? prof.group : "美股核心研究标的",
            tier: batchTier,
            status: "active" as const,
            exchange: prof?.found && prof.exchange ? prof.exchange : "NASDAQ",
            asset_type: prof?.found ? prof.asset_type : "EQUITY",
            currency: "USD",
            filing_regime: prof?.asset_type === "ETF" ? "ETF" : "10-K/8-K",
          };
        })
      );
      if (onAddAssetsBatch) {
        onAddAssetsBatch(resolved);
      } else {
        resolved.forEach((item) => onAddAsset(item));
      }
      recordEditLog("资产宇宙", `批量查档并入库 ${resolved.length} 只标的：${resolved.map((r) => r.ticker).join(", ")}`);
      onToast(
        pickLang(
          language,
          `已批量查档并入库 ${resolved.length} 只标的：${resolved.map((r) => `$${r.ticker}`).join("、")}`,
          `Batch imported ${resolved.length} tickers: ${resolved.map((r) => r.ticker).join(", ")}`
        )
      );
      setBatchInput("");
      setShowAddModal(false);
    } catch (err) {
      onToast(
        pickLang(
          language,
          `批量导入出现异常：${err instanceof Error ? err.message : "请稍后重试"}`,
          `Batch import error: ${err instanceof Error ? err.message : "try again"}`
        )
      );
    } finally {
      setBatchBusy(false);
    }
  };

  const [newTicker, setNewTicker] = useState("");
  const [newIssuer, setNewIssuer] = useState("");
  const [newGroup, setNewGroup] = useState("");
  const [newTier, setNewTier] = useState<"T1" | "T2" | "T3">("T2");
  const [newExchange, setNewExchange] = useState("NASDAQ");
  const [newAssetType, setNewAssetType] = useState<"EQUITY" | "ETF">("EQUITY");
  const [lookupBusy, setLookupBusy] = useState(false);
  const [lookupResult, setLookupResult] = useState<TickerProfileLookupResult | null>(null);
  const groupTouchedRef = useRef(false);
  const lookupSeqRef = useRef(0);

  const runTickerLookup = async (rawTicker: string) => {
    const tk = rawTicker.trim().toUpperCase();
    if (!tk || tk.length < 1) {
      setLookupResult(null);
      return;
    }
    const seq = ++lookupSeqRef.current;
    // 优先命中本地预设表
    const localRef = INITIAL_UNIVERSE.find((u) => u.ticker === tk);
    if (localRef) {
      setNewIssuer(localRef.issuer);
      setNewExchange(localRef.exchange);
      if (!groupTouchedRef.current) setNewGroup(localRef.group);
      setNewAssetType(localRef.asset_type.toUpperCase() === "ETF" ? "ETF" : "EQUITY");
      setLookupResult({
        found: true,
        ticker: tk,
        issuer: localRef.issuer,
        exchange: localRef.exchange,
        group: localRef.group,
        asset_type: localRef.asset_type.toUpperCase() === "ETF" ? "ETF" : "EQUITY",
        source: "local",
        suggestion_ticker: "",
        suggestion_issuer: "",
      });
      return;
    }
    setLookupBusy(true);
    try {
      const res = await lookupTickerProfile(tk);
      if (seq !== lookupSeqRef.current) return;
      setLookupResult(res);
      if (res?.found) {
        if (res.issuer) setNewIssuer(res.issuer);
        if (res.exchange) setNewExchange(res.exchange);
        if (res.group && !groupTouchedRef.current) setNewGroup(res.group);
        setNewAssetType(res.asset_type === "ETF" ? "ETF" : "EQUITY");
      } else {
        // 查无此股时清空上一个标的自动填入的残留资料，防止误绑公司名与分组
        setNewIssuer("");
        setNewExchange("NASDAQ");
        if (!groupTouchedRef.current) setNewGroup("");
        setNewAssetType("EQUITY");
      }
    } finally {
      if (seq === lookupSeqRef.current) setLookupBusy(false);
    }
  };

  useEffect(() => {
    if (!showAddModal) return;
    const tk = newTicker.trim().toUpperCase();
    if (!tk) {
      setLookupResult(null);
      return;
    }
    const timer = window.setTimeout(() => {
      void runTickerLookup(tk);
    }, 380);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [newTicker, showAddModal]);

  const groups = ["ALL", ...Array.from(new Set(assets.map((a) => a.group)))];

  useEffect(() => {
    if (groupFilter !== "ALL" && !groups.includes(groupFilter)) {
      setGroupFilter("ALL");
    }
  }, [groupFilter, groups]);

  const filtered = assets.filter((a) => {
    if (tierFilter !== "ALL" && a.tier !== tierFilter) return false;
    if (groupFilter !== "ALL" && a.group !== groupFilter) return false;
    if (search.trim()) {
      const q = search.trim().toLowerCase();
      return (
        a.ticker.toLowerCase().includes(q) ||
        a.issuer.toLowerCase().includes(q) ||
        a.group.toLowerCase().includes(q)
      );
    }
    return true;
  });

  const buildRowMenu = (asset: UniverseAsset): ContextMenuItem[] => [
    {
      id: "view",
      label: `查看 ${asset.ticker} 全景详情`,
      shortcut: "Click",
      tone: "accent",
      onClick: () => onSelectAsset(asset),
    },
    {
      id: "tag",
      label: "添加 / 关联行业标签",
      onClick: () => onOpenAddTagModal(asset.ticker),
    },
    ...(onReorderAssets
      ? [
          {
            id: "pin-top",
            label: "置顶排序",
            dividerBefore: true,
            onClick: () => moveAssetByTicker(asset.ticker, "top"),
          },
          {
            id: "move-up",
            label: "上移一位",
            onClick: () => moveAssetByTicker(asset.ticker, -1),
          },
          {
            id: "move-down",
            label: "下移一位",
            onClick: () => moveAssetByTicker(asset.ticker, 1),
          },
        ]
      : []),
    {
      id: "t1",
      label: "设为 T1 深度研究",
      dividerBefore: true,
      tone: "success",
      onClick: () => onChangeTier(asset.ticker, "T1"),
    },
    {
      id: "t2",
      label: "设为 T2 常规跟踪",
      onClick: () => onChangeTier(asset.ticker, "T2"),
    },
    {
      id: "t3",
      label: "设为 T3 市场基准",
      onClick: () => onChangeTier(asset.ticker, "T3"),
    },
    {
      id: "watch",
      label: asset.status === "watch" ? "恢复为活跃状态" : "移入观察列表",
      dividerBefore: true,
      tone: "warning",
      onClick: () =>
        onChangeStatus(asset.ticker, asset.status === "watch" ? "active" : "watch"),
    },
    {
      id: "archive",
      label: asset.status === "archived" ? "恢复启用" : "停用 / 归档",
      tone: "danger",
      onClick: () =>
        onChangeStatus(asset.ticker, asset.status === "archived" ? "active" : "archived"),
    },
    {
      id: "copy",
      label: "复制股票代码",
      dividerBefore: true,
      onClick: () => {
        void navigator.clipboard
          ?.writeText(asset.ticker)
          .then(() => onToast(`已复制代码 ${asset.ticker}`))
          .catch(() => onToast(`复制失败，请手动复制 ${asset.ticker}`));
      },
    },
  ];

  const handleCreate = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTicker.trim() || !newIssuer.trim()) return;
    onAddAsset({
      ticker: newTicker.trim().toUpperCase(),
      issuer: newIssuer.trim(),
      group: newGroup.trim() || "美股核心研究标的",
      tier: newTier,
      status: "active",
      exchange: newExchange.trim() || "NASDAQ",
      asset_type: newAssetType,
      currency: "USD",
      filing_regime: newAssetType === "ETF" ? "ETF" : "10-K/8-K",
    });
    setShowAddModal(false);
    setNewTicker("");
    setNewIssuer("");
    setNewGroup("");
    setNewAssetType("EQUITY");
    setLookupResult(null);
    groupTouchedRef.current = false;
  };

  return (
    <div className="flex flex-col gap-4 h-full">
      {/* Toolbar */}
      <div className="hud-panel rounded-xl p-3.5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2 text-cyan-300">
            <Database className="w-4 h-4" />
            <span className="text-xs font-mono font-bold uppercase tracking-wider">
              {pickLang(language, "资产宇宙", "Asset Universe", "資産ユニバース", "資產宇宙")} ({assets.length})
            </span>
          </div>

          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={pickLang(language, "搜索代码 / 公司 / 分组...", "Search ticker / issuer / group...", "銘柄 / 企業名 / グループ検索...", "搜尋代碼 / 公司 / 分組...")}
              className="pl-8 pr-3 py-1.5 w-64 rounded-lg bg-slate-950/80 border border-slate-700/80 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-cyan-400"
            />
          </div>

          <div className="flex items-center gap-1 bg-slate-950/70 p-1 rounded-lg border border-slate-800">
            {(["ALL", "T1", "T2", "T3"] as const).map((t) => (
              <button
                key={t}
                onClick={() => setTierFilter(t)}
                className={`px-2.5 py-1 rounded text-xs font-mono transition ${
                  tierFilter === t
                    ? "bg-cyan-500/25 text-cyan-200 font-bold"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                {t === "ALL" ? pickLang(language, "全部", "ALL", "すべて", "全部") : t}
              </button>
            ))}
          </div>

          <select
            value={groupFilter}
            onChange={(e) => setGroupFilter(e.target.value)}
            className="px-2.5 py-1.5 rounded-lg bg-slate-950/80 border border-slate-700/80 text-xs text-slate-200 focus:outline-none focus:border-cyan-400"
          >
            {groups.map((g) => (
              <option key={g} value={g}>
                {g === "ALL" ? pickLang(language, "全部分组", "All Groups", "全グループ", "全部分組") : g}
              </option>
            ))}
          </select>
        </div>

        <div className="flex items-center gap-2">
          <span className="text-[11px] font-mono text-slate-400 hidden xl:inline">
            {pickLang(language, "拖拽左侧手柄排序", "Drag handle to reorder")}
          </span>
          <button
            type="button"
            onClick={() => {
              setAddMode("single");
              setShowAddModal(true);
            }}
            className="px-3 py-1.5 rounded-lg bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-400/50 text-cyan-200 text-xs font-mono flex items-center gap-1.5 transition cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" /> {pickLang(language, "新增资产", "Add Asset", "資産を追加", "新增資產")}
          </button>
        </div>
      </div>

      {/* Table */}
      <div ref={tableScrollRef} className="hud-panel hud-panel-glow rounded-xl flex-1 overflow-y-auto">
        {assets.length === 0 ? (
          <div className="h-full flex flex-col items-center justify-center gap-2 text-xs font-mono text-slate-400 p-8">
            <Database className="w-8 h-8 text-cyan-400/50" />
            <div>{pickLang(language, "当前资产宇宙为空（0 条记录）", "Asset Universe is empty (0 records)", "資産ユニバースは空です（0 件）", "當前資產宇宙為空（0 條記錄）")}</div>
            <div className="text-[11px] opacity-80">
              {pickLang(
                language,
                "点击右上角「+ 新增资产」，支持单个自动查档或批量粘贴多只代码入库",
                "Click '+ Add Asset' above for single auto-lookup or batch multi-ticker import"
              )}
            </div>
          </div>
        ) : (
        <table className="w-full text-left border-collapse">
          <thead className="sticky top-0 bg-[#080e1d] z-10 border-b border-cyan-500/20">
            <tr className="text-[11px] font-mono text-slate-400 uppercase">
              <th className="py-3 pl-3 pr-1 w-10 text-center" title={pickLang(language, "拖拽排序", "Drag to reorder")}>#</th>
              <th className="py-3 px-4">{pickLang(language, "代码", "Ticker", "銘柄", "代碼")}</th>
              <th className="py-3 px-4">{pickLang(language, "发行人名称", "Issuer", "企業名", "發行人名稱")}</th>
              <th className="py-3 px-4">{pickLang(language, "基础分组", "Group", "グループ", "基礎分組")}</th>
              <th className="py-3 px-4">{pickLang(language, "层级", "Tier", "ティア", "層級")}</th>
              <th className="py-3 px-4">{pickLang(language, "交易所 / 申报", "Exchange / Filing", "取引所 / 申告", "交易所 / 申報")}</th>
              <th className="py-3 px-4">{pickLang(language, "状态", "Status", "状態", "狀態")}</th>
              <th className="py-3 px-4 text-right">{pickLang(language, "操作", "Actions", "操作", "操作")}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-800/60 text-xs">
            {filtered.length === 0 && (
              <tr>
                <td colSpan={8} className="py-10 text-center text-xs font-mono text-slate-400">
                  {pickLang(
                    language,
                    "当前筛选条件下无匹配资产（可清空搜索词或重置层级/分组筛选）",
                    "No assets match the current filter"
                  )}
                </td>
              </tr>
            )}
            {filtered.map((a) => {
              const isDropTarget = dragOverTicker === a.ticker && dragTicker !== a.ticker;
              return (
              <tr
                key={a.ticker}
                data-ticker={a.ticker}
                onClick={() => {
                  if (dragTickerRef.current) return;
                  onSelectAsset(a);
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  onOpenContextMenu(e, buildRowMenu(a));
                }}
                className={`hover:bg-cyan-500/10 cursor-pointer transition-colors group ${
                  dragTicker === a.ticker ? "opacity-45 bg-cyan-500/10" : ""
                } ${isDropTarget ? "border-t-2 border-t-cyan-400 bg-cyan-500/15" : ""}`}
              >
                <td
                  className="py-2.5 pl-3 pr-1 text-center text-slate-500 cursor-grab active:cursor-grabbing select-none touch-none"
                  onClick={(e) => e.stopPropagation()}
                  onPointerDown={(e) => {
                    if (!onReorderAssets || e.button !== 0) return;
                    e.preventDefault();
                    e.stopPropagation();
                    dragTickerRef.current = a.ticker;
                    dragOverRef.current = a.ticker;
                    setDragTicker(a.ticker);
                    setDragOverTicker(a.ticker);
                  }}
                  title={pickLang(language, "按住拖拽排序", "Hold & drag to reorder")}
                >
                  <GripVertical className="w-3.5 h-3.5 mx-auto opacity-60 group-hover:opacity-100" />
                </td>
                <td className="py-2.5 px-4 font-mono font-bold text-cyan-300">
                  ${a.ticker}
                </td>
                <td className="py-2.5 px-4 text-slate-200">
                  {a.issuer}
                  {a.note && (
                    <span className="ml-2 text-[10px] font-mono text-slate-500">
                      ({a.note})
                    </span>
                  )}
                </td>
                <td className="py-2.5 px-4 text-slate-400">{a.group}</td>
                <td className="py-2.5 px-4 font-mono">
                  <span
                    className={`px-2 py-0.5 rounded text-[11px] border ${
                      a.tier === "T1"
                        ? "bg-cyan-500/20 text-cyan-200 border-cyan-400/50"
                        : a.tier === "T2"
                        ? "bg-slate-800 text-slate-300 border-slate-700"
                        : "bg-amber-500/15 text-amber-300 border-amber-500/40"
                    }`}
                  >
                    {a.tier}
                  </span>
                </td>
                <td className="py-2.5 px-4 font-mono text-slate-400">
                  {a.exchange} · {a.filing_regime}
                </td>
                <td className="py-2.5 px-4 font-mono">
                  <span
                    className={`text-[11px] ${
                      a.status === "active"
                        ? "text-emerald-400"
                        : a.status === "watch"
                        ? "text-amber-300"
                        : "text-rose-400"
                    }`}
                  >
                    ● {a.status.toUpperCase()}
                  </span>
                </td>
                <td className="py-2.5 px-4 text-right">
                  <div className="inline-flex items-center gap-0.5">
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        if (
                          window.confirm(
                            pickLang(
                              language,
                              `确认从资产宇宙中删除 $${a.ticker}（${a.issuer}）吗？`,
                              `Delete $${a.ticker} (${a.issuer}) from Universe?`
                            )
                          )
                        ) {
                          onDeleteAsset?.(a.ticker);
                        }
                      }}
                      className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-rose-400 cursor-pointer"
                      title={pickLang(language, "删除该资产", "Delete Asset")}
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenContextMenu(e, buildRowMenu(a));
                      }}
                      className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-cyan-300 cursor-pointer"
                    >
                      <MoreHorizontal className="w-4 h-4" />
                    </button>
                  </div>
                </td>
              </tr>
              );
            })}
          </tbody>
        </table>
        )}
      </div>

      {/* Add Asset Modal (Single Auto-Lookup + Batch Multi-Ticker Import) */}
      {showAddModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm">
          <div className="w-[460px] max-w-[94vw] hud-panel hud-panel-glow rounded-2xl p-5 space-y-4">
            <div className="flex items-center justify-between border-b border-cyan-500/20 pb-3">
              <div className="flex items-center gap-2">
                <span className="text-sm font-bold text-cyan-200">
                  {pickLang(language, "新增研究资产", "Add Universe Asset", "新規資産を追加", "新增研究資產")}
                </span>
                <div className="flex items-center gap-1 bg-slate-950/80 p-0.5 rounded-lg border border-slate-800 text-[11px] font-mono">
                  <button
                    type="button"
                    onClick={() => setAddMode("single")}
                    className={`px-2 py-0.5 rounded cursor-pointer transition ${
                      addMode === "single"
                        ? "bg-cyan-500/25 text-cyan-200 font-bold"
                        : "text-slate-400 hover:text-slate-200"
                    }`}
                  >
                    {pickLang(language, "单个新增", "Single")}
                  </button>
                  <button
                    type="button"
                    onClick={() => setAddMode("batch")}
                    className={`px-2 py-0.5 rounded cursor-pointer transition inline-flex items-center gap-1 ${
                      addMode === "batch"
                        ? "bg-cyan-500/25 text-cyan-200 font-bold"
                        : "text-slate-400 hover:text-slate-200"
                    }`}
                  >
                    <Layers className="w-3 h-3" />
                    {pickLang(language, "批量导入", "Batch")}
                  </button>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowAddModal(false)}
                className="text-slate-400 hover:text-slate-100 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {addMode === "batch" ? (
              <form onSubmit={(e) => void handleBatchImport(e)} className="space-y-3 text-xs">
                <div>
                  <label className="block text-slate-400 mb-1">
                    {pickLang(
                      language,
                      "批量粘贴股票/ETF 代码（逗号、空格或换行分隔，自动查档去重）",
                      "Paste tickers separated by commas, spaces, or newlines (auto-lookup & dedup)"
                    )}
                  </label>
                  <textarea
                    rows={4}
                    required
                    value={batchInput}
                    onChange={(e) => setBatchInput(e.target.value.toUpperCase())}
                    placeholder={pickLang(language, "例如：\nNVDA, TSM, AAPL, MSFT\nQQQ SPY", "e.g. NVDA, TSM, AAPL, MSFT")}
                    className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-slate-100 font-mono uppercase focus:outline-none focus:border-cyan-400"
                  />
                </div>
                <div>
                  <label className="block text-slate-400 mb-1">
                    {pickLang(language, "默认研究层级", "Default Research Tier")}
                  </label>
                  <select
                    value={batchTier}
                    onChange={(e) => setBatchTier(e.target.value as "T1" | "T2" | "T3")}
                    className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-slate-100"
                  >
                    <option value="T1">{pickLang(language, "T1 深度研究（最高优先级）", "T1 Deep Research")}</option>
                    <option value="T2">{pickLang(language, "T2 常规跟踪（实质事件）", "T2 Regular Track")}</option>
                    <option value="T3">{pickLang(language, "T3 观察池（仅重大催化）", "T3 Watchlist")}</option>
                  </select>
                </div>
                <div className="flex justify-end gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => setShowAddModal(false)}
                    className="px-4 py-1.5 rounded-lg border border-slate-700 text-slate-300 text-xs cursor-pointer"
                  >
                    {pickLang(language, "取消", "Cancel")}
                  </button>
                  <button
                    type="submit"
                    disabled={batchBusy}
                    className="px-4 py-1.5 rounded-lg bg-cyan-500/25 border border-cyan-400 text-cyan-200 text-xs font-semibold cursor-pointer inline-flex items-center gap-1.5 disabled:opacity-50"
                  >
                    {batchBusy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                    {batchBusy
                      ? pickLang(language, "批量查档中...", "Looking up...")
                      : pickLang(language, "批量查档并入库", "Batch Lookup & Import")}
                  </button>
                </div>
              </form>
            ) : (
            <form onSubmit={handleCreate} className="space-y-4">
            <div className="space-y-3 text-xs">
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-slate-400">
                    {pickLang(language, "股票代码 (Ticker · 输入后自动查档补全)", "Ticker Symbol (Auto-Lookup)")}
                  </label>
                  {lookupBusy ? (
                    <span className="inline-flex items-center gap-1 text-[10px] text-cyan-300 font-mono">
                      <Loader2 className="w-3 h-3 animate-spin" />
                      {pickLang(language, "自动查档中...", "Looking up...")}
                    </span>
                  ) : lookupResult?.found ? (
                    <span className="inline-flex items-center gap-1 text-[10px] text-emerald-400 font-mono">
                      <CheckCircle2 className="w-3 h-3" />
                      {pickLang(language, "已自动补全", "Auto-filled")} ({lookupResult.source})
                    </span>
                  ) : null}
                </div>
                <input
                  required
                  value={newTicker}
                  onChange={(e) => {
                    groupTouchedRef.current = false;
                    setNewTicker(e.target.value.toUpperCase());
                    setNewIssuer("");
                    setNewGroup("");
                    setNewExchange("NASDAQ");
                    setNewAssetType("EQUITY");
                    setLookupResult(null);
                  }}
                  onBlur={() => {
                    if (newTicker.trim() && !lookupResult?.found) {
                      void runTickerLookup(newTicker);
                    }
                  }}
                  placeholder={pickLang(language, "例如: AAPL / NVDA / SPY（输入即自动补全）", "e.g. AAPL / NVDA / SPY")}
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-slate-100 font-mono uppercase"
                />
                {lookupResult && !lookupResult.found && newTicker.trim().length >= 2 && !lookupBusy && (
                  <div className="mt-1.5 px-2.5 py-1.5 rounded-lg bg-amber-500/15 border border-amber-400/40 text-amber-200 text-[11px] flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1">
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                      {lookupResult.suggestion_ticker
                        ? pickLang(
                            language,
                            `未查到 ${lookupResult.ticker}，是否想输入 ${lookupResult.suggestion_ticker} (${lookupResult.suggestion_issuer})？`,
                            `Not found: ${lookupResult.ticker}. Did you mean ${lookupResult.suggestion_ticker}?`
                          )
                        : pickLang(
                            language,
                            `未在美股交易所查到 ${lookupResult.ticker}，请核对拼写或手动填写`,
                            `${lookupResult.ticker} not found on US exchanges`
                          )}
                    </span>
                    {lookupResult.suggestion_ticker && (
                      <button
                        type="button"
                        onClick={() => {
                          groupTouchedRef.current = false;
                          setNewTicker(lookupResult.suggestion_ticker);
                        }}
                        className="px-2 py-0.5 rounded bg-amber-400/25 hover:bg-amber-400/35 text-amber-100 font-bold shrink-0 cursor-pointer"
                      >
                        {pickLang(language, `改用 ${lookupResult.suggestion_ticker}`, `Use ${lookupResult.suggestion_ticker}`)}
                      </button>
                    )}
                  </div>
                )}
              </div>
              <div>
                <label className="block text-slate-400 mb-1">
                  {pickLang(language, "发行人名称（自动补全，可修改）", "Issuer Name (Auto-filled)")}
                </label>
                <input
                  required
                  value={newIssuer}
                  onChange={(e) => setNewIssuer(e.target.value)}
                  placeholder={pickLang(language, "输入股票代码后自动填写，例如: Apple Inc.", "Auto-filled from ticker, e.g. Apple Inc.")}
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-slate-100"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-slate-400 mb-1">
                    {pickLang(language, "研究层级（手动调整）", "Research Tier (Manual)")}
                  </label>
                  <select
                    value={newTier}
                    onChange={(e) => setNewTier(e.target.value as "T1" | "T2" | "T3")}
                    className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-slate-100"
                  >
                    <option value="T1">{pickLang(language, "T1 深度研究（最高优先级）", "T1 Deep Research")}</option>
                    <option value="T2">{pickLang(language, "T2 常规跟踪（实质事件）", "T2 Regular Track")}</option>
                    <option value="T3">{pickLang(language, "T3 观察池（仅重大催化）", "T3 Watchlist")}</option>
                  </select>
                </div>
                <div>
                  <label className="block text-slate-400 mb-1">
                    {pickLang(language, "交易所（自动补全）", "Exchange (Auto-filled)")}
                  </label>
                  <input
                    value={newExchange}
                    onChange={(e) => setNewExchange(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-slate-100"
                  />
                </div>
              </div>
              <div>
                <label className="block text-slate-400 mb-1">
                  {pickLang(language, "基础行业分组与相关性（自动补全，支持手动修改）", "Base Sector & Correlation Group (Editable)")}
                </label>
                <input
                  value={newGroup}
                  onChange={(e) => {
                    groupTouchedRef.current = true;
                    setNewGroup(e.target.value);
                  }}
                  placeholder={pickLang(language, "例如: 科技、硬件、端侧AI（可自由增改关联词）", "e.g. Tech, Hardware, Edge AI")}
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-slate-100"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-2">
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
                {pickLang(language, "确认入库", "Save Asset", "登録する", "確認入庫")}
              </button>
            </div>
            </form>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
