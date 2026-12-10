import { Elysia } from "elysia";
import { cors } from "@elysiajs/cors";
import { env } from "./config/env";
import { authRoutes } from "./modules/auth/auth.route";
import { domainRoutes } from "./modules/domains/domains.route";
import { dnsRoutes } from "./modules/dns/dns.route";
import { customerRoutes } from "./modules/customers/customers.route";
import { billingRoutes } from "./modules/billing/billing.route";
import { forwardingRoutes } from "./modules/forwarding/forwarding.route";
import { paymentRoutes } from "./modules/payments/payments.route";
import { settingsRoutes } from "./modules/settings/settings.route";
import { sweepExpiredTransactions, sweepActionRequiredRetries, recoverStuckProcessingDomains } from "./modules/billing/billing.service";
import { sweepStuckPaidOrders, sweepUnresolvedRejectedPayments } from "./lib/payment-observability";
import { ensureDatabaseSchema, withMutexLock } from "./db";
import { AppError } from "./lib/error";
import { securityHeaders } from "./lib/security-headers";
import { assertSafeCorsConfig, isOriginAllowed, parseAllowedOrigins } from "./lib/cors-policy";
import { csrfOriginGuard } from "./lib/csrf";

const isProduction = process.env.NODE_ENV === "production";
const allowedOrigins = parseAllowedOrigins(env.CORS_ORIGIN || "");
assertSafeCorsConfig(allowedOrigins, isProduction);

const app = new Elysia()
  .use(
    cors({
      origin: (request: Request): boolean => {
        const origin = request.headers.get("origin");
        if (isOriginAllowed(origin, allowedOrigins, isProduction)) return true;
        console.warn(`[CORS] Rejected origin: ${origin}`);
        return false;
      },
      credentials: true,
      allowedHeaders: [
        "Content-Type",
        "Authorization",
        "X-Requested-With",
        "Accept",
        "cf-turnstile-response",
        "CF-Turnstile-Response",
      ],
      methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
    })
  )
  .use(securityHeaders)
  // CSRF (second layer on top of SameSite=Strict cookie): reject state-changing
  // requests whose Origin/Referer is not in the CORS allowlist. Webhook endpoints
  // (server-to-server) are exempt inside the guard.
  .onRequest(({ request, set }) => {
    const result = csrfOriginGuard({ request, set } as any);
    if (result) {
      set.status = result.statusCode || 403;
      return result;
    }
  })
  .onRequest(({ request }) => {
    (request as any)._startTime = performance.now();
  })
  .onAfterHandle(({ request, set }) => {
    const start = (request as any)._startTime || performance.now();
    const duration = (performance.now() - start).toFixed(1);
    const method = request.method;
    const url = new URL(request.url).pathname;
    const status = set.status || 200;
    console.log(`[HTTP] ${method} ${url} ${status} (${duration}ms)`);
  })
  .error({ AppError })
  .onError(({ code, error, set, request }) => {
    const start = (request as any)?._startTime || performance.now();
    const duration = (performance.now() - start).toFixed(1);
    const method = request?.method || "HTTP";
    const url = request?.url ? new URL(request.url).pathname : "";

    if (error instanceof AppError) {
      set.status = error.statusCode;
      console.warn(`[HTTP WARN] ${method} ${url} ${error.statusCode} (${duration}ms) - ${error.message}`);
      return { error: error.message, statusCode: error.statusCode };
    }
    if (code === "VALIDATION") {
      const status = (error as any).status || 422;
      set.status = status;
      console.warn(`[HTTP VALIDATION] ${method} ${url} ${status} (${duration}ms) - ${error.message}`);
      return { error: error.message, statusCode: status };
    }
    if (code === "NOT_FOUND") {
      set.status = 404;
      console.warn(`[HTTP NOT_FOUND] ${method} ${url} 404 (${duration}ms)`);
      return { error: "Not found", statusCode: 404 };
    }
    set.status = 500;
    const errMsg = error instanceof Error ? error.message : "Internal server error";
    console.error(`[HTTP ERROR] ${method} ${url} 500 (${duration}ms) - ${errMsg}`, error);
    // H14: generic body to the client; internal details stay in server logs
    return { error: "Internal server error", statusCode: 500 };
  })
  .get("/", () => ({ message: "Domain Dashboard API", version: "1.0.0" }))
  .get("/reset-password", ({ request, set }) => {
    const url = new URL(request.url);
    const origins = (env.CORS_ORIGIN || "").split(",").map((s) => s.trim()).filter(Boolean);
    const frontendOrigin = origins.find((o) => o !== "*" && !o.includes("api."));
    const base = frontendOrigin || (env.APP_URL ? env.APP_URL.replace("api.", "dash.") : "https://dash.ekstensi.id");
    set.redirect = `${base.replace(/\/$/, "")}/reset-password${url.search}`;
  })
  .group("/api", (app) =>
    app
      .use(authRoutes)
      .use(domainRoutes)
      .use(dnsRoutes)
      .use(customerRoutes)
      .use(billingRoutes)
      .use(forwardingRoutes)
      .use(paymentRoutes)
      .use(settingsRoutes)
  );

