import { Elysia } from "elysia";
import { domainRegisterSchema, domainRenewSchema, nameserverSchema, authCodeSchema, suspendSchema, transferSchema, privacyBuySchema } from "./domains.schema";
import * as h from "./domains.handler";
import { authGuard, resellerGuard } from "../../middleware/auth";
import { dnsRoutes } from "../dns/dns.route";
import { forwardingRoutes } from "../forwarding/forwarding.route";
import { domainCheckRateLimiter, authenticatedRateLimiter, authRateLimiter, rateLimit } from "../../lib/rate-limit";

export const domainRoutes = new Elysia({ prefix: "/domains" })
  .get("/availability", h.checkAvailability as any, { beforeHandle: rateLimit(domainCheckRateLimiter, "Terlalu banyak permintaan cek domain."), detail: { tags: ["Domains"], summary: "Check availability" } })
  .get("/bulk-availability", h.bulkAvailability as any, { beforeHandle: rateLimit(domainCheckRateLimiter, "Terlalu banyak permintaan cek domain."), detail: { tags: ["Domains"], summary: "Bulk availability across TLDs" } })
  .get("/suggestion", h.suggestions as any, { beforeHandle: rateLimit(domainCheckRateLimiter, "Terlalu banyak permintaan rekomendasi domain."), detail: { tags: ["Domains"], summary: "Suggestions" } })
  // A-1 REMOVED: public POST /verify-contact was a fake verification endpoint —
  // it always returned status:"verified" and probed reseller master credentials
  // (hardcoded user 1) with arbitrary IDs (enumeration oracle). If public contact
  // verification is ever needed, it must use a signed single-use token issued
  // when the RAA email is sent. See test/verify-contact-removed.test.ts.
  .guard({ beforeHandle: [authGuard, rateLimit(authenticatedRateLimiter, "Terlalu banyak permintaan domain. Silakan coba lagi nanti.")] }, (app) =>
    app
      .post("/", h.register as any, { body: domainRegisterSchema, detail: { tags: ["Domains"], summary: "Register domain" } })
      .post("/order", h.register as any, { body: domainRegisterSchema, detail: { tags: ["Domains"], summary: "Register domain order (Sumopod Gateway)" } })
      .post("/transfer", h.transfer as any, { body: transferSchema, detail: { tags: ["Domains"], summary: "Transfer domain" } })
      .post("/transfer-order", h.transfer as any, { body: transferSchema, detail: { tags: ["Domains"], summary: "Transfer domain order (Sumopod Gateway)" } })
      .post("/sync", h.sync as any, { beforeHandle: resellerGuard, detail: { tags: ["Domains"], summary: "Sync domains from Resellercamp (reseller only)" } })
      .get("/remote", h.listRemote as any, { detail: { tags: ["Domains"], summary: "List domains live from Resellercamp (no DB cache)" } })
      .get("/", h.list as any, { detail: { tags: ["Domains"], summary: "List domains" } })
      .get("/:id", h.detail as any, { detail: { tags: ["Domains"], summary: "Get domain" } })
      .post("/:id/renew", h.renew as any, { body: domainRenewSchema, detail: { tags: ["Domains"], summary: "Renew domain" } })
      .post("/:id/renew-order", h.renew as any, { body: domainRenewSchema, detail: { tags: ["Domains"], summary: "Renew domain order (Sumopod Gateway)" } })
      .post("/:id/privacy/buy", h.buyPrivacy as any, { body: privacyBuySchema, detail: { tags: ["Domains"], summary: "Buy WHOIS Privacy protection" } })
      .post("/:id/raa-verification/resend", h.resendRaa as any, { detail: { tags: ["Domains"], summary: "Resend ICANN RAA verification email" } })
      .put("/:id/locked", h.lock as any, { detail: { tags: ["Domains"], summary: "Lock domain" } })
      .delete("/:id/locked", h.unlock as any, { detail: { tags: ["Domains"], summary: "Unlock domain" } })
      .put("/:id/ns", h.updateNs as any, { body: nameserverSchema, detail: { tags: ["Domains"], summary: "Update nameservers" } })
      .get("/:id/ns", h.getNs as any, { detail: { tags: ["Domains"], summary: "Get nameservers" } })
      .get("/:id/auth-code", h.getAuth as any, { detail: { tags: ["Domains"], summary: "Get auth code" } })
      .put("/:id/auth-code", h.updateAuth as any, { body: authCodeSchema, detail: { tags: ["Domains"], summary: "Update auth code" } })
      .put("/:id/theft-protection", h.enableTheft as any, { detail: { tags: ["Domains"], summary: "Enable theft protection" } })
      .delete("/:id/theft-protection", h.disableTheft as any, { detail: { tags: ["Domains"], summary: "Disable theft protection" } })
      .post("/:id/restore", h.restore as any, { beforeHandle: resellerGuard, detail: { tags: ["Domains"], summary: "Restore domain (reseller only — charged to the reseller balance)" } })
      .put("/:id/suspended", h.suspend as any, { beforeHandle: resellerGuard, body: suspendSchema, detail: { tags: ["Domains"], summary: "Suspend domain (reseller only)" } })
      .delete("/:id/suspended", h.unsuspend as any, { beforeHandle: resellerGuard, detail: { tags: ["Domains"], summary: "Unsuspend domain (reseller only)" } })
      .delete("/:id", h.remove as any, { beforeHandle: resellerGuard, detail: { tags: ["Domains"], summary: "Delete domain (reseller only)" } })
      // Mount DNS + Forwarding sub-routes under :id
      .group("/:id", (app) => app.use(dnsRoutes).use(forwardingRoutes))
  );
