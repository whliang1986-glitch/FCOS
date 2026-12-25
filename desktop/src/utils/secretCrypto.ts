/**
 * Unified Dedicated Credential Vault + Ephemeral Browser Preview AES-GCM Utility.
 * - Inside Tauri desktop app: seals API keys directly into Windows DPAPI CurrentUser Vault
 *   (%LOCALAPPDATA%\FCOS\secrets\fcos_credentials.dpapi.json).
 * - In non-Tauri browser preview: uses an ephemeral in-memory WebCrypto AES-GCM key
 *   (never stores raw AES key in localStorage alongside ciphertext, and never falls back to weak XOR).
 */

const LEGACY_DEVICE_KEY_STORAGE = "fcos_device_seal_k1";
const BROWSER_VAULT_STORAGE = "fcos_aes_credential_vault_v1";
const ENC_PREFIX = "enc:gcm:v1:";

let ephemeralAesKeyPromise: Promise<CryptoKey | null> | null = null;

export interface VaultStatusInfo {
  ok?: boolean;
  backend: string;
  vaultPath: string;
  count: number;
  isNativeDpapi: boolean;
}

interface TauriVaultResponse {
  ok: boolean;
  secret: string;
  vault_backend: string;
  vault_path: string;
  count: number;
}

function getTauriInvoker():
  | ((cmd: string, args?: Record<string, unknown>) => Promise<TauriVaultResponse>)
  | null {
  const w = window as unknown as {
    __TAURI_INTERNALS__?: {
      invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<TauriVaultResponse>;
    };
  };
  return w.__TAURI_INTERNALS__?.invoke ?? null;
}

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

function fromBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function purgeLegacyBrowserKey(): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(LEGACY_DEVICE_KEY_STORAGE);
    }
  } catch {
    // ignore
  }
}

async function importAesKey(): Promise<CryptoKey | null> {
  purgeLegacyBrowserKey();
  if (typeof crypto === "undefined" || !crypto.subtle || !crypto.getRandomValues) {
    return null;
  }
  if (!ephemeralAesKeyPromise) {
    ephemeralAesKeyPromise = crypto.subtle
      .generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"])
      .catch(() => null);
  }
  return ephemeralAesKeyPromise;
}

export async function encryptSecret(plaintext: string): Promise<string> {
  const trimmed = plaintext.trim();
  if (!trimmed) return "";

  const key = await importAesKey();
  if (!key) {
    // 严格 Fail-Closed：不支持 WebCrypto AES-GCM 时绝不退化为弱 XOR 混淆或明文存储
    return "";
  }
  try {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encoded = new TextEncoder().encode(trimmed);
    const cipherBuf = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      key,
      encoded
    );
    return `${ENC_PREFIX}${toBase64(iv)}.${toBase64(new Uint8Array(cipherBuf))}`;
  } catch {
    return "";
  }
}

export async function decryptSecret(stored: string): Promise<string> {
  if (!stored) return "";
  if (stored.startsWith(ENC_PREFIX)) {
    const body = stored.slice(ENC_PREFIX.length);
    const [ivB64, ctB64] = body.split(".");
    if (!ivB64 || !ctB64) return "";
    const key = await importAesKey();
    if (!key) return "";
    try {
      const ivRaw = fromBase64(ivB64);
      const iv = new Uint8Array(ivRaw.length);
      iv.set(ivRaw);
      const ctRaw = fromBase64(ctB64);
      const ct = new Uint8Array(ctRaw.length);
      ct.set(ctRaw);
      const plainBuf = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv },
        key,
        ct
      );
      return new TextDecoder().decode(plainBuf);
    } catch {
      return "";
    }
  }
  return "";
}

export function maskSecret(value: string): string {
  const s = value.trim();
  if (!s) return "";
  if (s.length <= 8) return "••••••••";
  return `${s.slice(0, 4)}••••••••${s.slice(-4)}`;
}

function readBrowserVaultMap(): Record<string, string> {
  try {
    // 清理旧版 localStorage 残留，仅在非桌面预览的当前会话内存/sessionStorage 中临时保存
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(LEGACY_DEVICE_KEY_STORAGE);
      localStorage.removeItem(BROWSER_VAULT_STORAGE);
    }
    const raw =
      typeof sessionStorage !== "undefined"
        ? sessionStorage.getItem(BROWSER_VAULT_STORAGE)
        : null;
    if (raw) return JSON.parse(raw) as Record<string, string>;
  } catch {
    // ignore
  }
  return {};
}

function writeBrowserVaultMap(map: Record<string, string>): boolean {
  try {
    if (typeof sessionStorage !== "undefined") {
      sessionStorage.setItem(BROWSER_VAULT_STORAGE, JSON.stringify(map));
      return true;
    }
  } catch {
    // ignore quota
  }
  return false;
}

