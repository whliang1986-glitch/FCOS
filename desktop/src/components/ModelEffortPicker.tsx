import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, ChevronRight, Info, RefreshCw, Sparkles } from "lucide-react";
import type { CliModelOption } from "../utils/cliStatus";
import type { SubscriptionEngineId, ThinkingEffort } from "../utils/llmDispatcher";

export const EFFORT_LABELS: Record<ThinkingEffort, { en: string; zh: string }> = {
  low: { en: "Low", zh: "Low" },
  medium: { en: "Medium", zh: "Medium" },
  high: { en: "High", zh: "High" },
  xhigh: { en: "Extra High", zh: "Extra High" },
};

const EFFORT_ORDER: readonly ThinkingEffort[] = ["low", "medium", "high", "xhigh"];

interface FamilyVariant {
  effort?: ThinkingEffort;
  variantLabel: string;
  modelId: string;
}

interface ModelFamilyGroup {
  key: string;
  name: string;
  brand: "gemini" | "claude" | "openai" | "orch" | "auto" | "other";
  isNew?: boolean;
  variants: FamilyVariant[];
  supportsEffortMenu: boolean;
}

function detectBrand(id: string, label: string, engine: SubscriptionEngineId): ModelFamilyGroup["brand"] {
  const low = `${id} ${label}`.toLowerCase();
  if (id === "auto") return "auto";
  if (low.includes("orchestrator")) return "orch";
  if (low.includes("claude") || low.includes("sonnet") || low.includes("opus") || low.includes("haiku") || engine === "claude") {
    return "claude";
  }
  if (low.includes("gemini")) return "gemini";
  if (low.includes("gpt") || low.includes("codex") || low.includes("o3") || low.includes("o4") || engine === "codex") {
    return "openai";
  }
  return "other";
}

function parseAgyFamilyAndEffort(opt: CliModelOption): {
  familyKey: string;
  familyName: string;
  effort?: ThinkingEffort;
  variantLabel: string;
} | null {
  const id = opt.id.trim();
  const label = opt.label.trim();
  // 1) Match effort suffix in id: *-low | *-medium | *-high | *-xhigh
  const idMatch = id.match(/^(.+?)-(low|medium|high|xhigh)$/i);
  if (idMatch) {
    const baseKey = idMatch[1].toLowerCase();
    const eff = idMatch[2].toLowerCase() as ThinkingEffort;
    const cleanName = label
      .replace(/\s*[（(]\s*(Low|Medium|High|XHigh|Extra High)\s*[）)]\s*$/i, "")
      .replace(/^Gemini\s+4\s+/i, "Gemini ")
      .trim();
    return {
      familyKey: baseKey,
      familyName: cleanName || baseKey,
      effort: eff,
      variantLabel: EFFORT_LABELS[eff].en,
    };
  }
  // 2) Match label suffix like "Gemini Neon (High)" or "Orchestrator (Neon)"
  const lblEff = label.match(/^(.+?)\s*[（(]\s*(Low|Medium|High|XHigh|Extra High)\s*[）)]\s*$/i);
  if (lblEff) {
    const rawEff = lblEff[2].toLowerCase();
    const eff: ThinkingEffort = rawEff === "extra high" || rawEff === "xhigh" ? "xhigh" : (rawEff as ThinkingEffort);
    const cleanName = lblEff[1].replace(/^Gemini\s+4\s+/i, "Gemini ").trim();
    return {
      familyKey: cleanName.toLowerCase(),
      familyName: cleanName,
      effort: eff,
      variantLabel: EFFORT_LABELS[eff].en,
    };
  }
  // 3) Orchestrator variants grouped under Orchestrator
  if (/orchestrator/i.test(id) || /orchestrator/i.test(label)) {
    const sub = label.replace(/^Orchestrator\s*[（(]?/i, "").replace(/[）)]$/, "").trim() || id;
    return {
      familyKey: "orchestrator",
      familyName: "Orchestrator",
      variantLabel: sub,
    };
  }
  return null;
}

