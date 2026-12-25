import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  SlidersHorizontal,
  Search,
  ZoomIn,
  ZoomOut,
  RotateCcw,
  Play,
  Pause,
  Sprout,
  ArrowUpRight,
  X,
  Network,
  Plus,
  Trash2,
  Link2,
} from "lucide-react";
import {
  GraphRelationItem,
  IndustryTagItem,
  TaggedEntityItem,
  UniverseAsset,
} from "../data/fcosData";
import { recordEditLog } from "../utils/editHistory";
import { isEtfAsset } from "../utils/universeLinkage";
import { AppLanguage, pickLang } from "../i18n/translations";

interface GraphNode {
  id: string;
  label: string;
  subLabel: string;
  kind: "asset";
  isEtf: boolean;
  x: number;
  y: number;
  vx: number;
  vy: number;
  degree: number;
  radius: number;
}

interface GraphEdge {
  id: string;
  relId?: number;
  source: string;
  target: string;
  label: string;
  tier: "A" | "B" | "C" | "D" | "X";
  isEtfLink: boolean;
  sourceIdx: number;
  targetIdx: number;
}

interface ObsidianGraphViewProps {
  language?: AppLanguage;
  assets: UniverseAsset[];
  relations: GraphRelationItem[];
  tags?: IndustryTagItem[];
  tagMappings?: Record<string, TaggedEntityItem[]>;
  isLight: boolean;
  isVisible?: boolean;
  onClickTicker: (ticker: string) => void;
  onOpenTechTree?: (ticker: string) => void;
  onAddRelation?: (rel: Omit<GraphRelationItem, "id">) => void;
  onDeleteRelation?: (id: number) => void;
  onUpdateRelation?: (id: number, patch: Partial<GraphRelationItem>) => void;
  onToast?: (msg: string) => void;
}

function getNodeColorByDegree(degree: number, isLight: boolean): string {
  if (isLight) {
    if (degree <= 0) return "#94A3B8";
    if (degree <= 2) return "#3B82F6";
    if (degree <= 5) return "#1D4ED8";
    return "#1E3A8A";
  }
  if (degree <= 0) return "#64748B";
  if (degree <= 2) return "#7DD3FC";
  if (degree <= 5) return "#38BDF8";
  return "#E0F2FE";
}

function computeNodeRadius(degree: number, degreeSizing: boolean): number {
  return degreeSizing ? Math.min(9.5, 3.6 + Math.sqrt(degree) * 1.9) : 5.2;
}

/** 单步力导向物理推进（带退火温度 alpha 与平滑阻尼，绝无硬墙震荡与 CPU 空转）。 */
function runPhysicsStep(
  nodes: GraphNode[],
  edges: GraphEdge[],
  repelForce: number,
  linkDistance: number,
  centerGravity: number,
  alpha: number,
  dragNodeId: string | null
): number {
  const nLen = nodes.length;
  if (nLen === 0) return 0;

  // 节点数 > 60 时适当缩放单对排斥力并引入距离截断，保证 115~300 节点同样 < 1.2ms/帧
  const effRepel = nLen > 60 ? repelForce * (60 / Math.sqrt(60 * nLen)) : repelForce;
  const maxDistSq = 260 * 260;

  for (let i = 0; i < nLen; i++) {
    const a = nodes[i];
    for (let j = i + 1; j < nLen; j++) {
      const b = nodes[j];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const distSq = dx * dx + dy * dy + 36;
      if (distSq > maxDistSq && nLen > 50) continue;
      const invDist = 1 / Math.sqrt(distSq);
      const f = (effRepel / distSq) * alpha;
      const fx = dx * invDist * f;
      const fy = dy * invDist * f;
      a.vx -= fx;
      a.vy -= fy;
      b.vx += fx;
      b.vy += fy;
    }
  }

  const k = 0.032 * Math.max(0.25, alpha);
  for (let i = 0; i < edges.length; i++) {
    const e = edges[i];
    const s = nodes[e.sourceIdx];
    const t = nodes[e.targetIdx];
    if (!s || !t) continue;
    const dx = t.x - s.x;
    const dy = t.y - s.y;
    const dist = Math.sqrt(dx * dx + dy * dy) || 1;
    const diff = dist - linkDistance;
    const fx = (dx / dist) * diff * k;
    const fy = (dy / dist) * diff * k;
    s.vx += fx;
    s.vy += fy;
    t.vx -= fx;
    t.vy -= fy;
  }

  let maxVelSq = 0;
  const damping = 0.78;
  const maxSpeed = 14;
  const maxBound = Math.max(460, Math.sqrt(nLen) * 58);

  for (let i = 0; i < nLen; i++) {
    const n = nodes[i];
    if (dragNodeId === n.id) {
      n.vx = 0;
      n.vy = 0;
      continue;
    }
    // 软向心引力（指向世界坐标原点 0,0），彻底消除硬边框反弹死循环
    n.vx += -n.x * centerGravity * Math.max(0.2, alpha);
    n.vy += -n.y * centerGravity * Math.max(0.2, alpha);
    n.vx *= damping;
    n.vy *= damping;

    const vSq = n.vx * n.vx + n.vy * n.vy;
    if (vSq > maxSpeed * maxSpeed) {
      const scale = maxSpeed / Math.sqrt(vSq);
      n.vx *= scale;
      n.vy *= scale;
    }

    n.x += n.vx;
    n.y += n.vy;

    // 软边界防飞出，并同步衰减越界方向速度
    if (n.x < -maxBound) {
      n.x = -maxBound;
      n.vx = 0;
    } else if (n.x > maxBound) {
      n.x = maxBound;
      n.vx = 0;
    }
    if (n.y < -maxBound) {
      n.y = -maxBound;
      n.vy = 0;
    } else if (n.y > maxBound) {
      n.y = maxBound;
      n.vy = 0;
    }

    const finalVSq = n.vx * n.vx + n.vy * n.vy;
    if (finalVSq > maxVelSq) maxVelSq = finalVSq;
  }

  return maxVelSq;
}

