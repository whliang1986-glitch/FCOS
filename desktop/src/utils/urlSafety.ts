/**
 * Strict URL validation before opening external links from feeds/intel cards.
 * Blocks javascript:, data:, file:, or malformed URIs.
 */
export function getSafeHttpUrl(rawUrl: string | undefined | null): string | null {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString();
    }
  } catch {
    // invalid URL
  }
  return null;
}

export function openSafeExternalUrl(rawUrl: string | undefined | null): boolean {
  const safe = getSafeHttpUrl(rawUrl);
  if (!safe) return false;
  const w = window as unknown as {
    __TAURI_INTERNALS__?: { invoke: (c: string, a?: Record<string, unknown>) => Promise<boolean> };
  };
  if (w.__TAURI_INTERNALS__?.invoke) {
    void w.__TAURI_INTERNALS__.invoke("open_external_url", { url: safe }).then((ok) => {
      if (!ok) {
        window.open(safe, "_blank", "noopener,noreferrer");
      }
    }).catch(() => {
      window.open(safe, "_blank", "noopener,noreferrer");
    });
    return true;
  }
  window.open(safe, "_blank", "noopener,noreferrer");
  return true;
}