// Background sweeper: expire pending_payment + retry action_required every 15 minutes.
// The payment sweepers mutate the same rows (processing_domain ↔
// action_required ↔ retries), so they run ONE AFTER ANOTHER, never overlap
// with a previous run that is still busy, and hold a MySQL advisory lock so a
// second instance skips instead of retrying the same orders concurrently.
let sweepTimer: any = null;
let sweepRunning = false;
async function runPaymentSweepers(label: string) {
  if (sweepRunning) {
    console.warn(`[sweeper] ${label} skipped: previous run still in progress`);
    return;
  }
  sweepRunning = true;
  try {
    await withMutexLock("sweeper:payments", async () => {
      const steps: Array<[string, () => Promise<unknown>]> = [
        ["expire", () => sweepExpiredTransactions()],
        ["processing_domain recovery", () => recoverStuckProcessingDomains()],
        ["action_required", () => sweepActionRequiredRetries()],
        ["stuck-paid", () => sweepStuckPaidOrders()],
        ["rejected-payment", () => sweepUnresolvedRejectedPayments()],
      ];
      for (const [name, step] of steps) {
        try {
          await step();
        } catch (e) {
          console.warn(`[sweeper] ${label} ${name} failed:`, e);
        }
      }
    }, 0);
  } catch (e: any) {
    if (e instanceof AppError && e.statusCode === 409) {
      console.warn(`[sweeper] ${label} skipped: another instance holds the sweeper lock`);
    } else {
      console.warn(`[sweeper] ${label} failed:`, e);
    }
  } finally {
    sweepRunning = false;
  }
}

function startAutoExpireSweeper() {
  if (sweepTimer) return;
  runPaymentSweepers("initial run");
  sweepTimer = setInterval(() => runPaymentSweepers("scheduled run"), 15 * 60 * 1000);
}

async function bootstrap() {
  // Ensure MySQL database schema (ENUMS) match codebase
  try {
    await ensureDatabaseSchema();
  } catch (err: any) {
    console.warn("[db] ensureDatabaseSchema error during bootstrap:", err?.message || err);
  }

  // idleTimeout: 60s — a domain search can legitimately take up to ~27s when the
  // registrar is slow for .id ccTLDs (12s first pass + 15s retry). Elysia's
  // default is 30s, which would close the connection mid-request and surface as
  // a dropped request instead of a result.
  app.listen({ port: Number(env.PORT), idleTimeout: 60 });
  console.log(`🚀 Server running on port ${env.PORT}`);

  startAutoExpireSweeper();
}

bootstrap().catch((err) => {
  console.error("[FATAL] Server bootstrap failed:", err);
  process.exit(1);
});