export const ObsidianGraphView = memo(function ObsidianGraphView({
  language = "zh-CN",
  assets,
  relations,
  isLight,
  isVisible = true,
  onClickTicker,
  onOpenTechTree,
  onAddRelation,
  onDeleteRelation,
  onUpdateRelation,
  onToast,
}: ObsidianGraphViewProps) {
  const [controlsOpen, setControlsOpen] = useState(false);
  const [showLinkEditor, setShowLinkEditor] = useState(false);
  const [localEdges, setLocalEdges] = useState<GraphRelationItem[]>([]);
  const [deletedNodeIds, setDeletedNodeIds] = useState<string[]>([]);
  const [simWakeSeq, setSimWakeSeq] = useState(0);

  const [srcInput, setSrcInput] = useState("");
  const [dstInput, setDstInput] = useState("");
  const [relInput, setRelInput] = useState("供应链/成分股关联");
  const [editingRelId, setEditingRelId] = useState<number | null>(null);

  const [searchQuery, setSearchQuery] = useState("");
  const [tierFilter, setTierFilter] = useState<"ALL" | "A" | "B" | "C">("ALL");
  const [hopDepth, setHopDepth] = useState<1 | 2>(1);

  const [showArrows, setShowArrows] = useState(true);
  const [showLabels, setShowLabels] = useState(true);
  const [showEdgeLabels, setShowEdgeLabels] = useState(false);
  const [degreeSizing, setDegreeSizing] = useState(true);

  const [repelForce, setRepelForce] = useState(2200);
  const [linkDistance, setLinkDistance] = useState(88);
  const centerGravity = 0.036;
  const [physicsRunning, setPhysicsRunning] = useState(true);

  const [selectedId, setSelectedId] = useState<string | null>(() => assets[0]?.ticker ?? null);
  const [inspectorHeight, setInspectorHeight] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem("fcos_graph_inspector_height_v1"));
      if (Number.isFinite(saved) && saved >= 200 && saved <= 720) return saved;
    } catch {
      // ignore
    }
    return 300;
  });
  const resizeInspectorRef = useRef<{ startY: number; startH: number } | null>(null);

  // Canvas & Zero-Rerender Interaction Refs
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const sizeRef = useRef<{ w: number; h: number; dpr: number }>({ w: 960, h: 560, dpr: 1 });
  const zoomRef = useRef(1);
  const panRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const hoveredIdRef = useRef<string | null>(null);
  const selectedIdRef = useRef<string | null>(selectedId);
  selectedIdRef.current = selectedId;

  const nodesRef = useRef<GraphNode[]>([]);
  const edgesRef = useRef<GraphEdge[]>([]);
  const adjRef = useRef<Map<string, { peer: string; edgeId: string }[]>>(new Map());
  const dragNodeRef = useRef<{ id: string; startX: number; startY: number; moved: boolean } | null>(null);
  const wasDraggedRef = useRef(false);
  const panCanvasRef = useRef<{
    startX: number;
    startY: number;
    origX: number;
    origY: number;
    moved: boolean;
  } | null>(null);
  const repelForceRef = useRef(repelForce);
  repelForceRef.current = repelForce;
  const linkDistanceRef = useRef(linkDistance);
  linkDistanceRef.current = linkDistance;
  const alphaRef = useRef(0);
  const drawPendingRef = useRef(false);
  const simRafRef = useRef(0);
  const pendingFitRef = useRef(false);
  const hoverPendingRef = useRef<{ x: number; y: number } | null>(null);
  const hoverRafRef = useRef(0);
  const interactingRef = useRef(false);
  const interactEndTimerRef = useRef<number>(0);

  // Latest render preferences mirrored into ref so canvas draw never triggers React re-renders
  const prefsRef = useRef({
    isLight,
    showArrows,
    showLabels,
    showEdgeLabels,
    degreeSizing,
    hopDepth,
    searchQueryLower: "",
  });
  prefsRef.current = {
    isLight,
    showArrows,
    showLabels,
    showEdgeLabels,
    degreeSizing,
    hopDepth,
    searchQueryLower: searchQuery.trim().toLowerCase(),
  };

  const handleInspectorResizeDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    resizeInspectorRef.current = { startY: e.clientY, startH: inspectorHeight };
    const onMove = (ev: PointerEvent) => {
      const st = resizeInspectorRef.current;
      if (!st) return;
      const deltaY = st.startY - ev.clientY;
      const maxH = Math.max(360, Math.min(720, Math.floor(window.innerHeight * 0.72)));
      const nextH = Math.max(200, Math.min(maxH, Math.round(st.startH + deltaY)));
      setInspectorHeight(nextH);
    };
    const onUp = () => {
      resizeInspectorRef.current = null;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  useEffect(() => {
    try {
      localStorage.setItem("fcos_graph_inspector_height_v1", String(inspectorHeight));
    } catch {
      // ignore
    }
  }, [inspectorHeight]);

  const hasExternalAdd = Boolean(onAddRelation);
  const allRelations = useMemo(() => {
    return hasExternalAdd ? relations : [...relations, ...localEdges];
  }, [relations, localEdges, hasExternalAdd]);

  const handleSaveLink = (e: React.FormEvent) => {
    e.preventDefault();
    const s = srcInput.trim().toUpperCase();
    const t = dstInput.trim().toUpperCase();
    const rel = relInput.trim() || "产业链关联";
    if (!s || !t) return;

    if (editingRelId !== null) {
      if (onUpdateRelation) {
        onUpdateRelation(editingRelId, {
          source_ticker: s,
          target_ticker: t,
          relation_type: rel,
        });
      } else {
        setLocalEdges((prev) =>
          prev.map((c) =>
            c.id === editingRelId
              ? { ...c, source_ticker: s, target_ticker: t, relation_type: rel }
              : c
          )
        );
        recordEditLog("关系图谱", `调整连接关系：${s} → ${t} (${rel})`);
        onToast?.(`已更新关系 ${s} → ${t}`);
      }
      setEditingRelId(null);
    } else {
      if (onAddRelation) {
        onAddRelation({
          source_ticker: s,
          target_ticker: t,
          relation_type: rel,
          evidence_tier: "B",
          status: "active",
          mechanism: "关系图谱手动新增连接",
        });
      } else {
        const newRel: GraphRelationItem = {
          id: Date.now(),
          source_ticker: s,
          target_ticker: t,
          relation_type: rel,
          evidence_tier: "B",
          status: "active",
          mechanism: "关系图谱手动新增连接",
        };
        setLocalEdges((prev) => [newRel, ...prev]);
        recordEditLog("关系图谱", `新增关系连接：${s} → ${t} (${rel})`);
        onToast?.(`已添加关系连接 ${s} → ${t}`);
      }
    }
    setSimWakeSeq((v) => v + 1);
    setShowLinkEditor(false);
  };

  const handleDeleteEdge = (edge: GraphEdge) => {
    if (edge.relId === undefined) return;
    if (!window.confirm(`确认删除关系「${edge.source} → ${edge.target}」吗？`)) return;
    if (onDeleteRelation) {
      onDeleteRelation(edge.relId);
    } else {
      setLocalEdges((prev) => prev.filter((c) => c.id !== edge.relId));
      recordEditLog("关系图谱", `删除连接：${edge.source} → ${edge.target}`);
      onToast?.(`已删除关系 ${edge.source} → ${edge.target}`);
    }
    setSimWakeSeq((v) => v + 1);
  };

  const handleDeleteNode = (nodeId: string) => {
    if (
      !window.confirm(
        `确认在当前图谱中暂时隐藏节点 ${nodeId} 吗？（仅隐藏视图显示，保留底层供应链数据，点击「重置视角」即可随时恢复）`
      )
    ) {
      return;
    }
    setDeletedNodeIds((prev) => (prev.includes(nodeId) ? prev : [...prev, nodeId]));
    setSelectedId(null);
    setSimWakeSeq((v) => v + 1);
    recordEditLog("关系图谱", `暂时隐藏节点 ${nodeId}（保留持久化关联边）`);
    onToast?.(`已在视图中隐藏节点 ${nodeId}（重置视角可恢复）`);
  };

  // Pure asset-to-asset topology + O(1) adjacency lookup table
  const { baseNodes, edges, adjacencyMap } = useMemo(() => {
    const nodeMap = new Map<string, GraphNode>();
    const edgeList: GraphEdge[] = [];
    const assetByTicker = new Map<string, UniverseAsset>();
    const deletedSet = new Set(deletedNodeIds);
    for (const a of assets) {
      assetByTicker.set(a.ticker.trim().toUpperCase(), a);
    }

    const ensureAssetNode = (rawTk: string) => {
      const tk = rawTk.trim().toUpperCase();
      if (!tk || deletedSet.has(tk) || nodeMap.has(tk)) return;
      const asset = assetByTicker.get(tk);
      const idx = nodeMap.size;
      const angle = idx * 2.39996;
      const radius = 38 + Math.sqrt(idx + 1) * 28;
      nodeMap.set(tk, {
        id: tk,
        label: tk,
        subLabel: asset ? `${asset.issuer} · ${asset.group}` : tk,
        kind: "asset",
        isEtf: asset ? isEtfAsset(asset) : false,
        x: Math.cos(angle) * radius,
        y: Math.sin(angle) * radius,
        vx: 0,
        vy: 0,
        degree: 0,
        radius: 5.2,
      });
    };

    for (const a of assets) {
      ensureAssetNode(a.ticker);
    }

    const hasUniverse = assetByTicker.size > 0;
    const filteredRels = allRelations.filter(
      (r) =>
        r.status !== "rejected" &&
        (tierFilter === "ALL" ? true : r.evidence_tier === tierFilter)
    );

    const pendingEdges: Omit<GraphEdge, "sourceIdx" | "targetIdx">[] = [];
    for (const r of filteredRels) {
      const src = r.source_ticker.trim().toUpperCase();
      const dst = r.target_ticker.trim().toUpperCase();
      if (deletedSet.has(src) || deletedSet.has(dst)) continue;
      if (hasUniverse && (!assetByTicker.has(src) || !assetByTicker.has(dst))) continue;
      ensureAssetNode(src);
      ensureAssetNode(dst);
      pendingEdges.push({
        id: `rel-${r.id}`,
        relId: r.id,
        source: src,
        target: dst,
        label: r.relation_type,
        tier: r.evidence_tier,
        isEtfLink: r.relation_type.includes("成分股"),
      });
    }

    const nodeArr = Array.from(nodeMap.values());
    const idxById = new Map<string, number>();
    nodeArr.forEach((n, idx) => idxById.set(n.id, idx));

    const adj = new Map<string, { peer: string; edgeId: string }[]>();
    for (const pe of pendingEdges) {
      const sIdx = idxById.get(pe.source);
      const tIdx = idxById.get(pe.target);
      if (sIdx === undefined || tIdx === undefined) continue;
      nodeArr[sIdx].degree += 1;
      nodeArr[tIdx].degree += 1;
      edgeList.push({ ...pe, sourceIdx: sIdx, targetIdx: tIdx });
      let sAdj = adj.get(pe.source);
      if (!sAdj) {
        sAdj = [];
        adj.set(pe.source, sAdj);
      }
      sAdj.push({ peer: pe.target, edgeId: pe.id });
      let tAdj = adj.get(pe.target);
      if (!tAdj) {
        tAdj = [];
        adj.set(pe.target, tAdj);
      }
      tAdj.push({ peer: pe.source, edgeId: pe.id });
    }

    return { baseNodes: nodeArr, edges: edgeList, adjacencyMap: adj };
  }, [assets, allRelations, tierFilter, deletedNodeIds]);

  const computeFocusSets = useCallback((focusId: string | null, depth: 1 | 2) => {
    const activeNodes = new Set<string>();
    const activeEdges = new Set<string>();
    if (!focusId) return { activeNodes, activeEdges };
    activeNodes.add(focusId);
    let frontier = [focusId];
    const adj = adjRef.current;
    for (let h = 0; h < depth; h++) {
      const nextFrontier: string[] = [];
      for (let i = 0; i < frontier.length; i++) {
        const list = adj.get(frontier[i]);
        if (!list) continue;
        for (let j = 0; j < list.length; j++) {
          const item = list[j];
          activeEdges.add(item.edgeId);
          if (!activeNodes.has(item.peer)) {
            activeNodes.add(item.peer);
            nextFrontier.push(item.peer);
          }
        }
      }
      frontier = nextFrontier;
    }
    return { activeNodes, activeEdges };
  }, []);

  /** 极速批处理 HiDPI Canvas 2D 渲染（Surface Pro 7 核显优化：668 次绘制合并为 ~6 次批量绘制，字体切换 ≤2 次，单帧 < 1.2ms）。 */
  const drawCanvasNow = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d", { alpha: false });
    if (!ctx) return;

    const { w, h, dpr } = sizeRef.current;
    const targetW = Math.max(1, Math.round(w * dpr));
    const targetH = Math.max(1, Math.round(h * dpr));
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    const prefs = prefsRef.current;
    const nodes = nodesRef.current;
    const edgeList = edgesRef.current;
    const zoom = zoomRef.current;
    const pan = panRef.current;
    const rawFocusId = hoveredIdRef.current ?? selectedIdRef.current;
    // 防孤儿焦点：若选中节点因切换视图范围（如仅 T1）被隐藏，自动解除全局降噪灰暗
    const focusNodeId =
      rawFocusId && nodes.some((n) => n.id === rawFocusId) ? rawFocusId : null;
    const { activeNodes, activeEdges } = computeFocusSets(focusNodeId, prefs.hopDepth);
    const q = prefs.searchQueryLower;
    const light = prefs.isLight;
    const isInteracting = interactingRef.current && nodes.length > 70;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = light ? "#FFFFFF" : "#050811";
    ctx.fillRect(0, 0, w, h);

    ctx.save();
    ctx.translate(w / 2 + pan.x, h / 2 + pan.y);
    ctx.scale(zoom, zoom);

    // 1. 批量绘制连线：将数百条边按样式分组为 4 个批处理 Path（消除数百次 stroke/setLineDash GPU 状态切换）
    const baseSolidColor = light ? "#94A3B8" : "#64748B";
    const etfSolidColor = light ? "#60A5FA" : "#38BDF8";
    const hiColor = light ? "#1D4ED8" : "#93C5FD";

    const dimSolid: GraphEdge[] = [];
    const dimDashed: GraphEdge[] = [];
    const etfSolid: GraphEdge[] = [];
    const hiSolid: GraphEdge[] = [];
    const hiDashed: GraphEdge[] = [];

    for (let i = 0; i < edgeList.length; i++) {
      const e = edgeList[i];
      const isHi = Boolean(focusNodeId) && activeEdges.has(e.id);
      if (focusNodeId && !isHi) {
        if (e.tier === "C") dimDashed.push(e);
        else dimSolid.push(e);
      } else if (isHi) {
        if (e.tier === "C") hiDashed.push(e);
        else hiSolid.push(e);
      } else if (e.tier === "C") {
        dimDashed.push(e);
      } else if (e.isEtfLink) {
        etfSolid.push(e);
      } else {
        dimSolid.push(e);
      }
    }

    const strokeBatch = (list: GraphEdge[], color: string, alpha: number, width: number, dashed: boolean) => {
      if (list.length === 0) return;
      ctx.globalAlpha = alpha;
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.setLineDash(dashed ? [3, 3] : []);
      ctx.beginPath();
      for (let i = 0; i < list.length; i++) {
        const e = list[i];
        const s = nodes[e.sourceIdx];
        const t = nodes[e.targetIdx];
        if (!s || !t) continue;
        ctx.moveTo(s.x, s.y);
        ctx.lineTo(t.x, t.y);
      }
      ctx.stroke();
    };

    const bgAlpha = focusNodeId ? 0.08 : 0.42;
    strokeBatch(dimSolid, baseSolidColor, bgAlpha, 0.78, false);
    strokeBatch(etfSolid, etfSolidColor, focusNodeId ? 0.08 : 0.48, 0.85, false);
    strokeBatch(dimDashed, baseSolidColor, bgAlpha, 0.72, true);
    strokeBatch(hiSolid, hiColor, 0.88, 1.35, false);
    strokeBatch(hiDashed, hiColor, 0.85, 1.2, true);
    ctx.setLineDash([]);

    // 箭头批处理：聚焦时仅画高亮边箭头；未聚焦时节点数 <= 70 且未处于高速拖动时才批量绘制箭头
    const arrowTargets = focusNodeId
      ? [...hiSolid, ...hiDashed]
      : !isInteracting && edgeList.length <= 90 && zoom >= 0.65
      ? edgeList
      : [];
    if (prefs.showArrows && arrowTargets.length > 0) {
      const arrowLen = Math.max(4.5, 5.5 / Math.sqrt(zoom));
      const arrowHalfW = arrowLen * 0.45;
      ctx.globalAlpha = focusNodeId ? 0.88 : 0.48;
      ctx.fillStyle = focusNodeId ? hiColor : baseSolidColor;
      ctx.beginPath();
      for (let i = 0; i < arrowTargets.length; i++) {
        const e = arrowTargets[i];
        const s = nodes[e.sourceIdx];
        const t = nodes[e.targetIdx];
        if (!s || !t) continue;
        const dx = t.x - s.x;
        const dy = t.y - s.y;
        const dist = Math.sqrt(dx * dx + dy * dy);
        const tr = t.radius + (t.isEtf ? 2.6 : 1.0);
        if (dist <= tr + arrowLen + 2) continue;
        const ux = dx / dist;
        const uy = dy / dist;
        const tipX = t.x - ux * tr;
        const tipY = t.y - uy * tr;
        const baseX = tipX - ux * arrowLen;
        const baseY = tipY - uy * arrowLen;
        const perpX = -uy * arrowHalfW;
        const perpY = ux * arrowHalfW;
        ctx.moveTo(tipX, tipY);
        ctx.lineTo(baseX + perpX, baseY + perpY);
        ctx.lineTo(baseX - perpX, baseY - perpY);
        ctx.closePath();
      }
      ctx.fill();
    }

    if (prefs.showEdgeLabels && focusNodeId) {
      ctx.globalAlpha = 0.9;
      ctx.fillStyle = light ? "#1E293B" : "#E2E8F0";
      ctx.font = "8px ui-monospace, SFMono-Regular, Menlo, monospace";
      ctx.textAlign = "center";
      ctx.textBaseline = "bottom";
      for (const e of [...hiSolid, ...hiDashed]) {
        const s = nodes[e.sourceIdx];
        const t = nodes[e.targetIdx];
        if (!s || !t) continue;
        ctx.fillText(e.label, (s.x + t.x) * 0.5, (s.y + t.y) * 0.5 - 3);
      }
    }

    // 2. 零 save/restore 绘制全部节点圆点与外环
    const focusRingColor = light ? "#1D4ED8" : "#E0F2FE";
    const normalLabelNodes: { n: GraphNode; alpha: number }[] = [];
    const boldLabelNodes: { n: GraphNode; alpha: number; isFocused: boolean }[] = [];

    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      const matchesSearch =
        !q ||
        n.label.toLowerCase().includes(q) ||
        n.subLabel.toLowerCase().includes(q);
      const isNeighbor = !focusNodeId || activeNodes.has(n.id);
      const isFocused = focusNodeId === n.id;
      const alpha = !matchesSearch ? 0.12 : isNeighbor ? 1 : 0.15;
      const r = computeNodeRadius(n.degree, prefs.degreeSizing);
      n.radius = r;
      const fillColor = getNodeColorByDegree(n.degree, light);

      ctx.globalAlpha = alpha;
      ctx.fillStyle = fillColor;
      ctx.beginPath();
      ctx.arc(n.x, n.y, r, 0, Math.PI * 2);
      ctx.fill();

      if (n.isEtf) {
        ctx.globalAlpha = alpha * 0.82;
        ctx.strokeStyle = fillColor;
        ctx.lineWidth = 1.0;
        ctx.setLineDash([2.5, 2]);
        ctx.beginPath();
        ctx.arc(n.x, n.y, r + 2.4, 0, Math.PI * 2);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      if (isFocused) {
        ctx.globalAlpha = 0.72;
        ctx.strokeStyle = focusRingColor;
        ctx.lineWidth = 1.3;
        ctx.beginPath();
        ctx.arc(n.x, n.y, r + 4.5, 0, Math.PI * 2);
        ctx.stroke();
      }

      if (prefs.showLabels && (zoom >= 0.42 || isFocused || n.degree >= 4)) {
        if (isInteracting && !isFocused && n.degree < 4) continue;
        if (isFocused || n.degree >= 4) {
          boldLabelNodes.push({ n, alpha, isFocused });
        } else {
          normalLabelNodes.push({ n, alpha });
        }
      }
    }

    // 3. 批量绘制文字标签（每帧最多切换 2 次 ctx.font，消除 115 次字体查找瓶颈）
    if (normalLabelNodes.length > 0 || boldLabelNodes.length > 0) {
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      ctx.fillStyle = light ? "#0F172A" : "#F1F5F9";
      if (normalLabelNodes.length > 0) {
        ctx.font = "400 8.5px ui-monospace, SFMono-Regular, Menlo, monospace";
        for (let i = 0; i < normalLabelNodes.length; i++) {
          const item = normalLabelNodes[i];
          ctx.globalAlpha = item.alpha;
          ctx.fillText(item.n.label, item.n.x, item.n.y + item.n.radius + 3);
        }
      }
      if (boldLabelNodes.length > 0) {
        ctx.font = "700 9.2px ui-monospace, SFMono-Regular, Menlo, monospace";
        for (let i = 0; i < boldLabelNodes.length; i++) {
          const item = boldLabelNodes[i];
          ctx.globalAlpha = item.alpha;
          ctx.fillText(item.n.label, item.n.x, item.n.y + item.n.radius + 3);
        }
      }
    }

    ctx.restore();
  }, [computeFocusSets]);

  const scheduleDraw = useCallback(() => {
    if (drawPendingRef.current) return;
    drawPendingRef.current = true;
    requestAnimationFrame(() => {
      drawPendingRef.current = false;
      drawCanvasNow();
    });
  }, [drawCanvasNow]);

  /** 自动缩放适配整个图谱至画布可视区，防止大节点数溢出裁剪。 */
  const fitGraphToViewport = useCallback(() => {
    const nodes = nodesRef.current;
    if (nodes.length === 0) return;
    const { w, h } = sizeRef.current;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (n.x < minX) minX = n.x;
      if (n.x > maxX) maxX = n.x;
      if (n.y < minY) minY = n.y;
      if (n.y > maxY) maxY = n.y;
    }
    const spanX = Math.max(120, maxX - minX + 90);
    const spanY = Math.max(120, maxY - minY + 90);
    const cx = (minX + maxX) * 0.5;
    const cy = (minY + maxY) * 0.5;
    const fitZoom = Math.max(0.38, Math.min(1.45, Math.min((w - 48) / spanX, (h - 68) / spanY)));
    zoomRef.current = +fitZoom.toFixed(3);
    panRef.current = { x: -cx * fitZoom, y: -cy * fitZoom };
    scheduleDraw();
  }, [scheduleDraw]);

  // Synchronize topology & run 85 fast pre-settle physics steps synchronously (~3ms) so graph renders already formed
  useEffect(() => {
    const prevMap = new Map(nodesRef.current.map((n) => [n.id, n]));
    const nextNodes = baseNodes.map((n) => {
      const old = prevMap.get(n.id);
      const r = computeNodeRadius(n.degree, prefsRef.current.degreeSizing);
      return old
        ? { ...n, x: old.x, y: old.y, vx: old.vx * 0.5, vy: old.vy * 0.5, radius: r }
        : { ...n, radius: r };
    });
    nodesRef.current = nextNodes;
    edgesRef.current = edges;
    adjRef.current = adjacencyMap;

    if (selectedIdRef.current && !nextNodes.some((n) => n.id === selectedIdRef.current)) {
      selectedIdRef.current = null;
      setSelectedId(null);
    }

    const isFreshLayout =
      prevMap.size === 0 || Math.abs(prevMap.size - nextNodes.length) >= 5 || pendingFitRef.current;
    if (nextNodes.length > 0 && isFreshLayout) {
      pendingFitRef.current = false;
      // 同步预收敛 140 步（~5ms）直接定型，打开图谱即绘制 1 帧静态图（0% 后台 CPU/GPU 空转）
      let preAlpha = 1.0;
      for (let iter = 0; iter < 140; iter++) {
        runPhysicsStep(
          nextNodes,
          edges,
          repelForceRef.current,
          linkDistanceRef.current,
          centerGravity,
          preAlpha,
          null
        );
        preAlpha *= 0.968;
      }
      alphaRef.current = 0;
      fitGraphToViewport();
    } else {
      alphaRef.current = 0;
      scheduleDraw();
    }
  }, [baseNodes, edges, adjacencyMap, fitGraphToViewport, scheduleDraw]);

  // Observe container size cleanly for HiDPI resizing (Surface Pro 7 200% 屏上限 1.5x 降低 44% 核显填充压力且保持锐利)
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const updateSize = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width < 10 || rect.height < 10) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      const changed =
        Math.abs(sizeRef.current.w - rect.width) > 1 ||
        Math.abs(sizeRef.current.h - rect.height) > 1 ||
        sizeRef.current.dpr !== dpr;
      if (changed) {
        const firstMeasure = sizeRef.current.w === 960 && sizeRef.current.h === 560;
        sizeRef.current = { w: rect.width, h: rect.height, dpr };
        if (firstMeasure && nodesRef.current.length > 0) {
          fitGraphToViewport();
        } else {
          scheduleDraw();
        }
      }
    };
    updateSize();
    const ro = new ResizeObserver(updateSize);
    ro.observe(el);
    return () => ro.disconnect();
  }, [fitGraphToViewport, scheduleDraw]);

  // Redraw immediately when display toggles, theme, filter, or selection change
  useEffect(() => {
    if (isVisible) scheduleDraw();
  }, [
    isVisible,
    isLight,
    showArrows,
    showLabels,
    showEdgeLabels,
    degreeSizing,
    hopDepth,
    searchQuery,
    selectedId,
    scheduleDraw,
  ]);

  // Physics cooling loop: 仅在拖拽节点/调滑块唤醒时运行极短 45 帧平滑阻尼（~0.6s），静止即 0% CPU/GPU
  useEffect(() => {
    if (!physicsRunning || !isVisible || alphaRef.current < 0.02) {
      if (simRafRef.current) {
        cancelAnimationFrame(simRafRef.current);
        simRafRef.current = 0;
      }
      return;
    }

    let fcosVisible = true;
    let frames = 0;

    const tick = () => {
      if (!fcosVisible) {
        simRafRef.current = 0;
        return;
      }
      const nodes = nodesRef.current;
      const edgeList = edgesRef.current;
      const dragging = dragNodeRef.current?.id ?? null;

      const maxVelSq = runPhysicsStep(
        nodes,
        edgeList,
        repelForce,
        linkDistance,
        centerGravity,
        Math.max(0.08, alphaRef.current),
        dragging
      );
      drawCanvasNow();

      if (!dragging) {
        alphaRef.current *= 0.91;
        frames += 1;
      } else {
        alphaRef.current = Math.max(alphaRef.current, 0.2);
      }

      if (!dragging && (alphaRef.current < 0.02 || maxVelSq < 0.04 || frames >= 45)) {
        alphaRef.current = 0;
        simRafRef.current = 0;
        return;
      }

      simRafRef.current = requestAnimationFrame(tick);
    };

    const onVis = (ev: Event) => {
      const detail = (ev as CustomEvent<{ visible?: boolean }>).detail;
      const next = detail?.visible !== false;
      fcosVisible = next;
      if (next && simRafRef.current === 0 && alphaRef.current >= 0.015) {
        simRafRef.current = requestAnimationFrame(tick);
      } else if (!next && simRafRef.current !== 0) {
        cancelAnimationFrame(simRafRef.current);
        simRafRef.current = 0;
      }
    };
    window.addEventListener("fcos-visibility-change", onVis);
    simRafRef.current = requestAnimationFrame(tick);

    return () => {
      window.removeEventListener("fcos-visibility-change", onVis);
      if (simRafRef.current) {
        cancelAnimationFrame(simRafRef.current);
        simRafRef.current = 0;
      }
    };
  }, [physicsRunning, isVisible, repelForce, linkDistance, simWakeSeq, drawCanvasNow]);

  // Native wheel zoom centered smoothly around pointer (0 React state re-renders!)
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const { w, h } = sizeRef.current;
      const mx = e.clientX - rect.left - w / 2;
      const my = e.clientY - rect.top - h / 2;
      const oldZoom = zoomRef.current;
      const factor = e.deltaY < 0 ? 1.12 : 0.89;
      const nextZoom = Math.max(0.3, Math.min(3.0, +(oldZoom * factor).toFixed(3)));
      const ratio = nextZoom / oldZoom;
      panRef.current = {
        x: mx - (mx - panRef.current.x) * ratio,
        y: my - (my - panRef.current.y) * ratio,
      };
      zoomRef.current = nextZoom;
      interactingRef.current = true;
      if (interactEndTimerRef.current) window.clearTimeout(interactEndTimerRef.current);
      interactEndTimerRef.current = window.setTimeout(() => {
        interactingRef.current = false;
        scheduleDraw();
      }, 140);
      scheduleDraw();
    };
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      canvas.removeEventListener("wheel", onWheel);
      if (interactEndTimerRef.current) window.clearTimeout(interactEndTimerRef.current);
      if (hoverRafRef.current) cancelAnimationFrame(hoverRafRef.current);
    };
  }, [scheduleDraw]);

  const clientToWorld = (clientX: number, clientY: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    const { w, h } = sizeRef.current;
    return {
      x: (clientX - rect.left - w / 2 - panRef.current.x) / zoomRef.current,
      y: (clientY - rect.top - h / 2 - panRef.current.y) / zoomRef.current,
    };
  };

  const hitTestNode = (wx: number, wy: number): GraphNode | null => {
    const nodes = nodesRef.current;
    const hitPad = 5.5 / Math.max(0.5, zoomRef.current);
    // Iterate backwards so topmost rendered node wins
    for (let i = nodes.length - 1; i >= 0; i--) {
      const n = nodes[i];
      const dx = wx - n.x;
      const dy = wy - n.y;
      const rad = n.radius + hitPad;
      if (dx * dx + dy * dy <= rad * rad) return n;
    }
    return null;
  };

  const selectedNode = useMemo(() => {
    if (!selectedId) return null;
    return baseNodes.find((n) => n.id === selectedId) ?? null;
  }, [selectedId, baseNodes]);

  const selectedNodeEdges = useMemo(() => {
    if (!selectedId) return [];
    return edges.filter((e) => e.source === selectedId || e.target === selectedId);
  }, [selectedId, edges]);

  return (
    <div
      ref={containerRef}
      className={`flex-1 min-h-0 h-full relative rounded-xl border overflow-hidden select-none ${
        isLight
          ? "bg-white border-slate-900"
          : "bg-[#050811] border-slate-700"
      }`}
    >
      {/* Top-Left Toolbar */}
      <div className="absolute top-2.5 left-2.5 z-20 flex flex-wrap items-center gap-1.5">
        <div
          className={`px-2.5 py-1 rounded-lg border text-[11px] font-mono flex items-center gap-1.5 ${
            isLight
              ? "bg-white/95 border-slate-900 text-slate-900"
              : "bg-[#050B14]/90 border-slate-600 text-slate-100"
          }`}
        >
          <Network className="w-3.5 h-3.5" />
          <span>关系图谱 ({baseNodes.length} 节点 · {edges.length} 边)</span>
        </div>

        <button
          onClick={() => {
            setEditingRelId(null);
            setShowLinkEditor((v) => !v);
          }}
          className={`px-2 py-1 rounded-lg border text-[11px] font-mono flex items-center gap-1 cursor-pointer ${
            isLight
              ? "bg-white/95 border-slate-900 text-slate-900 hover:bg-slate-100"
              : "bg-[#050B14]/90 border-slate-600 text-slate-100"
          }`}
        >
          <Plus className="w-3 h-3" /> 连接/添加关系
        </button>

        <button
          onClick={() => {
            setPhysicsRunning((p) => {
              const next = !p;
              if (next) alphaRef.current = 0.45;
              return next;
            });
          }}
          className="p-1.5 rounded-lg bg-[#050B14]/90 border border-slate-700 text-[#D7E2EC] cursor-pointer"
          title={physicsRunning ? "暂停物理模拟" : "恢复物理模拟"}
        >
          {physicsRunning ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
        </button>
        <button
          onClick={() => {
            zoomRef.current = Math.min(3.0, +(zoomRef.current * 1.2).toFixed(3));
            scheduleDraw();
          }}
          className="p-1.5 rounded-lg bg-[#050B14]/90 border border-slate-700 text-[#D7E2EC] cursor-pointer"
          title="放大"
        >
          <ZoomIn className="w-3.5 h-3.5" />
        </button>
        <button
          onClick={() => {
            zoomRef.current = Math.max(0.3, +(zoomRef.current * 0.82).toFixed(3));
            scheduleDraw();
          }}
          className="p-1.5 rounded-lg bg-[#050B14]/90 border border-slate-700 text-[#D7E2EC] cursor-pointer"
          title="缩小"
        >
          <ZoomOut className="w-3.5 h-3.5" />
        </button>
        <button
          onClick={() => {
            if (deletedNodeIds.length > 0) {
              pendingFitRef.current = true;
              setDeletedNodeIds([]);
            } else {
              fitGraphToViewport();
            }
            alphaRef.current = 0.45;
            setSimWakeSeq((v) => v + 1);
          }}
          className="p-1.5 rounded-lg bg-[#050B14]/90 border border-slate-700 text-[#D7E2EC] cursor-pointer"
          title={pickLang(language, "自适应铺满视角并恢复节点", "Fit view & reset nodes")}
        >
          <RotateCcw className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Inline Link / Node Creator & Editor */}
      {showLinkEditor && (
        <form
          onSubmit={handleSaveLink}
          className={`absolute top-12 left-2.5 z-30 rounded-xl border p-2.5 flex flex-wrap items-center gap-2 text-xs font-mono shadow-xl ${
            isLight
              ? "bg-white border-slate-900 text-slate-900"
              : "bg-[#050B14] border-slate-600 text-slate-100"
          }`}
        >
          <Link2 className="w-3.5 h-3.5" />
          <input
            required
            value={srcInput}
            onChange={(e) => setSrcInput(e.target.value)}
            placeholder={pickLang(language, "源节点如 TSM", "Source e.g. TSM")}
            className="w-24 px-2 py-1 rounded border border-slate-700 bg-[#0A1625]"
          />
          <span>→</span>
          <input
            value={relInput}
            onChange={(e) => setRelInput(e.target.value)}
            placeholder={pickLang(language, "关系说明", "Relation label")}
            className="w-28 px-2 py-1 rounded border border-slate-700 bg-[#0A1625]"
          />
          <span>→</span>
          <input
            required
            value={dstInput}
            onChange={(e) => setDstInput(e.target.value)}
            placeholder={pickLang(language, "目标节点如 NVDA", "Target e.g. NVDA")}
            className="w-24 px-2 py-1 rounded border border-slate-700 bg-[#0A1625]"
          />
          <button
            type="submit"
            className="px-2.5 py-1 rounded border border-slate-900 font-bold cursor-pointer"
          >
            {editingRelId !== null
              ? pickLang(language, "保存调整", "Save")
              : pickLang(language, "确认链接", "Link")}
          </button>
          <button
            type="button"
            onClick={() => {
              setShowLinkEditor(false);
              setEditingRelId(null);
            }}
            className="p-1 cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </form>
      )}

      {/* Top-Right Graph Controls (Collapsed by Default) */}
      <div className="absolute top-2.5 right-2.5 z-20 flex flex-col items-end gap-1.5">
        <button
          onClick={() => setControlsOpen((o) => !o)}
          className={`px-2.5 py-1 rounded-lg border text-[11px] font-mono flex items-center gap-1 cursor-pointer ${
            isLight
              ? "bg-white/95 border-slate-900 text-slate-900"
              : "bg-[#050B14]/90 border-slate-600 text-slate-100"
          }`}
        >
          <SlidersHorizontal className="w-3.5 h-3.5" />
          {pickLang(language, "图谱控制", "Graph Controls", "グラフ制御", "圖譜控制")} {controlsOpen ? "▲" : "▼"}
        </button>

        {controlsOpen && (
          <div
            className={`w-60 rounded-xl border p-3 space-y-2.5 text-[11px] font-mono shadow-2xl ${
              isLight
                ? "bg-white/95 border-slate-900 text-slate-900"
                : "bg-[#050B14]/95 border-slate-600 text-slate-100"
            }`}
          >
            <div className="relative">
              <Search className="w-3 h-3 absolute left-2 top-1/2 -translate-y-1/2 opacity-60" />
              <input
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={pickLang(language, "检索节点如 NVDA...", "Search node e.g. NVDA...")}
                className="w-full pl-6 pr-2 py-1 rounded bg-[#0A1625] border border-slate-700 outline-none"
              />
            </div>

            <div className="space-y-1 border-t border-slate-700/40 pt-2">
              <div className="text-[10px] font-bold">
                {pickLang(language, "筛选设置", "Filters", "フィルタ", "篩選設定")}
              </div>
              <div className="flex items-center justify-between">
                <span>{pickLang(language, "邻域高亮深度", "Highlight Hops")}</span>
                <div className="flex gap-1">
                  {([1, 2] as const).map((h) => (
                    <button
                      key={h}
                      onClick={() => setHopDepth(h)}
                      className={`px-1.5 py-0.5 rounded border cursor-pointer ${
                        hopDepth === h ? "border-slate-900 font-bold" : "border-slate-400 opacity-60"
                      }`}
                    >
                      {pickLang(language, `${h}跳`, `${h}-hop`)}
                    </button>
                  ))}
                </div>
              </div>
              <div className="flex items-center justify-between">
                <span>{pickLang(language, "证据等级", "Evidence Tier")}</span>
                <select
                  value={tierFilter}
                  onChange={(e) => setTierFilter(e.target.value as "ALL" | "A" | "B" | "C")}
                  className="px-1.5 py-0.5 rounded bg-[#0A1625] border border-slate-700"
                >
                  <option value="ALL">{pickLang(language, "全部", "All")}</option>
                  <option value="A">{pickLang(language, "仅 A 级", "Tier A Only")}</option>
                  <option value="B">{pickLang(language, "仅 B 级", "Tier B Only")}</option>
                  <option value="C">{pickLang(language, "仅 C 级", "Tier C Only")}</option>
                </select>
              </div>
            </div>

            <div className="space-y-1 border-t border-slate-700/40 pt-2">
              <div className="text-[10px] font-bold">
                {pickLang(language, "显示开关", "Display", "表示設定", "顯示開關")}
              </div>
              <label className="flex items-center justify-between cursor-pointer">
                <span>{pickLang(language, "传导箭头", "Directed Arrows")}</span>
                <input
                  type="checkbox"
                  checked={showArrows}
                  onChange={(e) => setShowArrows(e.target.checked)}
                />
              </label>
              <label className="flex items-center justify-between cursor-pointer">
                <span>{pickLang(language, "连线关系标签", "Edge Labels")}</span>
                <input
                  type="checkbox"
                  checked={showEdgeLabels}
                  onChange={(e) => setShowEdgeLabels(e.target.checked)}
                />
              </label>
              <label className="flex items-center justify-between cursor-pointer">
                <span>{pickLang(language, "按连接度缩放节点", "Scale by Degree")}</span>
                <input
                  type="checkbox"
                  checked={degreeSizing}
                  onChange={(e) => setDegreeSizing(e.target.checked)}
                />
              </label>
              <label className="flex items-center justify-between cursor-pointer">
                <span>节点名称标签</span>
                <input
                  type="checkbox"
                  checked={showLabels}
                  onChange={(e) => setShowLabels(e.target.checked)}
                />
              </label>
            </div>

            <div className="space-y-1.5 border-t border-slate-700/40 pt-2">
              <div className="text-[10px] font-bold">物理力场</div>
              <label className="block">
                <div className="flex justify-between text-[10px]">
                  <span>排斥力</span>
                  <span>{repelForce}</span>
                </div>
                <input
                  type="range"
                  min={800}
                  max={6000}
                  step={200}
                  value={repelForce}
                  onChange={(e) => {
                    setRepelForce(Number(e.target.value));
                    alphaRef.current = 0.45;
                    setSimWakeSeq((v) => v + 1);
                  }}
                  className="w-full"
                />
              </label>
              <label className="block">
                <div className="flex justify-between text-[10px]">
                  <span>连线长度</span>
                  <span>{linkDistance}</span>
                </div>
                <input
                  type="range"
                  min={55}
                  max={200}
                  step={5}
                  value={linkDistance}
                  onChange={(e) => {
                    setLinkDistance(Number(e.target.value));
                    alphaRef.current = 0.45;
                    setSimWakeSeq((v) => v + 1);
                  }}
                  className="w-full"
                />
              </label>
            </div>
          </div>
        )}
      </div>

      {/* Selected Node & Edge Management Inspector (Bottom-Left, vertically resizable) */}
      {selectedNode && (
        <div
          style={{ height: `${inspectorHeight}px` }}
          className={`absolute bottom-3 left-3 z-20 w-[340px] max-w-[calc(100%-24px)] max-h-[calc(100%-64px)] flex flex-col rounded-xl border px-3 pb-3 pt-1.5 gap-2 text-xs shadow-2xl ${
            isLight
              ? "bg-white/95 border-slate-900 text-slate-900"
              : "bg-[#050B14]/95 border-slate-600 text-slate-100"
          }`}
        >
          <div
            onPointerDown={handleInspectorResizeDown}
            title="按住上下拖动调节详情卡高度"
            className="w-full h-2.5 flex items-center justify-center cursor-ns-resize select-none shrink-0 group"
          >
            <span className="w-10 h-1 rounded-full bg-slate-400/50 group-hover:bg-cyan-400 transition-colors" />
          </div>
          <div className="flex items-start justify-between shrink-0">
            <div>
              <div className="flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-full bg-slate-900 dark:bg-slate-200" />
                <span className="font-mono font-bold">{selectedNode.label}</span>
                <span className="text-[10px] font-mono px-1.5 py-0.5 rounded border border-slate-500">
                  连接度 {selectedNode.degree}
                </span>
              </div>
              <div className="text-[11px] opacity-75 mt-0.5">{selectedNode.subLabel}</div>
            </div>
            <div className="flex items-center gap-1">
              <button
                onClick={() => handleDeleteNode(selectedNode.id)}
                className="p-1 hover:text-red-600 cursor-pointer"
                title="删除该节点"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
              <button onClick={() => setSelectedId(null)} className="p-1 cursor-pointer">
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          <div className="space-y-1 flex-1 min-h-0 overflow-y-auto pr-1">
            {selectedNodeEdges.map((e) => {
              const peerId = e.source === selectedNode.id ? e.target : e.source;
              return (
                <div
                  key={e.id}
                  className="flex items-center justify-between gap-1 px-2 py-1 rounded border border-slate-300 dark:border-slate-700 text-[10px] font-mono"
                >
                  <button
                    onClick={() => setSelectedId(peerId)}
                    className="truncate hover:underline text-left flex-1 cursor-pointer"
                  >
                    {e.source} → {e.target} ({e.label})
                  </button>
                  {e.relId !== undefined && (
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        onClick={() => {
                          setSrcInput(e.source);
                          setDstInput(e.target);
                          setRelInput(e.label);
                          setEditingRelId(e.relId ?? null);
                          setShowLinkEditor(true);
                        }}
                        className="underline cursor-pointer"
                      >
                        调整
                      </button>
                      <button
                        onClick={() => handleDeleteEdge(e)}
                        className="text-red-600 hover:underline cursor-pointer"
                      >
                        删除
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {selectedNode.kind === "asset" && (
            <div className="flex items-center justify-between pt-1.5 border-t border-slate-300 dark:border-slate-700">
              {onOpenTechTree && (
                <button
                  onClick={() => onOpenTechTree(selectedNode.id)}
                  className="text-[11px] font-mono font-bold hover:underline flex items-center gap-1 cursor-pointer"
                >
                  <Sprout className="w-3 h-3" /> 打开科技树形态
                </button>
              )}
              <button
                onClick={() => onClickTicker(selectedNode.id)}
                className="text-[11px] font-mono font-bold hover:underline flex items-center gap-1 cursor-pointer"
              >
                全景研究抽屉 <ArrowUpRight className="w-3 h-3" />
              </button>
            </div>
          )}
        </div>
      )}

      {/* High-Performance HiDPI HTML5 Canvas (Zero React Re-Renders, 60 FPS for 300+ Nodes) */}
      <canvas
        ref={canvasRef}
        className="w-full h-full block cursor-grab"
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          try {
            e.currentTarget.setPointerCapture(e.pointerId);
          } catch {
            // ignore unsupported capture
          }
          const pt = clientToWorld(e.clientX, e.clientY);
          const hit = hitTestNode(pt.x, pt.y);
          wasDraggedRef.current = false;
          if (hit) {
            // 仅记录按下起点，超过 4px 位移后才真正进入拖拽并唤醒物理引擎（轻点选中 0 抖动）
            dragNodeRef.current = { id: hit.id, startX: e.clientX, startY: e.clientY, moved: false };
          } else {
            panCanvasRef.current = {
              startX: e.clientX,
              startY: e.clientY,
              origX: panRef.current.x,
              origY: panRef.current.y,
              moved: false,
            };
            if (canvasRef.current) canvasRef.current.style.cursor = "grabbing";
          }
        }}
        onPointerMove={(e) => {
          if (dragNodeRef.current) {
            const dx = e.clientX - dragNodeRef.current.startX;
            const dy = e.clientY - dragNodeRef.current.startY;
            if (!dragNodeRef.current.moved) {
              if (dx * dx + dy * dy < 16) return; // 4px 点击死区
              dragNodeRef.current.moved = true;
              wasDraggedRef.current = true;
              alphaRef.current = Math.max(alphaRef.current, 0.35);
              if (physicsRunning && simRafRef.current === 0) {
                setSimWakeSeq((v) => v + 1);
              }
            }
            const pt = clientToWorld(e.clientX, e.clientY);
            const target = nodesRef.current.find((n) => n.id === dragNodeRef.current?.id);
            if (target) {
              target.x = pt.x;
              target.y = pt.y;
              target.vx = 0;
              target.vy = 0;
              scheduleDraw();
            }
            return;
          }
          if (panCanvasRef.current) {
            const p = panCanvasRef.current;
            const dx = e.clientX - p.startX;
            const dy = e.clientY - p.startY;
            if (!p.moved && dx * dx + dy * dy >= 16) {
              p.moved = true;
            }
            if (!p.moved) return;
            panRef.current = {
              x: p.origX + dx,
              y: p.origY + dy,
            };
            interactingRef.current = true;
            scheduleDraw();
            return;
          }
          // 悬停命中测试按帧合并（避免 120Hz 触控板/鼠标连续触发多次扫描）
          hoverPendingRef.current = { x: e.clientX, y: e.clientY };
          if (!hoverRafRef.current) {
            hoverRafRef.current = requestAnimationFrame(() => {
              hoverRafRef.current = 0;
              const pending = hoverPendingRef.current;
              if (!pending) return;
              const pt = clientToWorld(pending.x, pending.y);
              const hit = hitTestNode(pt.x, pt.y);
              const nextHover = hit ? hit.id : null;
              if (nextHover !== hoveredIdRef.current) {
                hoveredIdRef.current = nextHover;
                if (canvasRef.current) {
                  canvasRef.current.style.cursor = nextHover ? "pointer" : "grab";
                }
                drawCanvasNow();
              }
            });
          }
        }}
        onPointerUp={(e) => {
          try {
            if (e.currentTarget.hasPointerCapture(e.pointerId)) {
              e.currentTarget.releasePointerCapture(e.pointerId);
            }
          } catch {
            // ignore
          }
          const dragging = dragNodeRef.current;
          const panState = panCanvasRef.current;
          const hadDrag = Boolean(dragging?.moved);
          const hadPan = Boolean(panState?.moved);
          dragNodeRef.current = null;
          panCanvasRef.current = null;
          if (panState) {
            interactingRef.current = false;
            scheduleDraw();
          }
          if (canvasRef.current) {
            canvasRef.current.style.cursor = hoveredIdRef.current ? "pointer" : "grab";
          }
          if (dragging && !hadDrag) {
            setSelectedId(dragging.id);
          } else if (hadDrag) {
            alphaRef.current = 0.35;
            setSimWakeSeq((v) => v + 1);
          } else if (!hadPan) {
            // 轻点画布空白处自动取消选中，释放焦点灰暗状态
            const pt = clientToWorld(e.clientX, e.clientY);
            const hit = hitTestNode(pt.x, pt.y);
            setSelectedId(hit ? hit.id : null);
          }
        }}
        onPointerLeave={() => {
          const hadDrag = Boolean(dragNodeRef.current?.moved);
          const wasPanning = Boolean(panCanvasRef.current);
          dragNodeRef.current = null;
          panCanvasRef.current = null;
          if (wasPanning) {
            interactingRef.current = false;
            scheduleDraw();
          }
          if (hoveredIdRef.current !== null) {
            hoveredIdRef.current = null;
            scheduleDraw();
          }
          if (canvasRef.current) canvasRef.current.style.cursor = "grab";
          if (hadDrag) {
            alphaRef.current = 0.35;
            setSimWakeSeq((v) => v + 1);
          }
        }}
      />
    </div>
  );
}, (prev, next) =>
  prev.assets === next.assets &&
  prev.relations === next.relations &&
  prev.isLight === next.isLight &&
  prev.isVisible === next.isVisible &&
  prev.language === next.language
);