function buildFamilyGroups(
  engine: SubscriptionEngineId,
  options: CliModelOption[]
): ModelFamilyGroup[] {
  const groups: ModelFamilyGroup[] = [];
  const byKey = new Map<string, ModelFamilyGroup>();

  for (const opt of options) {
    if (opt.id === "auto") continue;
    if (engine === "agy") {
      const parsed = parseAgyFamilyAndEffort(opt);
      if (parsed) {
        let grp = byKey.get(parsed.familyKey);
        if (!grp) {
          const brand = detectBrand(opt.id, opt.label, engine);
          const isNew =
            parsed.familyKey.includes("neon") ||
            parsed.familyKey.includes("helium") ||
            parsed.familyKey === "orchestrator";
          grp = {
            key: parsed.familyKey,
            name: parsed.familyName,
            brand,
            isNew,
            variants: [],
            supportsEffortMenu: true,
          };
          byKey.set(parsed.familyKey, grp);
          groups.push(grp);
        }
        if (!grp.variants.some((v) => v.modelId === opt.id)) {
          grp.variants.push({
            effort: parsed.effort,
            variantLabel: parsed.variantLabel,
            modelId: opt.id,
          });
        }
        continue;
      }
    }

    // Claude / Codex / non-suffixed models: each model gets a clean Thinking Effort submenu
    const effortsForEngine: readonly ThinkingEffort[] =
      engine === "claude" ? ["low", "medium", "high"] : ["low", "medium", "high", "xhigh"];
    const brand = detectBrand(opt.id, opt.label, engine);
    const key = opt.id.toLowerCase();
    if (!byKey.has(key)) {
      const grp: ModelFamilyGroup = {
        key,
        name: opt.label,
        brand,
        isNew: /5\.4|4\.6|neon|helium/i.test(opt.id),
        supportsEffortMenu: engine === "claude" || engine === "codex",
        variants:
          engine === "claude" || engine === "codex"
            ? effortsForEngine.map((eff) => ({
                effort: eff,
                variantLabel: EFFORT_LABELS[eff].en,
                modelId: opt.id,
              }))
            : [{ variantLabel: opt.label, modelId: opt.id }],
      };
      byKey.set(key, grp);
      groups.push(grp);
    }
  }

  for (const g of groups) {
    if (g.variants.every((v) => v.effort)) {
      g.variants.sort(
        (a, b) =>
          EFFORT_ORDER.indexOf(a.effort ?? "medium") - EFFORT_ORDER.indexOf(b.effort ?? "medium")
      );
    }
  }
  return groups;
}

function BrandGlyph({ brand }: { brand: ModelFamilyGroup["brand"] }) {
  if (brand === "gemini") {
    return (
      <span className="inline-flex items-center justify-center w-4 h-4 shrink-0 text-[13px] leading-none bg-gradient-to-tr from-blue-500 via-sky-400 to-amber-400 bg-clip-text text-transparent font-bold">
        ✦
      </span>
    );
  }
  if (brand === "claude") {
    return (
      <span className="inline-flex items-center justify-center w-4 h-4 shrink-0 text-[13px] leading-none text-[#D97757] font-bold">
        ✳
      </span>
    );
  }
  if (brand === "openai") {
    return (
      <span className="inline-flex items-center justify-center w-4 h-4 shrink-0 text-[12px] leading-none text-emerald-500 font-bold">
        ◎
      </span>
    );
  }
  if (brand === "orch") {
    return <span className="inline-flex items-center justify-center w-4 h-4 shrink-0 text-[11px] opacity-60">◇</span>;
  }
  return <Sparkles className="w-3.5 h-3.5 shrink-0 text-cyan-400" />;
}

export interface ModelEffortPickerProps {
  engine: SubscriptionEngineId;
  model: string;
  effort?: ThinkingEffort;
  options: CliModelOption[];
  compact?: boolean;
  dropUp?: boolean;
  onSelect: (modelId: string, effort?: ThinkingEffort) => void;
  onRefreshModels?: () => void;
  onCustomModel?: () => void;
}

