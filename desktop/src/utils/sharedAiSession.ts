/**
 * Unified Shared AI Thread Bus across FCOS desktop surfaces
 * (AI Cockpit & Global Copilot Drawer).
 * Keeps recent cross-entry conversation synchronized silently in the background.
 */

export interface SharedAiTurn {
  id: string;
  source: "cockpit" | "copilot";
  role: "user" | "assistant";
  via?: string;
  text: string;
  actions?: string[];
  time: string;
  ts: number;
}

const SHARED_THREAD_KEY = "fcos_shared_ai_thread_v1";
const SYNC_EVENT = "fcos-shared-ai-sync";

export function loadSharedAiThread(limit = 30): SharedAiTurn[] {
  try {
    const raw = localStorage.getItem(SHARED_THREAD_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as SharedAiTurn[];
    if (!Array.isArray(parsed)) return [];
    return parsed.slice(-limit);
  } catch {
    return [];
  }
}

export function appendSharedAiTurn(
  turn: Omit<SharedAiTurn, "ts" | "id" | "time"> & { id?: string; time?: string }
): void {
  try {
    const now = Date.now();
    const resolved: SharedAiTurn = {
      ...turn,
      id: turn.id ?? `sat-${now}-${Math.random().toString(36).slice(2, 6)}`,
      time: turn.time ?? new Date(now).toTimeString().slice(0, 8),
      ts: now,
    };
    const prev = loadSharedAiThread(60);
    if (prev.some((x) => x.id === resolved.id)) return;
    const next: SharedAiTurn[] = [...prev, resolved].slice(-60);
    localStorage.setItem(SHARED_THREAD_KEY, JSON.stringify(next));
    window.dispatchEvent(new CustomEvent(SYNC_EVENT, { detail: resolved }));
    // 异步镜像到统一内嵌数据目录 %LOCALAPPDATA%\FCOS-Data\ai_terminal\conversations.jsonl（突破 60 条 localStorage 上限）
    const inv = (
      window as unknown as {
        __TAURI_INTERNALS__?: {
          invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
        };
      }
    ).__TAURI_INTERNALS__?.invoke;
    if (typeof inv === "function") {
      void inv("ai_log_append_turn", {
        turn: {
          turn_id: resolved.id,
          session_id: "desktop_unified",
          source: resolved.source,
          role: resolved.role,
          engine: resolved.via ?? "",
          content: resolved.text,
          actions: resolved.actions ?? [],
          created_at_utc: new Date(resolved.ts).toISOString(),
        },
      }).catch(() => {});
    }
  } catch {
    // ignore storage quota errors
  }
}

export function clearSharedAiThread(): void {
  try {
    localStorage.removeItem(SHARED_THREAD_KEY);
    window.dispatchEvent(new CustomEvent(SYNC_EVENT, { detail: { cleared: true } }));
  } catch {
    // ignore
  }
}

export function mergeRehydratedAiTurns(turns: SharedAiTurn[]): number {
  if (!Array.isArray(turns) || turns.length === 0) return 0;
  try {
    const prev = loadSharedAiThread(60);
    const byId = new Map<string, SharedAiTurn>();
    for (const item of prev) byId.set(item.id, item);
    let added = 0;
    for (const item of turns) {
      if (!item.id || byId.has(item.id)) continue;
      byId.set(item.id, item);
      added += 1;
    }
    if (added === 0) return 0;
    const merged = Array.from(byId.values())
      .sort((a, b) => a.ts - b.ts)
      .slice(-60);
    localStorage.setItem(SHARED_THREAD_KEY, JSON.stringify(merged));
    window.dispatchEvent(new CustomEvent(SYNC_EVENT, { detail: { rehydrated: added } }));
    return added;
  } catch {
    return 0;
  }
}

export function buildSharedRecentContext(maxTurns = 4): string {
  const recent = loadSharedAiThread(maxTurns);
  if (recent.length === 0) return "";
  const lines = recent.map(
    (t) =>
      `[${t.time}][${t.source}/${t.role === "user" ? "用户" : t.via || "AI"}] ${t.text
        .replace(/\s+/g, " ")
        .slice(0, 140)}`
  );
  return `\n[跨入口近期统一对话上下文]\n${lines.join("\n")}`;
}

export function subscribeSharedAiThread(cb: () => void): () => void {
  window.addEventListener(SYNC_EVENT, cb);
  return () => window.removeEventListener(SYNC_EVENT, cb);
}
