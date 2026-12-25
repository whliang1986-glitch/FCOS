// Local-First FCOS Workspace Atomic Snapshot Utility
// Collects all non-secret `fcos_*` localStorage keys, mirrors atomically to
// %LOCALAPPDATA%\FCOS\workspace\fcos_workspace_snapshot.json via Rust Tauri command,
// and supports 1-click JSON export / import / restore.

export interface WorkspaceSnapshotBundle {
  schema_version: "1.0";
  exported_at_utc: string;
  key_count: number;
  keys: Record<string, string>;
}

export interface WorkspaceMirrorResult {
  ok: boolean;
  path?: string;
  bytes?: number;
  sha256?: string;
  saved_at?: string;
  error?: string;
}

const EXCLUDED_KEYS = new Set<string>([
  "fcos_encrypted_api_keys_v1",
  "fcos_aes_key_v1",
  "fcos_aes_credential_vault_v1",
  "fcos_device_seal_k1",
  // H-7 防快照劫持 API baseUrl、引擎路由与智能体系统提示词
  "fcos_data_sources_v1",
  "fcos_sub_api_url",
  "fcos_sub_api_model",
  "fcos_sub_cli_model",
  "fcos_active_sub_engine",
  "fcos_sub_custom_api_key_set",
  "fcos_multi_model_config_v1",
  "fcos_agent_playbook_v1",
  "fcos_custom_agents",
]);

function isSensitiveStorageKey(key: string): boolean {
  if (EXCLUDED_KEYS.has(key)) return true;
  const low = key.toLowerCase();
  return (
    low.includes("_vault_") ||
    low.includes("_seal_") ||
    low.includes("api_key") ||
    low.includes("aes_key") ||
    low.includes("secret") ||
    low.includes("token")
  );
}

function getTauriInvoke():
  | ((cmd: string, args?: Record<string, unknown>) => Promise<unknown>)
  | null {
  const w = window as unknown as {
    __TAURI_INTERNALS__?: {
      invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
    };
  };
  return typeof w.__TAURI_INTERNALS__?.invoke === "function"
    ? w.__TAURI_INTERNALS__.invoke
    : null;
}

export function buildWorkspaceSnapshotBundle(): WorkspaceSnapshotBundle {
  const keys: Record<string, string> = {};
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith("fcos_") || isSensitiveStorageKey(k)) continue;
      const val = localStorage.getItem(k);
      if (val !== null) keys[k] = val;
    }
  } catch {
    // ignore storage read error
  }
  return {
    schema_version: "1.0",
    exported_at_utc: new Date().toISOString(),
    key_count: Object.keys(keys).length,
    keys,
  };
}

export async function mirrorWorkspaceSnapshotToDisk(): Promise<WorkspaceMirrorResult> {
  const invoke = getTauriInvoke();
  const bundle = buildWorkspaceSnapshotBundle();
  const payload = JSON.stringify(bundle);
  if (!invoke) {
    return { ok: false, error: "仅桌面端（Tauri）支持本地磁盘原子备份" };
  }
  try {
    const res = (await invoke("workspace_save_snapshot", {
      snapshotJson: payload,
    })) as { ok: boolean; path: string; bytes: number; sha256: string; saved_at: string };
    return {
      ok: Boolean(res?.ok),
      path: res?.path,
      bytes: res?.bytes,
      sha256: res?.sha256,
      saved_at: res?.saved_at,
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function loadDiskWorkspaceSnapshot(): Promise<{
  ok: boolean;
  bundle?: WorkspaceSnapshotBundle;
  path?: string;
  error?: string;
}> {
  const invoke = getTauriInvoke();
  if (!invoke) {
    return { ok: false, error: "仅桌面端（Tauri）支持读取本地磁盘快照" };
  }
  try {
    const res = (await invoke("workspace_load_snapshot")) as {
      ok: boolean;
      path: string;
      sha256: string;
      content: string;
    } | null;
    if (!res || !res.content) {
      return { ok: false, error: "本地尚未生成工作区快照文件" };
    }
    const parsed = JSON.parse(res.content) as WorkspaceSnapshotBundle;
    if (!parsed || parsed.keys === null || typeof parsed.keys !== "object" || Array.isArray(parsed.keys)) {
      return { ok: false, error: "快照文件格式无效" };
    }
    return { ok: true, bundle: parsed, path: res.path };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function applyWorkspaceSnapshotBundle(bundle: WorkspaceSnapshotBundle): number {
  const incoming =
    bundle?.keys && typeof bundle.keys === "object" && !Array.isArray(bundle.keys)
      ? bundle.keys
      : {};
  const validKeys = new Set<string>();
  for (const [k, v] of Object.entries(incoming)) {
    if (k.startsWith("fcos_") && !isSensitiveStorageKey(k) && typeof v === "string") {
      validKeys.add(k);
    }
  }
  // Remove stale non-sensitive fcos_* keys that are absent from the restored snapshot
  try {
    const existing: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (k && k.startsWith("fcos_") && !isSensitiveStorageKey(k) && !validKeys.has(k)) {
        existing.push(k);
      }
    }
    for (const k of existing) {
      localStorage.removeItem(k);
    }
  } catch {
    // ignore storage removal errors
  }
  let restored = 0;
  for (const k of validKeys) {
    try {
      localStorage.setItem(k, incoming[k]);
      restored += 1;
    } catch {
      // ignore quota error on individual key
    }
  }
  return restored;
}

export function downloadWorkspaceSnapshotFile(): WorkspaceSnapshotBundle {
  const bundle = buildWorkspaceSnapshotBundle();
  const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  const stamp = new Date().toISOString().slice(0, 10);
  a.href = url;
  a.download = `fcos-workspace-snapshot-${stamp}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
  return bundle;
}
