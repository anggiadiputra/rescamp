import { verifyToken, type JwtPayload } from "../lib/jwt";
import { db } from "../db";
import { users } from "../db/schema";
import { eq } from "drizzle-orm";
import { hasAdminCapabilities, hasResellerCapabilities } from "../lib/roles";
import { env } from "../config/env";

function readCookie(cookieHeader: string | undefined, name: string): string | undefined {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name && rest.length) return decodeURIComponent(rest.join("="));
  }
  return undefined;
}

export async function authGuard(ctx: any) {
  const header = ctx.headers["authorization"] || ctx.headers["Authorization"];
  let token: string | null = null;
  if (header?.startsWith("Bearer ")) {
    token = header.slice(7).trim();
  } else {
    // H8: fallback to httpOnly auth cookie for browser clients
    token = readCookie(ctx.headers["cookie"], "token") || null;
  }
  if (!token) {
    ctx.set.status = 401;
    return { error: "Authorization header required", statusCode: 401 };
  }
  // A failed token check is a 401 (session is gone). An infrastructure error
  // (DB pool exhausted, DB down) is NOT: it used to surface as 401 too — which
  // made the SPA log healthy users out under load — and it echoed the raw
  // driver message (full SQL text) to the client.
  let payload: JwtPayload;
  try {
    payload = await verifyToken(token);
  } catch {
    ctx.set.status = 401;
    return { error: "Session invalid or expired", statusCode: 401 };
  }
  let user: { sessionVersion: number; lastActiveAt: Date | null; role: string | null } | undefined;
  const userId = Number(payload.sub);
  try {
    [user] = await db.select({ sessionVersion: users.sessionVersion, lastActiveAt: users.lastActiveAt, role: users.role }).from(users).where(eq(users.id, userId)).limit(1);
  } catch (err: any) {
    console.error("[authGuard] session lookup failed:", err?.cause?.message || err?.message || err);
    ctx.set.status = 503;
    return { error: "Layanan sedang sibuk. Silakan coba lagi.", statusCode: 503 };
  }
  try {
    if (!user || user.sessionVersion !== Number(payload.sv ?? 0)) {
      throw new Error("Session revoked");
    }

    // Sliding-session inactivity timeout: if the user has been idle longer than
    // SESSION_TIMEOUT_MIN, force logout (401) even though the JWT itself is still
    // within its absolute expiry. This prevents a forgotten session on a shared
    // device from staying alive for the full JWT_EXPIRY.
    const timeoutMs = env.SESSION_TIMEOUT_MIN * 60 * 1000;
    if (user.lastActiveAt) {
      const lastActive = new Date(user.lastActiveAt).getTime();
      if (Date.now() - lastActive > timeoutMs) {
        throw new Error("Session expired due to inactivity");
      }
    }

    // Sliding: refresh the activity timestamp. Throttle to at most one write per
    // 60s per user so a busy session doesn't hammer the DB on every request.
    const now = new Date();
    const shouldTouch = !user.lastActiveAt || (now.getTime() - new Date(user.lastActiveAt).getTime()) > 60_000;
    if (shouldTouch) {
      await db.update(users).set({ lastActiveAt: now }).where(eq(users.id, userId)).catch(() => {});
    }

    // Authorization decisions (resellerGuard/adminGuard) must use the CURRENT
    // role from the DB, not the `role` claim baked into the JWT at sign time —
    // a demoted admin's old token would otherwise keep admin privileges for up
    // to JWT_EXPIRY. `sub`/`email`/`sv` stay from the token; only role is
    // re-anchored to the authoritative source.
    //
    // SECURITY: the identity lives on the PER-REQUEST context object. It used
    // to be written to `ctx.store`, which in Elysia is ONE object shared by
    // every request of the app: concurrent requests overwrote each other's
    // user (a customer's request could run as an admin), and public routes
    // read whoever had logged in last. Never put request data in `store`.
    ctx.authUser = { ...payload, role: user.role };
  } catch (err: any) {
    // Only our own two session errors reach here; anything else is unexpected —
    // log it, never echo it.
    const known = err?.message === "Session revoked" || err?.message === "Session expired due to inactivity";
    if (!known) console.error("[authGuard] unexpected error:", err);
    ctx.set.status = 401;
    return { error: known ? err.message : "Session invalid or expired", statusCode: 401 };
  }
}

export async function resellerGuard(ctx: any) {
  if (!hasResellerCapabilities(ctx.authUser?.role)) {
    ctx.set.status = 403;
    return { error: "Reseller access required", statusCode: 403 };
  }
}

export async function adminGuard(ctx: any) {
  if (!hasAdminCapabilities(ctx.authUser?.role)) {
    ctx.set.status = 403;
    return { error: "Administrator access required", statusCode: 403 };
  }
}