export async function vaultSetSecret(credId: string, plaintext: string): Promise<VaultStatusInfo> {
  const clean = plaintext.trim();
  const invoker = getTauriInvoker();
  if (invoker) {
    try {
      const res = await invoker("vault_set_credential", { credId, secret: clean });
      if (res?.ok) {
        // Desktop mode uses Windows DPAPI as single source of truth; purge any stale browser copy.
        const browserMap = readBrowserVaultMap();
        if (credId in browserMap) {
          delete browserMap[credId];
          writeBrowserVaultMap(browserMap);
        }
        return {
          ok: true,
          backend: res.vault_backend,
          vaultPath: res.vault_path,
          count: res.count,
          isNativeDpapi: true,
        };
      }
      // H-7 Fail-Closed：桌面 Tauri 模式下 DPAPI 失败严禁降级写入浏览器 localStorage
      return {
        ok: false,
        backend: res?.vault_backend || "Windows DPAPI 写入被拒绝（已阻断 localStorage 降级）",
        vaultPath: res?.vault_path || "",
        count: res?.count ?? 0,
        isNativeDpapi: true,
      };
    } catch {
      return {
        ok: false,
        backend: "Windows DPAPI 异常（已阻断 localStorage 降级）",
        vaultPath: "",
        count: 0,
        isNativeDpapi: true,
      };
    }
  }

  const map = readBrowserVaultMap();
  if (!clean) {
    delete map[credId];
  } else {
    const encrypted = await encryptSecret(clean);
    if (!encrypted) {
      return {
        ok: false,
        backend: "当前浏览器不支持 WebCrypto AES-GCM（已拒绝弱加密降级）",
        vaultPath: `sessionStorage://${BROWSER_VAULT_STORAGE}`,
        count: Object.keys(map).length,
        isNativeDpapi: false,
      };
    }
    map[credId] = encrypted;
  }
  if (!writeBrowserVaultMap(map)) {
    return {
      ok: false,
      backend: "浏览器会话存储不可用或配额已满",
      vaultPath: `sessionStorage://${BROWSER_VAULT_STORAGE}`,
      count: Object.keys(map).length,
      isNativeDpapi: false,
    };
  }
  return {
    ok: true,
    backend: "浏览器预览临时会话库（非持久化，正式桌面端自动走 Windows DPAPI）",
    vaultPath: `sessionStorage://${BROWSER_VAULT_STORAGE}`,
    count: Object.keys(map).length,
    isNativeDpapi: false,
  };
}

export async function vaultGetSecret(credId: string): Promise<string> {
  const invoker = getTauriInvoker();
  if (invoker) {
    try {
      const res = await invoker("vault_get_credential", { credId });
      if (res?.ok) return res.secret || "";
    } catch {
      // H-7 Fail-Closed：桌面模式绝不回退读浏览器 localStorage
    }
    return "";
  }
  const map = readBrowserVaultMap();
  if (!map[credId]) return "";
  return decryptSecret(map[credId]);
}

export async function vaultDeleteSecret(credId: string): Promise<VaultStatusInfo> {
  // Always remove from browser AES-GCM vault store as well
  const map = readBrowserVaultMap();
  if (credId in map) {
    delete map[credId];
    writeBrowserVaultMap(map);
  }

  const invoker = getTauriInvoker();
  if (invoker) {
    try {
      const res = await invoker("vault_delete_credential", { credId });
      if (res?.ok) {
        return {
          ok: true,
          backend: res.vault_backend,
          vaultPath: res.vault_path,
          count: res.count,
          isNativeDpapi: true,
        };
      }
      return {
        ok: false,
        backend: res?.vault_backend || "Windows DPAPI 删除失败",
        vaultPath: res?.vault_path || "",
        count: res?.count ?? 0,
        isNativeDpapi: true,
      };
    } catch {
      return {
        ok: false,
        backend: "Windows DPAPI 删除异常",
        vaultPath: "",
        count: 0,
        isNativeDpapi: true,
      };
    }
  }
  return {
    ok: true,
    backend: "浏览器预览临时会话库（非持久化）",
    vaultPath: `sessionStorage://${BROWSER_VAULT_STORAGE}`,
    count: Object.keys(map).length,
    isNativeDpapi: false,
  };
}

export async function vaultGetInfo(): Promise<VaultStatusInfo> {
  const invoker = getTauriInvoker();
  if (invoker) {
    try {
      const res = await invoker("vault_get_info");
      if (res?.ok) {
        return {
          backend: res.vault_backend,
          vaultPath: res.vault_path,
          count: res.count,
          isNativeDpapi: true,
        };
      }
    } catch {
      // fallback
    }
  }
  const map = readBrowserVaultMap();
  return {
    backend: "浏览器预览临时会话库（非持久化）",
    vaultPath: `sessionStorage://${BROWSER_VAULT_STORAGE}`,
    count: Object.keys(map).length,
    isNativeDpapi: false,
  };
}
