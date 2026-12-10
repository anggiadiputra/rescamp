/**
 * Open-redirect guard for `?redirect=` values. A prefix check
 * (`startsWith("/") && !startsWith("//")`) is not enough: browsers normalise
 * `/\evil.com` to `//evil.com`. Resolve against our own origin and accept the
 * result only if it stays on this origin.
 */
export function safeInternalPath(raw: string | null | undefined, fallback = "/domains"): string {
  if (!raw || !raw.startsWith("/")) return fallback;
  try {
    const url = new URL(raw, window.location.origin);
    if (url.origin !== window.location.origin) return fallback;
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return fallback;
  }
}

/** `/login?redirect=<current page>` so the user lands back where they were. */
export function loginPathFor(currentPath: string): string {
  const target = safeInternalPath(currentPath, "");
  return target && target !== "/login" ? `/login?redirect=${encodeURIComponent(target)}` : "/login";
}
