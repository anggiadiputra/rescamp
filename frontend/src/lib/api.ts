import { loginPathFor } from "./redirect";

const API_BASE = import.meta.env.VITE_API_BASE || (typeof window !== "undefined" && window.location.hostname.includes("dash.ekstensi.id") ? "https://api.ekstensi.id/api" : "/api");

function headers(): Record<string, string> {
  return { "Content-Type": "application/json" };
}

export interface RequestOptions {
  signal?: AbortSignal;
}

/** Error carrying the HTTP status and body, so pages can tell 401/403/404/409 apart. */
export class ApiError extends Error {
  status: number;
  body: any;
  constructor(message: string, status: number, body: any) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
  }
}

// Pages reachable WITHOUT a session (must mirror the public routes in App.tsx).
// /prices and /billing/pay/* are ProtectedRoute pages, so a 401 there must
// send the user to login instead of rendering "Invoice Tidak Ditemukan".
const PUBLIC_PATHS = ["/", "/login", "/register", "/forgot-password", "/reset-password"];

function isPublicPath(pathname: string): boolean {
  return PUBLIC_PATHS.includes(pathname) || pathname.startsWith("/verify");
}

// Auth endpoints where 401 is an expected answer (session probe, login/OTP,
// registration, password reset), not an expired session. Other /auth/* calls
// (e.g. PUT /auth/profile) DO mean the session is gone.
const AUTH_FLOW_ENDPOINTS = [
  "/auth/session", "/auth/me", "/auth/logout",
  "/auth/send-otp", "/auth/verify-otp", "/auth/send-register-otp", "/auth/register",
  "/auth/check-whatsapp", "/auth/forgot-password", "/auth/reset-password",
];
function isAuthFlowEndpoint(path: string): boolean {
  const bare = path.split("?")[0];
  return AUTH_FLOW_ENDPOINTS.includes(bare);
}

let isRedirectingToLogin = false;

async function request<T>(method: string, path: string, body?: unknown, options?: RequestOptions): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers: headers(),
    body: body ? JSON.stringify(body) : undefined,
    signal: options?.signal,
    // H8: session lives in an httpOnly cookie set by the backend — no localStorage token
    credentials: "include",
  });

  const json = await res.json().catch(() => ({}));

  if (!res.ok) {
    if (res.status === 401 && !isAuthFlowEndpoint(path)) {
      if (!isRedirectingToLogin && typeof window !== "undefined" && !isPublicPath(window.location.pathname)) {
        isRedirectingToLogin = true;
        // Come back to the same page after logging in again.
        window.location.href = loginPathFor(window.location.pathname + window.location.search);
      }
    }
    throw new ApiError(json.error || json.message || `Request failed (HTTP ${res.status})`, res.status, json);
  }

  // If response has meta (paginated), return the full wrapper
  if (json.meta) return json;

  return json.data ?? json;
}

// H8: token is no longer stored client-side. Kept as no-op exports so existing
// call sites don't break; the server cookie is the single source of truth.
export function setToken(_t: string) {}
export function clearToken() {}

export const api = {
  get: <T>(path: string, options?: RequestOptions) => request<T>("GET", path, undefined, options),
  post: <T>(path: string, body?: unknown, options?: RequestOptions) => request<T>("POST", path, body, options),
  put: <T>(path: string, body?: unknown, options?: RequestOptions) => request<T>("PUT", path, body, options),
  delete: <T>(path: string, options?: RequestOptions) => request<T>("DELETE", path, undefined, options),
};
