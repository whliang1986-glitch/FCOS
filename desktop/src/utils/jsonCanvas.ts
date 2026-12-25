/**
 * JSON Canvas 1.0（Obsidian 官方开放标准，MIT 规范）零依赖导出器。
 * 规范参考：https://jsoncanvas.org/spec/1.0/
 */
import { GraphRelationItem, UniverseAsset } from "../data/fcosData";

export interface JsonCanvasTextNode {
  id: string;
  type: "text";
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  color?: string;
}

export interface JsonCanvasEdge {
  id: string;
  fromNode: string;
  toNode: string;
  fromSide?: "top" | "right" | "bottom" | "left";
  toSide?: "top" | "right" | "bottom" | "left";
  toEnd?: "none" | "arrow";
  color?: string;
  label?: string;
}

export interface JsonCanvasDocument {
  nodes: JsonCanvasTextNode[];
  edges: JsonCanvasEdge[];
}

/** 将 FCOS SCIIE 产业链关系图序列化为标准 JSON Canvas 1.0 文档。 */
export function buildSciieJsonCanvas(
  relations: GraphRelationItem[],
  assets: UniverseAsset[]
): JsonCanvasDocument {
  const assetMap = new Map(assets.map((a) => [a.ticker.toUpperCase(), a]));
  const tickers = Array.from(
    new Set(
      relations
        .flatMap((r) => [r.source_ticker.toUpperCase(), r.target_ticker.toUpperCase()])
        .filter(Boolean)
    )
  );

  // 按层级入度/出度做简洁拓扑排布，确保在 Obsidian Canvas 中打开即美观可读
  const inDeg = new Map<string, number>();
  const outDeg = new Map<string, number>();
  for (const t of tickers) {
    inDeg.set(t, 0);
    outDeg.set(t, 0);
  }
  for (const r of relations) {
    const s = r.source_ticker.toUpperCase();
    const d = r.target_ticker.toUpperCase();
    outDeg.set(s, (outDeg.get(s) ?? 0) + 1);
    inDeg.set(d, (inDeg.get(d) ?? 0) + 1);
  }

  const colBuckets: Record<number, string[]> = { 0: [], 1: [], 2: [] };
  for (const t of tickers) {
    const i = inDeg.get(t) ?? 0;
    const o = outDeg.get(t) ?? 0;
    const col = i === 0 ? 0 : o === 0 ? 2 : 1;
    colBuckets[col].push(t);
  }

  const nodes: JsonCanvasTextNode[] = [];
  const nodeIdByTicker = new Map<string, string>();
  for (const col of [0, 1, 2] as const) {
    const list = colBuckets[col];
    list.forEach((tk, idx) => {
      const id = `fcos-node-${tk.toLowerCase()}`;
      nodeIdByTicker.set(tk, id);
      const meta = assetMap.get(tk);
      const lines = [
        `### [[${tk}]]${meta?.issuer ? ` · ${meta.issuer}` : ""}`,
        meta?.group ? `- 分组：${meta.group}` : null,
        meta?.tier ? `- 层级：${meta.tier}` : null,
        `- 关系：上游 ${inDeg.get(tk) ?? 0} · 下游 ${outDeg.get(tk) ?? 0}`,
      ].filter(Boolean);
      nodes.push({
        id,
        type: "text",
        text: lines.join("\n"),
        x: col * 360,
        y: idx * 170,
        width: 260,
        height: 128,
        color: col === 0 ? "5" : col === 1 ? "4" : "6", // Cyan / Green / Purple
      });
    });
  }

  const edges: JsonCanvasEdge[] = relations
    .filter(
      (r) =>
        nodeIdByTicker.has(r.source_ticker.toUpperCase()) &&
        nodeIdByTicker.has(r.target_ticker.toUpperCase())
    )
    .map((r) => ({
      id: `fcos-edge-${r.id}`,
      fromNode: nodeIdByTicker.get(r.source_ticker.toUpperCase())!,
      toNode: nodeIdByTicker.get(r.target_ticker.toUpperCase())!,
      fromSide: "right",
      toSide: "left",
      toEnd: "arrow",
      color: r.status === "active" ? "4" : r.status === "pending_review" ? "3" : "1",
      label: `${r.relation_type}${r.evidence_tier ? ` [${r.evidence_tier}]` : ""}`,
    }));

  return { nodes, edges };
}

export function downloadSciieJsonCanvas(
  relations: GraphRelationItem[],
  assets: UniverseAsset[]
): number {
  const doc = buildSciieJsonCanvas(relations, assets);
  const blob = new Blob([JSON.stringify(doc, null, 2)], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `FCOS-SCIIE-${new Date().toISOString().slice(0, 10)}.canvas`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  return doc.nodes.length;
}