export function ModelEffortPicker({
  engine,
  model,
  effort = "medium",
  options,
  compact = false,
  dropUp = false,
  onSelect,
  onRefreshModels,
  onCustomModel,
}: ModelEffortPickerProps) {
  const [open, setOpen] = useState(false);
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const [menuPos, setMenuPos] = useState<{
    top: number;
    left: number;
    subLeft: boolean;
    subTop: number;
    narrowViewport: boolean;
  }>({
    top: 0,
    left: 0,
    subLeft: false,
    subTop: 0,
    narrowViewport: false,
  });
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const subMenuRef = useRef<HTMLDivElement | null>(null);

  const groups = useMemo(() => buildFamilyGroups(engine, options), [engine, options]);

  // Identify active group & active effort/variant
  const activeMatch = useMemo(() => {
    if (!model || model === "auto") {
      return { group: null as ModelFamilyGroup | null, variant: null as FamilyVariant | null };
    }
    for (const g of groups) {
      for (const v of g.variants) {
        if (engine === "agy") {
          if (v.modelId === model) return { group: g, variant: v };
        } else if (v.modelId === model && (!v.effort || v.effort === effort)) {
          return { group: g, variant: v };
        }
      }
      const fallbackVar = g.variants.find((v) => v.modelId === model);
      if (fallbackVar) return { group: g, variant: fallbackVar };
    }
    return { group: null, variant: null };
  }, [groups, model, effort, engine]);

  const activeGroupKey = hoveredKey ?? activeMatch.group?.key ?? groups[0]?.key ?? null;
  const activeSubGroup = groups.find((g) => g.key === activeGroupKey) ?? null;

  const updateMenuPosition = useCallback(() => {
    if (!triggerRef.current) return;
    const tr = triggerRef.current.getBoundingClientRect();
    const menuW = 272;
    const subW = 192;
    const estH = menuRef.current?.offsetHeight || Math.min(390, 96 + groups.length * 36);
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 8;

    let left = tr.left;
    if (left + menuW > vw - margin) {
      left = Math.max(margin, vw - menuW - margin);
    }
    if (left < margin) left = margin;

    let top = dropUp ? tr.top - estH - 6 : tr.bottom + 6;
    if (!dropUp && top + estH > vh - margin) {
      top = Math.max(margin, tr.top - estH - 6);
    } else if (dropUp && top < margin) {
      top = Math.min(vh - estH - margin, tr.bottom + 6);
    }
    top = Math.max(margin, Math.min(top, Math.max(margin, vh - estH - margin)));

    const narrowViewport = vw < menuW + subW + 24;
    const subLeft = !narrowViewport && left + menuW + 6 + subW > vw - margin && left - 6 - subW >= margin;
    const subTop = Math.max(margin, Math.min(top + 32, Math.max(margin, vh - 210)));
    setMenuPos({ top, left, subLeft, subTop, narrowViewport });
  }, [dropUp, groups.length]);

  useLayoutEffect(() => {
    if (!open) return;
    updateMenuPosition();
  }, [open, updateMenuPosition]);

  useEffect(() => {
    if (!open) return;
    const onDocDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        rootRef.current?.contains(target) ||
        menuRef.current?.contains(target) ||
        subMenuRef.current?.contains(target)
      ) {
        return;
      }
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    const onResizeOrScroll = (e: Event) => {
      const target = e.target as Node | null;
      if (target && (menuRef.current?.contains(target) || subMenuRef.current?.contains(target))) {
        return;
      }
      updateMenuPosition();
    };
    window.addEventListener("mousedown", onDocDown);
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", onResizeOrScroll);
    window.addEventListener("scroll", onResizeOrScroll, true);
    return () => {
      window.removeEventListener("mousedown", onDocDown);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onResizeOrScroll);
      window.removeEventListener("scroll", onResizeOrScroll, true);
    };
  }, [open, updateMenuPosition]);

  const triggerLabel = useMemo(() => {
    if (!model || model === "auto") return "订阅默认 (自动)";
    if (activeMatch.group) {
      const effText = activeMatch.variant?.variantLabel;
      return effText ? `${activeMatch.group.name} · ${effText}` : activeMatch.group.name;
    }
    const rawOpt = options.find((o) => o.id === model);
    return rawOpt?.label || model;
  }, [model, activeMatch, options]);

  const triggerBrand: ModelFamilyGroup["brand"] =
    activeMatch.group?.brand ?? detectBrand(model, triggerLabel, engine);

  return (
    <div ref={rootRef} className={compact ? "relative block w-full min-w-0 overflow-hidden" : "relative inline-block max-w-full"}>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => {
          setOpen((v) => !v);
          setHoveredKey(activeMatch.group?.key ?? null);
        }}
        className={
          compact
            ? "w-full min-w-0 max-w-full overflow-hidden px-2 py-1 rounded bg-[#0A1625] border border-slate-700 text-[10px] font-mono text-[#00E5A8] flex items-center justify-between gap-1 hover:border-cyan-400/70 transition cursor-pointer"
            : "px-2.5 py-1 rounded-lg bg-[#050B14] border border-slate-300 dark:border-slate-700 text-[11px] font-mono flex items-center gap-1.5 hover:border-cyan-400/70 transition cursor-pointer max-w-[260px]"
        }
        title="点击切换模型与思考强度 (Thinking effort)"
      >
        <span className="flex items-center gap-1.5 min-w-0 truncate">
          <BrandGlyph brand={triggerBrand} />
          <span className="truncate font-medium">{triggerLabel}</span>
        </span>
        <ChevronDown className="w-3 h-3 opacity-65 shrink-0" />
      </button>

      {open &&
        typeof document !== "undefined" &&
        createPortal(
          <>
            <div
              ref={menuRef}
              style={{
                position: "fixed",
                top: menuPos.top,
                left: menuPos.left,
                width: 272,
                zIndex: 9998,
                backgroundColor: "var(--bg-elevated)",
                color: "var(--text-primary)",
                borderColor: "var(--border-subtle)",
              }}
              className="rounded-xl border shadow-2xl py-1.5 select-none"
            >
              {/* Header: Model + Refresh */}
              <div className="flex items-center justify-between px-3 py-1.5 border-b border-slate-200/80 dark:border-slate-800">
                <span className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                  Model · 模型选择
                </span>
                {onRefreshModels && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onRefreshModels();
                    }}
                    className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-500 dark:text-slate-400 cursor-pointer"
                    title="刷新 CLI 可用模型列表"
                  >
                    <RefreshCw className="w-3 h-3" />
                  </button>
                )}
              </div>

              {/* Model Family Rows */}
              <div className="py-1 max-h-[300px] overflow-y-auto">
                {groups.map((grp) => {
                  const isSelectedGroup = activeMatch.group?.key === grp.key;
                  const isHovered = activeGroupKey === grp.key;
                  const defaultEffLabel = isSelectedGroup
                    ? activeMatch.variant?.variantLabel
                    : grp.variants.find((v) => v.effort === "medium")?.variantLabel ??
                      grp.variants[0]?.variantLabel;

                  return (
                    <div
                      key={grp.key}
                      onMouseEnter={() => setHoveredKey(grp.key)}
                      onClick={() => {
                        if (grp.supportsEffortMenu && grp.variants.length > 1) {
                          setHoveredKey(grp.key);
                        } else {
                          const first = grp.variants[0];
                          if (first) {
                            onSelect(first.modelId, first.effort ?? effort);
                            setOpen(false);
                          }
                        }
                      }}
                      className={`mx-1.5 px-2.5 py-2 rounded-lg flex items-center justify-between gap-2 text-xs cursor-pointer transition ${
                        isHovered
                          ? "bg-slate-100 dark:bg-slate-800/90"
                          : isSelectedGroup
                          ? "bg-cyan-50/70 dark:bg-cyan-950/35"
                          : "hover:bg-slate-50 dark:hover:bg-slate-800/50"
                      }`}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <BrandGlyph brand={grp.brand} />
                        <span className={`truncate ${isSelectedGroup ? "font-semibold" : "font-medium"}`}>
                          {grp.name}
                        </span>
                        {defaultEffLabel && grp.supportsEffortMenu && (
                          <span className="text-[11px] text-slate-400 dark:text-slate-400 shrink-0">
                            {defaultEffLabel}
                          </span>
                        )}
                        {grp.isNew && (
                          <span className="px-1.5 py-0.5 rounded-full bg-slate-200/80 dark:bg-slate-700/80 text-[9px] font-semibold text-slate-600 dark:text-slate-300 shrink-0">
                            New
                          </span>
                        )}
                      </div>
                      {grp.supportsEffortMenu && grp.variants.length > 1 ? (
                        <ChevronRight className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                      ) : isSelectedGroup ? (
                        <Check className="w-3.5 h-3.5 text-cyan-500 shrink-0" />
                      ) : null}
                    </div>
                  );
                })}
                {/* 窄视口（<486px）内联展开思考强度，杜绝二级浮层遮挡主菜单 */}
                {menuPos.narrowViewport &&
                  activeSubGroup &&
                  activeSubGroup.supportsEffortMenu &&
                  activeSubGroup.variants.length > 1 && (
                    <div className="mx-2 mt-1 mb-1 rounded-lg border border-slate-300/60 dark:border-slate-700/80 p-1.5 space-y-1">
                      <div className="text-[10px] font-semibold text-slate-500 dark:text-slate-400 px-1">
                        {activeSubGroup.name} · {activeSubGroup.key === "orchestrator" ? "Variant" : "Thinking effort"}
                      </div>
                      <div className="flex flex-wrap gap-1">
                        {activeSubGroup.variants.map((v) => {
                          const isActiveVariant =
                            engine === "agy"
                              ? model === v.modelId
                              : model === v.modelId && (!v.effort || effort === v.effort);
                          return (
                            <button
                              key={`inline-${v.modelId}-${v.effort ?? v.variantLabel}`}
                              type="button"
                              onClick={() => {
                                onSelect(v.modelId, v.effort ?? effort);
                                setOpen(false);
                              }}
                              className={`px-2 py-1 rounded text-[11px] cursor-pointer transition ${
                                isActiveVariant
                                  ? "bg-cyan-500/20 text-cyan-600 dark:text-cyan-300 font-semibold border border-cyan-500/40"
                                  : "bg-slate-200/60 dark:bg-slate-800/70 hover:bg-slate-300/60 dark:hover:bg-slate-700"
                              }`}
                            >
                              {v.variantLabel}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}
              </div>

              {/* Footer actions */}
              <div className="border-t border-slate-200/80 dark:border-slate-800 pt-1 mt-0.5 px-1.5 space-y-0.5">
                <button
                  type="button"
                  onClick={() => {
                    onSelect("auto", effort);
                    setOpen(false);
                  }}
                  className={`w-full px-2.5 py-1.5 rounded-lg flex items-center justify-between text-[11px] cursor-pointer transition ${
                    model === "auto"
                      ? "bg-cyan-50 dark:bg-cyan-950/40 text-cyan-700 dark:text-cyan-300 font-semibold"
                      : "text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
                  }`}
                >
                  <span>订阅默认模型（自动）</span>
                  {model === "auto" && <Check className="w-3.5 h-3.5 text-cyan-500" />}
                </button>
                {onCustomModel && (
                  <button
                    type="button"
                    onClick={() => {
                      setOpen(false);
                      onCustomModel();
                    }}
                    className="w-full px-2.5 py-1.5 rounded-lg text-left text-[11px] text-slate-500 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                  >
                    ✎ 手动输入其他模型编号...
                  </button>
                )}
              </div>
            </div>

            {/* Cascading Floating Submenu: Thinking effort (独立 Portal 置顶，窄屏自动切为内联展开) */}
            {!menuPos.narrowViewport &&
              activeSubGroup &&
              activeSubGroup.supportsEffortMenu &&
              activeSubGroup.variants.length > 1 && (
              <div
                ref={subMenuRef}
                style={{
                  position: "fixed",
                  top: menuPos.subTop,
                  left: menuPos.subLeft ? Math.max(8, menuPos.left - 192 - 6) : Math.min(window.innerWidth - 198, menuPos.left + 272 + 6),
                  width: 192,
                  zIndex: 9999,
                  backgroundColor: "var(--bg-elevated)",
                  color: "var(--text-primary)",
                  borderColor: "var(--border-subtle)",
                }}
                className="rounded-xl border shadow-2xl py-1.5 select-none"
              >
                <div className="flex items-center justify-between px-3 py-1.5 border-b border-slate-200/80 dark:border-slate-800">
                  <span className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                    {activeSubGroup.key === "orchestrator" ? "Variant" : "Thinking effort"}
                  </span>
                  <span
                    title="调节模型思考深度：Low 更快响应，High / Extra High 适合复杂研判"
                    className="text-slate-400"
                  >
                    <Info className="w-3 h-3" />
                  </span>
                </div>
                <div className="py-1 px-1.5 space-y-0.5">
                  {activeSubGroup.variants.map((v) => {
                    const isActiveVariant =
                      engine === "agy"
                        ? model === v.modelId
                        : model === v.modelId && (!v.effort || effort === v.effort);
                    return (
                      <button
                        key={`${v.modelId}-${v.effort ?? v.variantLabel}`}
                        type="button"
                        onClick={() => {
                          onSelect(v.modelId, v.effort ?? effort);
                          setOpen(false);
                        }}
                        className={`w-full px-2.5 py-1.5 rounded-lg flex items-center justify-between text-xs cursor-pointer transition ${
                          isActiveVariant
                            ? "bg-slate-100 dark:bg-slate-800 font-semibold text-slate-900 dark:text-white"
                            : "hover:bg-slate-50 dark:hover:bg-slate-800/60 text-slate-700 dark:text-slate-200"
                        }`}
                      >
                        <span>{v.variantLabel}</span>
                        {isActiveVariant && <Check className="w-3.5 h-3.5 text-slate-800 dark:text-cyan-400" />}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </>,
          document.body
        )}
    </div>
  );
}
