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
    // Dot segments are resolved by the parser: "/.//evil.com" (or "/a/..//evil.com")
    // stays same-origin here but yields pathname "//evil.com" — a protocol-relative
    // URL that navigates off-site once assigned to location. Reject it.
    if (url.pathname.startsWith("//") || url.pathname.includes("\\")) return fallback;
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
