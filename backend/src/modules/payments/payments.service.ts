import { db, withMutexLock } from "../../db";
import { transactions, domains, users, customers } from "../../db/schema";
import { eq, and, sql, or, inArray, ne, isNull } from "drizzle-orm";
import { createHash } from "node:crypto";
import { sumopodClient } from "../../lib/sumopod";
import { LiquidClient } from "../../lib/liquid";
import { AppError } from "../../lib/error";
import { resolveResellerCreds } from "../../lib/reseller-creds";
import { canAccessTenantResource, loadTenantScope } from "../../lib/tenant-access";
import { sendOrderNotification } from "../../lib/email";
import { reconcileWebhookAmount } from "../../lib/payment-amount";
import { reportPaymentOutcome, confirmPaymentAtGateway } from "../../lib/payment-observability";
import { env } from "../../config/env";

export interface CreateDomainOrderPayload {
  userId: number;
  type: "register" | "transfer" | "renew" | "privacy";
  domainName: string;
  tld?: string;
  years?: number;
  customerId?: number;
  nameservers?: string[];
  autoRenew?: boolean;
  privacyProtection?: boolean;
  authCode?: string;
  domainId?: number;
  amount: number;
  // Multi-gateway (opsional — default "sumopod", terkunci sebagai default):
  gateway?: "sumopod" | "duitku";
  paymentMethod?: string; // kode channel Duitku (BC/SP/IR/...), wajib jika gateway=duitku
}

// ── Gateway selection helpers ─────────────────────────────────────────────

async function resolveCheckoutGateway(
  requested: "sumopod" | "duitku" | undefined,
): Promise<"sumopod" | "duitku"> {
  const gw = requested || "sumopod"; // A4: Sumopod default terkunci
  if (gw === "sumopod") return gw;
  // Duitku: hanya bisa dipakai jika enabled + terkonfigurasi
  const { getSystemSettings } = await import("../settings/settings.service");
  const settings = await getSystemSettings();
  if (settings.duitku_enabled !== "true") {
    throw new AppError("Gateway Duitku sedang tidak aktif.", 400);
  }
  const { isDuitkuConfigured } = await import("../../lib/duitku");
  if (!(await isDuitkuConfigured())) {
    throw new AppError("Gateway Duitku belum dikonfigurasi (Merchant Code / API Key).", 400);
  }
  return gw;
}

async function validateDuitkuChannel(paymentMethod: string | undefined): Promise<void> {
  if (!paymentMethod) {
    throw new AppError("Pilih metode pembayaran Duitku terlebih dahulu.", 422);
  }
  const { getActiveDuitkuChannels } = await import("../settings/settings.service");
  const channels = await getActiveDuitkuChannels();
  const found = channels.find((c: any) => String(c.code) === String(paymentMethod));
  if (!found) {
    throw new AppError("Metode pembayaran Duitku tidak tersedia. Silakan pilih ulang.", 422);
  }
}

/** Buat payment di Duitku untuk satu order. Return bentuk setara SumopodPaymentResponse
 *  + field Duitku tambahan (disimpan ke metadata transaksi). */
async function createDuitkuPayment(opts: {
  orderId: string;
  amount: number;
  productDetails: string;
  email: string;
  customerName: string;
  paymentMethod: string;
  expiresAtIso: string;
}): Promise<{
  paymentId: string;
  paymentLinkUrl: string;
  expiresAt: string;
  duitkuExtra: Record<string, any>;
}> {
  const { DuitkuClient } = await import("../../lib/duitku");
  const client = new DuitkuClient();

  let frontendUrl = env.CORS_ORIGIN.trim().replace(/\/$/, "");
  if (frontendUrl.startsWith("http://")) {
    frontendUrl = frontendUrl.replace(/^http:\/\//, "https://");
  } else if (!frontendUrl.startsWith("https://")) {
    frontendUrl = `https://${frontendUrl}`;
  }

  // Expiry per channel (duitku.md §7): QRIS/e-wallet singkat, VA/retail 24 jam.
  const channel = String(opts.paymentMethod || "").toUpperCase();
  const QRIS_CHANNELS = new Set(["SP", "NQ", "GQ", "SQ"]);
  const EWALLET_SHORT = new Set(["OV", "SA", "JP"]); // default sistem 10-30 menit
  let expiryPeriod = 1440; // default VA / retail / DANA
  if (QRIS_CHANNELS.has(channel)) expiryPeriod = 60;
  else if (EWALLET_SHORT.has(channel)) expiryPeriod = 60;

  const result = await client.inquiry({
    orderId: opts.orderId,
    amount: Math.round(opts.amount),
    paymentMethod: opts.paymentMethod,
    productDetails: opts.productDetails,
    email: opts.email,
    customerVaName: opts.customerName || "Customer",
    callbackUrl: `${env.APP_URL.replace(/\/$/, "")}/api/payments/callback/duitku`,
    returnUrl: `${frontendUrl}/billing?status=return&order_id=${encodeURIComponent(opts.orderId)}`,
    expiryPeriod,
  });

  const expiresAt = new Date(Date.now() + expiryPeriod * 60 * 1000).toISOString();

  return {
    paymentId: result.reference,
    paymentLinkUrl: result.paymentUrl,
    expiresAt,
    duitkuExtra: {
      gateway: "duitku",
      channel: opts.paymentMethod,
      vaNumber: result.vaNumber || "",
      qrString: result.qrString || "",
      appUrl: result.appUrl || "",
      expiryPeriod,
    },
  };
}

/** Map a transactions row to the uniform payment-response shape returned by
 *  createDomainOrderPayment across all its idempotency/race branches. */
function toPaymentResponse(t: any) {
  return {
    transaction_id: t.id,
    transactionId: t.id,
    order_id: t.orderId || "",
    orderId: t.orderId || "",
    payment_id: t.paymentId || "",
    paymentId: t.paymentId || "",
    payment_link_url: t.paymentLinkUrl || "",
    paymentLinkUrl: t.paymentLinkUrl || "",
    amount: Number(t.amount),
    status: t.status,
    expires_at: t.expiresAt ? new Date(t.expiresAt).toISOString() : "",
    expiresAt: t.expiresAt ? new Date(t.expiresAt).toISOString() : "",
  };
}

/** Add `years` to a "YYYY-MM-DD" (or ISO) date string. Returns null if the
 *  input can't be parsed, so callers can fall back gracefully. */
function addYearsToDate(dateStr: string | null | undefined, years: number): string | null {
  if (!dateStr) return null;
  const d = new Date(dateStr);
  if (isNaN(d.getTime())) return null;
  d.setFullYear(d.getFullYear() + years);
  return d.toISOString().split("T")[0] ?? null;
}

const MAX_ORDER_ID_GENERATIONS = 50;
const PENDING_CLAIM_TTL_MS = 60 * 60 * 1000;

/**
 * Whether a transaction holding an order id still represents an in-flight
 * order that an identical new submission must collapse onto. Settled rows
 * (completed/failed/cancelled/expired) and pending rows whose payment window
 * has passed are not live, so the intent may be ordered again.
 */
export function isOrderClaimLive(
  row: { status: string | null; expiresAt: Date | string | null; createdAt: Date | string | null },
  now: number = Date.now(),
): boolean {
  if (row.status === "processing_domain" || row.status === "action_required") return true;
  if (row.status !== "pending_payment") return false;
  if (row.expiresAt) return new Date(row.expiresAt).getTime() > now;
  const created = row.createdAt ? new Date(row.createdAt).getTime() : now;
  return now - created < PENDING_CLAIM_TTL_MS;
}

export async function createDomainOrderPayment(payload: CreateDomainOrderPayload) {
  const years = payload.years || 1;
  if (!Number.isInteger(years) || years < 1 || years > 10) {
    throw new AppError("Jumlah tahun harus bilangan bulat 1-10.", 422);
  }
  const tld = (payload.tld || payload.domainName.split(".").slice(1).join(".") || "com").toLowerCase().trim();
  const fullDomain = (payload.domainName.includes(".")
    ? payload.domainName
    : `${payload.domainName}.${tld}`).toLowerCase().trim();
  // The amount was priced for `tld`; refuse to provision any other name.
  if (!fullDomain.endsWith(`.${tld}`)) {
    throw new AppError("Nama domain tidak sesuai dengan ekstensi yang dipesan.", 422);
  }

  // R1: wrap ONLY the cross-user critical section — the "is this domain already
  // being ordered?" pre-check plus the claim INSERT — in a per-domain MySQL
  // advisory lock (works across processes/instances) so two different users
  // can't both pass the pre-check before either has inserted a claim row (and,
  // since orderId embeds userId, the order_id UNIQUE gate only collapses same-user
  // double-submits). Once a claim row exists it is committed, so any concurrent
  // user's pre-check sees it and is rejected with 409 — everything AFTER the claim
  // (external Sumopod/Liquid calls, the final UPDATE) can safely run outside the
  // lock. Keeping the lock short avoids pinning a pooled DB connection and forcing
  // other same-domain orders to wait on network latency.
  let txId: number = 0;
  // Shared result handed back by the idempotency/claim branches inside the
  // lock; if set, the caller returns it immediately (no payment-link creation).
  let lockOut: any = null;
  // orderId depends only on order intent — compute it up-front, before any
  // lock, so every idempotency branch inside the critical section can hand it
  // back via the shared result object.
  const intentKey = `${payload.userId}:${payload.type}:${fullDomain}:${years}:${payload.customerId ?? 0}:${payload.domainId ?? 0}`;
  const intentHash = createHash("sha256").update(intentKey).digest("hex").slice(0, 24);
  const baseOrderId = `INV-${payload.type.toUpperCase().slice(0, 3)}-${intentHash}`;
  // Final id is decided at the claim gate (generation suffix, see below).
  let orderId = baseOrderId;

  // Multi-gateway: pilih gateway + validasi channel Duitku SEBELUM claim insert
  // (validasi murah — DB settings; gagal cepat tanpa meninggalkan claim row).
  const gateway = await resolveCheckoutGateway(payload.gateway);
  if (gateway === "duitku") {
    await validateDuitkuChannel(payload.paymentMethod);
  }

  const lockResult = await withMutexLock(`lock:order:${fullDomain}`, async () => {
    // Check if there's already an active transaction for this domain and order type
    const allowedTypes: ("register" | "renew" | "transfer" | "restore" | "privacy" | "fund" | "debit")[] =
    (payload.type === "register" || payload.type === "transfer")
      ? ["register", "transfer"]
      : [payload.type];

  const [existingActiveTx] = await db.select().from(transactions).where(
    and(
      inArray(transactions.type, allowedTypes),
      sql`JSON_UNQUOTE(JSON_EXTRACT(${transactions.metadata}, '$.domainName')) = ${fullDomain}`,
      or(
        eq(transactions.status, "pending_payment"),
        eq(transactions.status, "processing_domain")
      ),
      sql`(${transactions.expiresAt} IS NULL OR ${transactions.expiresAt} > NOW())`,
      sql`${transactions.createdAt} >= ${new Date(Date.now() - 60 * 60 * 1000)}`
    )
  ).limit(1);

  if (existingActiveTx) {
    if (existingActiveTx.userId === payload.userId && existingActiveTx.paymentLinkUrl) {
      // Same user, return existing payment link (idempotency)
      lockOut = toPaymentResponse(existingActiveTx);
      return;
    } else if (existingActiveTx.userId === payload.userId) {
      // Same user, mid-flight without paymentLinkUrl yet — wait briefly
      for (let attempt = 0; attempt < 10; attempt++) {
        const [refreshed] = await db.select().from(transactions).where(eq(transactions.id, existingActiveTx.id)).limit(1);
        if (refreshed?.paymentLinkUrl) {
          lockOut = toPaymentResponse(refreshed);
          return;
        }
        await new Promise((r) => setTimeout(r, 200));
      }
      // Still no payment link after waiting: the first submission is still
      // creating it. Never fall through to a second claim INSERT — that would
      // create a second transaction + payment link for the same order.
      throw new AppError(`Pesanan untuk ${fullDomain} masih diproses. Silakan muat ulang halaman tagihan dalam beberapa detik.`, 409);
    } else {
      // Different user owns the active transaction, reject to prevent double charging
      throw new AppError(`Domain ${fullDomain} sedang dalam proses pemesanan oleh pengguna lain. Silakan coba beberapa saat lagi.`, 409);
    }
  }

  // A-4 (race condition fix): the idempotency key is derived from the ORDER
  // INTENT (user + type + domain + years + customer), NOT from this attempt.
  // Concurrent identical submissions therefore compute the SAME orderId, and
  // the UNIQUE index on order_id turns the INSERT into the atomic gate.
  // The loser of the race gets ER_DUP_ENTRY and returns the winner's payment
  // link instead of creating a second Sumopod payment + transaction.
  //
  // The same intent recurs legitimately (renewing next year, re-ordering after
  // a payment link expired), so a row holding the id that is already settled or
  // stale does NOT absorb the new order: we move on to the next generation of
  // the id (`<base>-2`, `<base>-3`, …). Concurrent identical submissions still
  // compute the same generation, so the UNIQUE gate keeps collapsing them.

  // Claim gate: try to insert a placeholder transaction row FIRST (before any
  // external API call). Only the winner proceeds to create the payment link.
  for (let generation = 1; ; generation++) {
    if (generation > MAX_ORDER_ID_GENERATIONS) {
      throw new AppError("Terlalu banyak order untuk domain ini. Hubungi admin.", 409);
    }
    orderId = generation === 1 ? baseOrderId : `${baseOrderId}-${generation}`;
    let winnerRow: typeof transactions.$inferSelect | null = null;
    try {
      const [claim] = await db.insert(transactions).values({
        userId: payload.userId,
        customerId: payload.customerId ?? null,
        type: payload.type,
        amount: String(payload.amount),
        currency: "IDR",
        paymentGateway: gateway,
        orderId,
        status: "pending_payment" as const,
        paymentStatus: "pending" as const,
        description: `Domain ${payload.type} - ${fullDomain} (${years} yr) - ${orderId}`,
        metadata: JSON.stringify({ orderId, domainName: fullDomain, tld, years, type: payload.type, gateway }),
      });
      txId = Number((claim as any).insertId);
      break;
    } catch (err: any) {
      const isDup = err?.errno === 1062 || String(err?.code || "").includes("ER_DUP_ENTRY") || String(err?.message || "").includes("Duplicate entry");
      if (!isDup) throw err;
      const [holder] = await db.select().from(transactions).where(eq(transactions.orderId, orderId)).limit(1);
      if (holder && !isOrderClaimLive(holder)) continue; // settled/stale — next generation
      // Lost the race: fetch the winner's transaction. If it already has a
      // payment link, return it directly. If the winner is still mid-flight
      // (no link yet), wait briefly and re-read before falling back.
      for (let attempt = 0; attempt < 10; attempt++) {
        const [existing] = await db.select().from(transactions).where(eq(transactions.orderId, orderId)).limit(1);
        if (existing?.paymentLinkUrl) {
          lockOut = toPaymentResponse(existing);
          return;
        }
        if (existing && existing.status !== "pending_payment") {
          // winner finished with a terminal state — return it as-is
          winnerRow = existing;
          break;
        }
        await new Promise((r) => setTimeout(r, 200));
      }
      const [finalRow] = winnerRow
        ? [winnerRow]
        : await db.select().from(transactions).where(eq(transactions.orderId, orderId)).limit(1);
      if (!finalRow) throw err;
      lockOut = toPaymentResponse(finalRow);
      return;
    }
  }

  // Deduplication & Concurrent Double-Submit Lock:
  // If user submits exact same domain order within 10s and has active pending_payment transaction, return existing payment link.
  const tenSecondsAgo = new Date(Date.now() - 10 * 1000);
  const [recentPendingTx] = await db
    .select()
    .from(transactions)
    .where(
      and(
        eq(transactions.userId, payload.userId),
        eq(transactions.type, payload.type),
        eq(transactions.status, "pending_payment"),
        sql`JSON_UNQUOTE(JSON_EXTRACT(${transactions.metadata}, '$.domainName')) = ${fullDomain}`,
        sql`${transactions.createdAt} >= ${tenSecondsAgo}`,
        // A-4: the claim row we just inserted must not match itself
        sql`${transactions.id} <> ${txId}`
      )
    )
    .limit(1);

  if (recentPendingTx && recentPendingTx.paymentLinkUrl) {
    lockOut = toPaymentResponse(recentPendingTx);
    return;
  }
  // Critical section (cross-user pre-check + claim INSERT) is done — we own the
  // claim row via closure variable txId. Release the per-domain lock and do the
  // slow external work (Liquid/Sumopod calls, final UPDATE) OUTSIDE it, so a
  // long network call never pins a pooled connection or blocks other
  // same-domain orders.
  }); // end withMutexLock (R1) — lock released here

  // If an idempotency/race branch already produced the answer, hand it back
  // without creating a new payment link.
  if (lockOut) return lockOut;

  // --- Step 1: Resolve Liquid credentials & customer ---
  const [user] = await db.select().from(users).where(eq(users.id, payload.userId));
  if (!user) throw new AppError("User not found", 404);

  let resellerId = "";
  let apiKey = "";
  const paymentCreds = await resolveResellerCreds(payload.userId);
  resellerId = paymentCreds.resellerId;
  apiKey = paymentCreds.apiKey;

  const liquid = new LiquidClient(resellerId, apiKey);

  // Resolve Liquid Customer ID (auto-lookup & auto-create if missing for user)
  let targetLiquidCustomerId: string | undefined = undefined;
  let validCustomerId = (payload.customerId && Number(payload.customerId) > 0) ? Number(payload.customerId) : null;
  let custRecord: any = null;

  if (validCustomerId) {
    [custRecord] = await db.select().from(customers).where(eq(customers.id, validCustomerId));
    const scope = await loadTenantScope(user);
    if (!custRecord || !canAccessTenantResource(scope, { userId: custRecord.userId, customerId: custRecord.id })) {
      throw new AppError("Customer not found", 404);
    }
  }

  if (!custRecord && payload.userId) {
    [custRecord] = await db.select().from(customers).where(or(eq(customers.userId, payload.userId), eq(customers.email, user.email)));
  }

  // Auto-create local customer record if missing for this user
  if (!custRecord) {
    try {
      const [insertedCust] = await db.insert(customers).values({
        userId: user.id,
        name: user.name || user.email.split("@")[0] || "Customer",
        email: user.email,
        company: "Personal",
        address: "Indonesia",
        city: "Jakarta",
        state: "DKI Jakarta",
        country: "ID",
        zipcode: "10110",
        phone: "8123456789",
      } as any);
      const newCustId = Number((insertedCust as any).insertId);
      [custRecord] = await db.select().from(customers).where(eq(customers.id, newCustId));
    } catch (e: any) {
      console.warn("[payments] Local customer auto-creation warning:", e?.message);
    }
  }

  if (custRecord) {
    validCustomerId = custRecord.id;
    if (custRecord.liquidCustomerId) {
      targetLiquidCustomerId = custRecord.liquidCustomerId;
    } else {
      // Auto-create customer profile on Resellercamp
      try {
        const lcRes = await liquid.createCustomer({
          name: custRecord.name || user.name || user.email.split("@")[0],
          email: custRecord.email || user.email,
          company: custRecord.company || "Personal",
          address: custRecord.address || "Indonesia",
          city: custRecord.city || "Jakarta",
          state: custRecord.state || "DKI Jakarta",
          country: custRecord.country || "ID",
          zipcode: custRecord.zipcode || "10110",
          phone: custRecord.phone || "8123456789",
        });
        const newId = String(lcRes?.customer_id || lcRes?.id || "");
        if (newId) {
          targetLiquidCustomerId = newId;
          await db.update(customers).set({ liquidCustomerId: newId }).where(eq(customers.id, custRecord.id));
        }
      } catch (e: any) {
        // Try finding existing customer by email on Resellercamp
        try {
          const listRes = await liquid.listCustomers();
          const list = Array.isArray(listRes) ? listRes : listRes?.data || listRes?.customers || [];
          const match = list.find((c: any) => (c.email || c.customer_email)?.toLowerCase() === (custRecord.email || user.email).toLowerCase());
          if (match) {
            targetLiquidCustomerId = String(match.customer_id || match.id || "");
            await db.update(customers).set({ liquidCustomerId: targetLiquidCustomerId }).where(eq(customers.id, custRecord.id));
          }
        } catch {}
      }
    }
  }

  if (!targetLiquidCustomerId) {
    if (payload.type === "renew") {
      // Last-resort for renew: the Resellercamp renewDomain(domainId, ...) call itself
      // does not require customer_id, so we try one more email-match against the
      // reseller's full customer list (which scopes across the whole reseller account,
      // unlike the per-customer lookup above) and self-heal the local row.
      try {
        const listRes = await liquid.listCustomers();
        const list = Array.isArray(listRes) ? listRes : listRes?.data || listRes?.customers || [];
        const ownerEmail = (custRecord?.email || user.email || "").toLowerCase();
        const match = list.find((c: any) =>
          String(c.email || c.customer_email || "").toLowerCase() === ownerEmail
        );
        if (match) {
          targetLiquidCustomerId = String(match.customer_id || match.id || "");
          if (custRecord && targetLiquidCustomerId) {
            await db.update(customers)
              .set({ liquidCustomerId: targetLiquidCustomerId })
              .where(eq(customers.id, custRecord.id));
            console.log(`[payments] renew: self-healed liquidCustomerId=${targetLiquidCustomerId} for customer=${custRecord.id}`);
          }
        }
      } catch (e: any) {
        console.warn("[payments] renew: listCustomers fallback failed:", e?.message);
      }
      if (!targetLiquidCustomerId) {
        // renewDomain doesn't require customer_id; downstream listCustomerTransactions
        // fallback is already wrapped in try/catch, so proceeding is safe.
        console.warn(`[payments] renew: no Resellercamp customer resolved for user=${user.id} domain=${fullDomain}; proceeding anyway`);
      }
    } else {
      throw new AppError("Resellercamp Customer ID could not be resolved. Please set up customer first.", 400);
    }
  }

  // --- Step 2: Skip premature Resellercamp API call ---
  // Domain creation/transfer/renewal on Resellercamp is executed post-payment in the Sumopod webhook
  // using invoice_option: "no_invoice" (deducting wholesale cost from reseller balance).
  let liquidTransactionId: string | null = null;
  let liquidOrderId: string | null = null;

  if (payload.type === "privacy" || payload.type === "renew") {
    if (!payload.domainId) throw new AppError(`Missing domain ID for ${payload.type}`, 400);
    const [targetDomain] = await db.select().from(domains).where(eq(domains.id, payload.domainId));
    if (!targetDomain) throw new AppError(`Domain ID ${payload.domainId} not found`, 404);
    liquidOrderId = targetDomain.liquidOrderId ? String(targetDomain.liquidOrderId) : null;
  }

  // --- Step 3: Create Payment Link — per gateway (Sumopod default / Duitku) ---
  // A-4: orderId was already derived from the order INTENT at the top of this
  // function (deterministic hash), so a concurrent duplicate submission can
  // never create a second payment link for the same intent.
  let paymentId: string;
  let paymentLinkUrl: string;
  let formattedExpiresAt: string;
  let duitkuExtra: Record<string, any> = {};
  let gatewayFee = 0;
  let gatewayNetAmount = 0;

  if (gateway === "duitku") {
    const dk = await createDuitkuPayment({
      orderId,
      amount: payload.amount,
      productDetails: `Domain ${payload.type} - ${fullDomain} (${years} yr)`,
      email: user.email,
      customerName: user.name || custRecord?.name || "Customer",
      paymentMethod: String(payload.paymentMethod),
      expiresAtIso: "",
    });
    paymentId = dk.paymentId;
    paymentLinkUrl = dk.paymentLinkUrl;
    formattedExpiresAt = dk.expiresAt;
    duitkuExtra = dk.duitkuExtra;
  } else {
    const sumopodRes = await sumopodClient.createPayment({
      orderId,
      amount: payload.amount,
      currency: "IDR",
      expiresInHours: 1,
    });
    paymentId = sumopodRes.payment_id;
    paymentLinkUrl = sumopodRes.payment_link_url;
    formattedExpiresAt = sumopodRes.expires_at
      ? (sumopodRes.expires_at.includes("Z") || /[+-]\d{2}:\d{2}$/.test(sumopodRes.expires_at)
          ? sumopodRes.expires_at
          : `${sumopodRes.expires_at.replace(" ", "T")}Z`)
      : new Date(Date.now() + 60 * 60 * 1000).toISOString();
    gatewayFee = sumopodRes.fee || 0;
    gatewayNetAmount = sumopodRes.net_amount || 0;
  }

  // --- Step 4: Update the claimed transaction row with payment details ---
  // Use customer's userId (not reseller) so customer sees invoice in their billing
  let transactionUserId = payload.userId;
  if (validCustomerId) {
    const [cust] = await db.select({ userId: customers.userId }).from(customers).where(eq(customers.id, validCustomerId));
    if (cust?.userId) transactionUserId = cust.userId;
  }
  const transactionData = {
    userId: transactionUserId,
    customerId: validCustomerId,
    type: payload.type,
    amount: String(payload.amount),
    currency: "IDR",
    paymentGateway: gateway,
    paymentId,
    orderId,
    paymentLinkUrl,
    expiresAt: new Date(formattedExpiresAt),
    liquidTransactionId: liquidTransactionId ? String(liquidTransactionId) : null,
    status: "pending_payment" as const,
    paymentStatus: "pending" as const,
    description: `Domain ${payload.type} - ${fullDomain} (${years} yr) - ${orderId}`,
    metadata: JSON.stringify({
      orderId,
      domainName: fullDomain,
      tld,
      years,
      type: payload.type,
      gateway,
      nameservers: payload.nameservers || [],
      autoRenew: payload.autoRenew || false,
      privacyProtection: payload.privacyProtection || false,
      // Transfer auth code must be persisted so the post-payment webhook can
      // execute the transfer with the correct EPP code. Without this, the
      // webhook sends auth_code:"" and the transfer always fails.
      authCode: payload.authCode || "",
      liquidOrderId,
      liquidTransactionId,
      liquidCustomerId: targetLiquidCustomerId,
      customerId: validCustomerId,
      domainId: payload.domainId,
      expiresAt: formattedExpiresAt,
      fee: gatewayFee,
      netAmount: gatewayNetAmount,
      ...duitkuExtra,
    }),
  };

  // A-4: we own the claim row (txId) — UPDATE it instead of inserting a new one.
  await db.update(transactions).set(transactionData).where(eq(transactions.id, txId));

  // Send invoice email (customer + operator) with the payment link. Best-effort:
  // a send failure must not break the order flow.
  const orderTypeLabel =
    payload.type === "register" ? "Pendaftaran Domain"
    : payload.type === "transfer" ? "Transfer Domain"
    : payload.type === "renew" ? "Perpanjangan Domain"
    : payload.type === "privacy" ? "WHOIS Protection"
    : "Domain";
  sendOrderNotification("order_invoice", user.email, {
    domainName: fullDomain,
    years,
    amount: `Rp ${Number(payload.amount).toLocaleString("id-ID")}`,
    orderId,
    paymentLinkUrl,
    orderTypeLabel,
  }).catch((e: any) => console.warn("[payments] order_invoice email failed (non-blocking):", e?.message || e));

  return {
    transaction_id: txId,
    transactionId: txId,
    order_id: orderId,
    orderId: orderId,
    payment_id: paymentId,
    paymentId,
    payment_link_url: paymentLinkUrl,
    paymentLinkUrl,
    amount: payload.amount,
    status: "pending_payment",
    expires_at: formattedExpiresAt,
    expiresAt: formattedExpiresAt,
    // Multi-gateway extras (frontend menampilkan instruksi sesuai jenis):
    gateway,
    ...(gateway === "duitku"
      ? {
          payment_url: paymentLinkUrl,
          va_number: duitkuExtra.vaNumber || "",
          qr_string: duitkuExtra.qrString || "",
          app_url: duitkuExtra.appUrl || "",
          channel: duitkuExtra.channel || "",
        }
      : {}),
  };
}

/**
 * Handle incoming webhook payload from Sumopod Payment Gateway
 * (multi-gateway: `gateway` menentukan filter kolom payment_gateway —
 *  orderId antar gateway diisolasi agar tidak saling menabrak).
 *
 * Public entrypoint: wraps the core processor so EVERY outcome (processed,
 * ignored, or refused) is durably recorded and any "needs attention" outcome
 * raises an operator alert. The webhook route ACKs with HTTP 200 even when an
 * event is refused, so without this wrapper a dropped payment is invisible.
 */
export interface ProcessPaymentOptions {
  /** Admin replay only: also reclaim a paid order parked in action_required.
   *  Passed in code, never derived from the (gateway-controlled) payload. */
  allowFromActionRequired?: boolean;
}

/**
 * Sumopod notification authenticated ONLY by the static `x-webhook-token`
 * (no valid Svix signature). A static token has no timestamp/nonce and can
 * leak, so the payload is untrusted: it is used solely to locate the order.
 * Truth (paid? how much?) comes from Sumopod's API using the paymentId WE
 * stored at checkout — never the payload's ids or amounts. Non-paid states are
 * ignored here; expiry is handled by sweepExpiredTransactions.
 */
export async function processUnsignedSumopodNotification(payload: any) {
  const data = payload?.data || payload || {};
  const eventType = payload?.event_type || payload?.type || payload?.event || null;
  const orderId = data?.order_id || data?.orderId || data?.reference_id || null;
  const paymentId = data?.payment_id || data?.paymentId || null;

  let tx: any = null;
  if (orderId) {
    [tx] = await db.select().from(transactions)
      .where(and(eq(transactions.paymentGateway, "sumopod"), eq(transactions.orderId, String(orderId))))
      .limit(1);
  }
  if (!tx && paymentId) {
    [tx] = await db.select().from(transactions)
      .where(and(eq(transactions.paymentGateway, "sumopod"), eq(transactions.paymentId, String(paymentId))))
      .limit(1);
  }
  if (!tx) {
    await reportPaymentOutcome({ orderId, paymentId, gateway: "sumopod", eventType, outcome: "transaction_not_found" });
    return { status: "transaction_not_found" };
  }
  if (tx.status === "completed") return { status: "ignored_already_completed" };

  const confirmation = await confirmPaymentAtGateway(tx);
  if (!confirmation.paid) {
    await reportPaymentOutcome({
      orderId: tx.orderId, paymentId: tx.paymentId, gateway: "sumopod", eventType,
      outcome: "unsigned_unconfirmed", detail: { reason: confirmation.reason },
    });
    return { status: "unsigned_unconfirmed" };
  }
  return processWebhookPayload({
    event_type: "payment.completed",
    data: { ...confirmation.data, order_id: tx.orderId, payment_id: tx.paymentId },
  }, "sumopod");
}

export async function processWebhookPayload(
  payload: any,
  gateway: "sumopod" | "duitku" = "sumopod",
  opts: ProcessPaymentOptions = {},
) {
  const eventType = payload?.event_type || payload?.type || payload?.event || null;
  const data = payload?.data || payload || {};
  const orderId = data?.order_id || data?.orderId || data?.reference_id || null;
  const paymentId = data?.payment_id || data?.paymentId || null;

  try {
    const result: any = await processWebhookPayloadCore(payload, gateway, opts);
    const outcome = String(result?.status || "unknown");
    await reportPaymentOutcome({
      orderId,
      paymentId,
      gateway,
      eventType,
      outcome,
      // Persist the amounts involved when the guard rejects, so a mismatch is
      // auditable from the DB instead of only from the log file.
      detail: outcome === "amount_mismatch"
        ? { received: { amount: data?.amount, fee: data?.fee, net_amount: data?.net_amount ?? data?.netAmount }, result }
        : (outcome === "error" ? { result } : undefined),
    });
    return result;
  } catch (err: any) {
    await reportPaymentOutcome({
      orderId,
      paymentId,
      gateway,
      eventType,
      outcome: "error",
      detail: { message: err?.message || String(err) },
    });
    throw err;
  }
}

async function processWebhookPayloadCore(
  payload: any,
  gateway: "sumopod" | "duitku" = "sumopod",
  opts: ProcessPaymentOptions = {},
) {
  const eventType = payload.event_type || payload.type || payload.event;
  const data = payload.data || payload;
  const orderId = data.order_id || data.orderId || data.reference_id;
  const paymentId = data.payment_id || data.paymentId;

  if (!orderId && !paymentId) {
    console.error("[sumopod webhook] Missing orderId/paymentId in payload", payload);
    return { status: "missing_order_id" };
  }

  // N16: exact-match lookup — orderId/paymentId match against dedicated columns only.
// LIKE on description was matching substring collisions across transactions.
  let tx: any = null;
  if (paymentId) {
    // Scoped to the gateway that sent the event: payment ids from different
    // gateways share one column and must never resolve each other's orders.
    const [byPayId] = await db.select().from(transactions)
      .where(and(eq(transactions.paymentGateway, gateway), eq(transactions.paymentId, paymentId)))
      .limit(1);
    tx = byPayId || null;
    // An event naming BOTH ids must name the same order — otherwise one paid
    // payment could be pointed at a different (unpaid) order.
    if (tx && orderId && tx.orderId && String(tx.orderId) !== String(orderId)) {
      console.error(`[webhook] payment_id ${paymentId} belongs to ${tx.orderId}, event names ${orderId} — refused`);
      return { status: "order_payment_mismatch" };
    }
  }

  if (!tx && orderId) {
    // Try the indexed orderId column (preferred)
    const [byOrderId] = await db.select().from(transactions)
      .where(and(eq(transactions.paymentGateway, gateway), eq(transactions.orderId, orderId)))
      .limit(1);
    tx = byOrderId || null;
  }

  if (!tx && orderId) {
    // Fallback: exact match on metadata.orderId (for rows inserted before the column existed)
    const [byMeta] = await db.select().from(transactions)
      .where(and(
        eq(transactions.paymentGateway, gateway),
        sql`JSON_UNQUOTE(JSON_EXTRACT(${transactions.metadata}, '$.orderId')) = ${orderId}`,
      ))
      .limit(1);
    tx = byMeta || null;
  }

  if (!tx && orderId) {
    const [byTxId] = await db.select().from(transactions)
      .where(and(eq(transactions.paymentGateway, gateway), eq(transactions.id, parseInt(String(orderId), 10) || -1)))
      .limit(1);
    tx = byTxId || null;
  }

  if (!tx) {
    console.error(`[sumopod webhook] Transaction not found for orderId '${orderId}' paymentId '${paymentId}'`);
    return { status: "transaction_not_found" };
  }

  // Payment-integrity guard (S2, parity with the Duitku callback): a
  // payment.completed event must correspond to the amount the order was created
  // with, otherwise an underpaid/partial "completed" webhook would still
  // provision the domain and deduct wholesale cost.
  //
  // NOTE: Sumopod bills its fee ON TOP of the requested amount, so the payload
  // `amount` is tx.amount + fee while `net_amount` equals tx.amount. Comparing
  // `amount` directly against tx.amount rejected every legitimate Sumopod
  // payment; reconcileWebhookAmount accepts any candidate that matches.
  const amountCheck = reconcileWebhookAmount(tx.amount, data);
  if (!amountCheck.ok) {
    console.warn(
      `[webhook] Amount mismatch for ${orderId || paymentId}: candidates=[${amountCheck.candidates.join(", ")}] db=${tx.amount}`,
    );
    return { status: "amount_mismatch" };
  }

  // Out-of-Order Webhook Guard
  if (eventType === "payment.failed" || eventType === "payment.expired" || eventType === "payment.cancelled" || eventType === "payment.canceled") {
    if (tx.paymentStatus === "completed" || tx.status === "completed" || tx.status === "processing_domain" || tx.status === "action_required") {
      return { status: "ignored_already_completed" };
    }
    const finalStatus = eventType.includes("cancel") ? "cancelled" : eventType === "payment.failed" ? "failed" : "expired";
    const updateRes: any = await db.update(transactions).set({
      paymentStatus: finalStatus as any,
      status: finalStatus as any,
    }).where(
      and(
        eq(transactions.id, tx.id),
        // Only an order that is still awaiting payment may become
        // failed/expired/cancelled. A paid order (incl. one parked in
        // action_required) must never be downgraded by a late/stale event —
        // the snapshot check above can be stale, so the WHERE is the guard.
        eq(transactions.status, "pending_payment"),
        or(isNull(transactions.paymentStatus), ne(transactions.paymentStatus, "completed")),
      )
    );

    if ((updateRes[0]?.affectedRows ?? 0) === 0) {
      return { status: "ignored_already_completed" };
    }

    // Only cancel domain record if this was a new registration order and the domain is still pending.
    // For renewal ("renew") or privacy ("privacy"), tx.domainId points to an already active domain
    // which must NEVER be cancelled due to an unpaid renewal/privacy invoice.
    if (tx.domainId && tx.type === "register") {
      await db.update(domains)
        .set({ status: finalStatus as any })
        .where(and(eq(domains.id, tx.domainId), eq(domains.status, "pending")));
    }

    // Notify customer + operator that the payment failed/expired/cancelled.
    const emailType: "payment_expired" | "payment_failed" =
      finalStatus === "expired" ? "payment_expired"
      : finalStatus === "failed" ? "payment_failed"
      : "payment_failed"; // cancelled → treat as failed notification
    const [txUser] = await db.select({ email: users.email }).from(users).where(eq(users.id, tx.userId)).limit(1);
    let metaName = "";
    try { metaName = (typeof tx.metadata === "string" ? JSON.parse(tx.metadata) : tx.metadata)?.domainName || ""; } catch {}
    sendOrderNotification(emailType, txUser?.email, {
      domainName: metaName || "",
      orderId: tx.orderId || "",
    }).catch((e: any) => console.warn(`[payments] ${emailType} email failed (non-blocking):`, e?.message || e));

    return { status: `updated_${finalStatus}` };
  }

  if (eventType !== "payment.completed" && eventType !== "payment.success" && eventType !== "payment_completed") {
    return { status: "ignored_event_type" };
  }

  // Race Condition Fix: Idempotency Guard
  // Allow reclaim from pending_payment, or from expired/failed when the money
  // never arrived (e.g. auto-expire fired before the Sumopod webhook). A row
  // that is already PAID (payment_status=completed) but parked in
  // expired/failed/action_required is NOT re-provisioned by a webhook/poll —
  // that path used to re-run register/renew on every status poll. Only an
  // explicit admin replay may reclaim action_required.
  // processingStartedAt marks when THIS attempt began, so the stuck-row
  // recovery measures processing time, not order age.
  const processingStartedAt = Date.now();
  const reclaimResult: any = await db
    .update(transactions)
    .set({
      paymentStatus: "completed",
      status: "processing_domain",
      metadata: sql`CASE WHEN JSON_VALID(${transactions.metadata}) THEN JSON_SET(${transactions.metadata}, '$.processingStartedAt', ${processingStartedAt}) ELSE ${transactions.metadata} END`,
    })
    .where(
      and(
        eq(transactions.id, tx.id),
        or(
          eq(transactions.status, "pending_payment"),
          and(
            inArray(transactions.status, ["expired", "failed"]),
            or(isNull(transactions.paymentStatus), ne(transactions.paymentStatus, "completed")),
          ),
          ...(opts.allowFromActionRequired ? [eq(transactions.status, "action_required")] : []),
        ) as any
      )
    );

  const affectedRows = reclaimResult[0]?.affectedRows ?? reclaimResult?.affectedRows ?? 0;
  // Whoever wins the CAS (→ processing_domain) processes the payment;
  // a concurrent duplicate webhook/poll that loses must bail regardless of its stale read.
  if (affectedRows === 0) {
    return { status: "already_processing" };
  }

  if (!tx.metadata) {
    return { status: "missing_metadata" };
  }

  let meta: any;
  try {
    meta = typeof tx.metadata === "string" ? JSON.parse(tx.metadata) : tx.metadata;
  } catch (e) {
    return { status: "invalid_metadata" };
  }
  // Keep the marker if a branch below rewrites metadata wholesale.
  meta.processingStartedAt = processingStartedAt;

  // Resolve reseller credentials
  const [user] = await db.select().from(users).where(eq(users.id, tx.userId));
  if (!user) return { status: "user_not_found" };

  const webhookCreds = await resolveResellerCreds(tx.userId);
  const resellerId = webhookCreds.resellerId;
  const apiKey = webhookCreds.apiKey;

  const liquid = new LiquidClient(resellerId, apiKey);

  let liquidTransactionId = meta.liquidTransactionId;
  const liquidCustomerId = meta.liquidCustomerId;
  let liquidOrderId = meta.liquidOrderId;
  const targetLocalCustomerId: number | null = meta.customerId || tx.customerId || null;

  // Fallback 1: search for pending transactions if we don't have a transaction ID
  if (!liquidTransactionId && liquidCustomerId) {
    try {
      const txList = await liquid.listCustomerTransactions(liquidCustomerId, true);
      const pendingList = Array.isArray(txList) ? txList : txList?.data || txList?.transactions || [];
      if (pendingList.length > 0) {
        liquidTransactionId = String(pendingList[0]?.transaction_id || pendingList[0]?.invoice_id || pendingList[0]?.id || "");
      }
    } catch {}
  }

  // Execute domain action on Resellercamp using invoice_option: "no_invoice"
  // This deducts wholesale cost from reseller balance while customer paid retail price via Sumopod.
  try {
    if (meta.type === "register") {
      const liquidRes = await liquid.registerDomain({
        domain_name: meta.domainName,
        years: meta.years || 1,
        ns: (meta.nameservers || []).join(","),
        customer_id: liquidCustomerId,
        privacy_protection: meta.privacyProtection || false,
        invoice_option: "no_invoice",
      });
      liquidOrderId = typeof liquidRes === "string" ? liquidRes : liquidRes?.order_id || liquidRes?.id || null;
      liquidTransactionId = String(
        liquidRes?.transaction_id || liquidRes?.invoice_id || liquidRes?.entity_id || liquidRes?.id || liquidRes?.data?.transaction_id || liquidRes?.data?.invoice_id || ""
      ) || null;

      const [existingDomain] = await db.select().from(domains).where(eq(domains.domainName, meta.domainName));
      if (existingDomain) {
        await db.update(domains).set({
          userId: tx.userId,
          customerId: targetLocalCustomerId || existingDomain.customerId,
          status: "active",
          liquidOrderId: liquidOrderId ? String(liquidOrderId) : existingDomain.liquidOrderId,
          autoRenew: meta.autoRenew ? 1 : existingDomain.autoRenew,
          privacyProtection: meta.privacyProtection ? 1 : existingDomain.privacyProtection,
          nameservers: meta.nameservers || existingDomain.nameservers,
        }).where(eq(domains.id, existingDomain.id));
      } else {
        await db.insert(domains).values({
          userId: tx.userId,
          customerId: targetLocalCustomerId,
          domainName: meta.domainName,
          tld: meta.tld || meta.domainName.split(".").slice(1).join("."),
          years: meta.years || 1,
          status: "active",
          autoRenew: meta.autoRenew ? 1 : 0,
          privacyProtection: meta.privacyProtection ? 1 : 0,
          liquidOrderId: liquidOrderId ? String(liquidOrderId) : null,
          nameservers: meta.nameservers || [],
        }).onDuplicateKeyUpdate({
          set: {
            userId: tx.userId,
            customerId: targetLocalCustomerId || sql`${domains.customerId}`,
            status: "active",
            liquidOrderId: liquidOrderId ? String(liquidOrderId) : sql`${domains.liquidOrderId}`,
            autoRenew: meta.autoRenew ? 1 : sql`${domains.autoRenew}`,
            privacyProtection: meta.privacyProtection ? 1 : sql`${domains.privacyProtection}`,
          }
        });
      }
    } else if (meta.type === "transfer") {
      const liquidRes = await liquid.transferDomain({
        domain_name: meta.domainName,
        auth_code: meta.authCode || "",
        customer_id: liquidCustomerId,
        invoice_option: "no_invoice",
      });
      liquidOrderId = typeof liquidRes === "string" ? liquidRes : liquidRes?.order_id || liquidRes?.id || null;
      liquidTransactionId = String(
        liquidRes?.transaction_id || liquidRes?.invoice_id || liquidRes?.entity_id || liquidRes?.id || ""
      ) || null;

      const [existingDomain] = await db.select().from(domains).where(eq(domains.domainName, meta.domainName));
      const existingIsForeignLive = !!existingDomain
        && existingDomain.userId !== tx.userId
        && existingDomain.status !== "cancelled"
        && existingDomain.status !== "transferred";
      if (existingIsForeignLive) {
        // orderTransferDomain refuses domains still managed here; if one slipped
        // in between order and payment, never hand another user's live row to
        // the orderer just because a transfer was *initiated*. Leave it for an
        // operator to reconcile.
        console.error(`[payments] transfer ${tx.orderId}: ${meta.domainName} is still owned by user ${existingDomain.userId} (status ${existingDomain.status}); local ownership NOT reassigned to user ${tx.userId}.`);
      } else if (existingDomain) {
        await db.update(domains).set({
          userId: tx.userId,
          customerId: targetLocalCustomerId || existingDomain.customerId,
          status: "pending",
          liquidOrderId: liquidOrderId ? String(liquidOrderId) : existingDomain.liquidOrderId,
          autoRenew: meta.autoRenew ? 1 : existingDomain.autoRenew,
          privacyProtection: meta.privacyProtection ? 1 : existingDomain.privacyProtection,
          nameservers: meta.nameservers || existingDomain.nameservers,
        }).where(eq(domains.id, existingDomain.id));
      } else {
        await db.insert(domains).values({
          userId: tx.userId,
          customerId: targetLocalCustomerId,
          domainName: meta.domainName,
          tld: meta.tld || meta.domainName.split(".").slice(1).join("."),
          years: meta.years || 1,
          status: "pending",
          autoRenew: meta.autoRenew ? 1 : 0,
          privacyProtection: meta.privacyProtection ? 1 : 0,
          liquidOrderId: liquidOrderId ? String(liquidOrderId) : null,
          nameservers: meta.nameservers || [],
        }).onDuplicateKeyUpdate({
          set: {
            userId: tx.userId,
            customerId: targetLocalCustomerId || sql`${domains.customerId}`,
            status: "pending",
            liquidOrderId: liquidOrderId ? String(liquidOrderId) : sql`${domains.liquidOrderId}`,
            autoRenew: meta.autoRenew ? 1 : sql`${domains.autoRenew}`,
            privacyProtection: meta.privacyProtection ? 1 : sql`${domains.privacyProtection}`,
          }
        });
      }
    } else if (meta.type === "renew") {
      const domainId = meta.domainId || tx.domainId;
      if (domainId) {
        const [targetDomain] = await db.select().from(domains).where(eq(domains.id, domainId));
        if (targetDomain) {
          const liquidRes = await liquid.renewDomain(
            String(targetDomain.liquidOrderId || targetDomain.domainName),
            meta.years || 1,
            "no_invoice",
            targetDomain.expiryDate,
            Boolean(meta.privacyProtection)
          );
          liquidOrderId = typeof liquidRes === "string" ? liquidRes : liquidRes?.order_id || liquidRes?.id || null;

          const yearsToAdd = meta.years || 1;
          if (meta.yearsRenewed !== yearsToAdd) {
            meta.yearsRenewed = yearsToAdd;
            await db.update(transactions)
              .set({ metadata: JSON.stringify(meta) })
              .where(and(eq(transactions.id, tx.id), sql`JSON_EXTRACT(${transactions.metadata}, '$.yearsRenewed') IS NULL`));

            const domainUpdate: Record<string, any> = {
              years: sql`${domains.years} + ${yearsToAdd}`,
              status: "active",
            };
            if (meta.privacyProtection) {
              domainUpdate.privacyProtection = 1;
            }

            try {
              const updatedInfo: any = await liquid.getDomain(targetDomain.liquidOrderId || targetDomain.domainName);
              if (updatedInfo?.expiry_date) {
                domainUpdate.expiryDate = String(updatedInfo.expiry_date).split(" ")[0];
              }
            } catch {}
            // Fallback: if the Resellercamp refresh failed (or returned no
            // expiry), derive the new expiry from the local one + years so the
            // local record never goes stale after a successful renewal.
            if (!domainUpdate.expiryDate) {
              const derived = addYearsToDate(targetDomain.expiryDate, yearsToAdd);
              if (derived) domainUpdate.expiryDate = derived;
            }

            await db.update(domains)
              .set(domainUpdate)
              .where(eq(domains.id, domainId));
          }
        }
      }
    }

    if (meta.type === "register" || meta.type === "transfer") {
      const [existingDomain] = await db.select().from(domains).where(eq(domains.domainName, meta.domainName));
      if (!existingDomain) {
        await db.insert(domains).values({
          userId: tx.userId,
          customerId: targetLocalCustomerId,
          domainName: meta.domainName,
          tld: meta.tld || meta.domainName.split(".").slice(1).join("."),
          years: meta.years || 1,
          status: "active",
          autoRenew: meta.autoRenew ? 1 : 0,
          privacyProtection: meta.privacyProtection ? 1 : 0,
          liquidOrderId: liquidOrderId ? String(liquidOrderId) : null,
          nameservers: meta.nameservers || [],
        }).onDuplicateKeyUpdate({ set: { domainName: sql`${domains.domainName}` } });
      }
    } else if (meta.type === "privacy") {
      // Privacy purchases skip Resellercamp order creation — call buyPrivacyProtection now
      const domainId = meta.domainId || tx.domainId;
      if (domainId) {
        const [targetDomain] = await db.select().from(domains).where(eq(domains.id, domainId));
        if (targetDomain) {
          let domainRef = String(targetDomain.liquidOrderId || "").trim();
          if (!domainRef || !/^\d+$/.test(domainRef)) {
            if (targetDomain.domainName) {
              try {
                const item: any = await liquid.getDomain(targetDomain.domainName);
                const orderId = String(item?.domain_id || item?.order_id || item?.id || "");
                if (orderId) {
                  domainRef = orderId;
                  await db.update(domains).set({ liquidOrderId: orderId }).where(eq(domains.id, targetDomain.id));
                }
              } catch {}
            }
          }
          if (!domainRef) domainRef = String(targetDomain.domainName || domainId);

          await liquid.buyPrivacyProtection(domainRef, "no_invoice");
          try {
            await liquid.enablePrivacyProtection(domainRef);
          } catch (e) {
            console.warn(`[payments.service] Auto-enable privacy protection after purchase warning:`, e);
          }
          await db.update(domains).set({ privacyProtection: 1 }).where(eq(domains.id, domainId));
        }
      }
    }
    // NOTE: renewal is handled entirely in the `meta.type === "renew"` branch
    // above (Resellercamp renewDomain call + years bump + expiry refresh). A
    // second `renew` branch was previously duplicated here and only survived
    // because of the N6 yearsRenewed idempotency guard; it has been removed to
    // avoid a fragile double-bump path.

    // CAS: only settle the row this attempt owns (or one the stuck-recovery
    // parked meanwhile) — never resurrect a row another path already settled.
    await db.update(transactions).set({ status: "completed" }).where(and(
      eq(transactions.id, tx.id),
      inArray(transactions.status, ["processing_domain", "action_required"]),
    ));
    console.log(`[sumopod webhook] Transaction ${tx.id} completed for ${meta.domainName}`);

    // Send payment-success email (customer + operator). Best-effort.
    sendOrderNotification("payment_success", user.email, {
      domainName: meta.domainName || "",
      orderId: tx.orderId || meta.orderId || "",
      amount: `Rp ${Number(tx.amount).toLocaleString("id-ID")}`,
    }).catch((e: any) => console.warn("[payments] payment_success email failed (non-blocking):", e?.message || e));

    // Invalidate domain availability search cache
    try {
      const { invalidateDomainSearchCache } = await import("../domains/domains.service");
      invalidateDomainSearchCache(meta.domainName);
    } catch {}

    return { status: "processed_successfully" };
  } catch (err: any) {
    console.error(`[sumopod webhook] Error paying Resellercamp invoice for ${meta.domainName}:`, err?.message || err);

    // Enrich metadata with lastError for audit trail
    let metaObj: any = {};
    try { metaObj = typeof tx.metadata === "string" ? JSON.parse(tx.metadata) : tx.metadata || {}; } catch {}
    metaObj.lastError = err?.message || String(err);

    // Fallback: probe Resellercamp to see what the actual wholesale transaction status is.
    // The Resellercamp invoice may have already been paid, cancelled, refunded, or expired — in which case
    // our local row shouldn't sit at "action_required" forever. Map Resellercamp status → internal status
    // and reconcile. Only fall back to "action_required" if the Resellercamp invoice is still pending
    // (i.e. Sumopod paid but Resellercamp has not actually settled).
    const liquidStatusMap: Record<string, { status: string; paymentStatus: string }> = {
      paid: { status: "completed", paymentStatus: "completed" },
      completed: { status: "completed", paymentStatus: "completed" },
      success: { status: "completed", paymentStatus: "completed" },
      done: { status: "completed", paymentStatus: "completed" },
      approved: { status: "completed", paymentStatus: "completed" },
      cancelled: { status: "cancelled", paymentStatus: "cancelled" },
      canceled: { status: "cancelled", paymentStatus: "cancelled" },
      refund: { status: "cancelled", paymentStatus: "cancelled" },
      refunded: { status: "cancelled", paymentStatus: "cancelled" },
      expired: { status: "expired", paymentStatus: "expired" },
      timeout: { status: "expired", paymentStatus: "expired" },
      failed: { status: "failed", paymentStatus: "failed" },
      rejected: { status: "failed", paymentStatus: "failed" },
      pending: { status: "action_required", paymentStatus: "pending" },
      unpaid: { status: "action_required", paymentStatus: "pending" },
      processing: { status: "action_required", paymentStatus: "pending" },
    };

    // The customer HAS paid (the reclaim above set payment_status=completed).
    // The Resellercamp status describes the WHOLESALE invoice, not the
    // customer's payment, so it must never downgrade payment_status, and any
    // outcome other than "paid upstream" means paid-but-not-provisioned →
    // action_required for retry / operator (refund) — never expired/failed,
    // which webhooks and status polls would reclaim and provision again.
    let resolvedStatus = "action_required";
    let probed = false;

    if (liquidTransactionId) {
      try {
        const probedTxn = await liquid.getTransaction(liquidTransactionId);
        const rawStatus = String(probedTxn?.status || "").toLowerCase();
        const mapped = liquidStatusMap[rawStatus];
        if (mapped) {
          resolvedStatus = mapped.status === "completed" ? "completed" : "action_required";
          probed = true;
          metaObj.reconciledFromLiquidStatus = rawStatus;
          console.log(`[sumopod webhook] Reconciled tx ${tx.id} status → ${resolvedStatus} (Resellercamp reported '${rawStatus}')`);
        }
      } catch (probeErr: any) {
        console.warn(`[sumopod webhook] Liquid status probe failed for tx ${tx.id}:`, probeErr?.message || probeErr);
      }
    }

    metaObj.statusProbeAt = new Date().toISOString();
    metaObj.statusProbed = probed;
    const updatedMetaStr = JSON.stringify(metaObj);

    await db.update(transactions).set({
      status: resolvedStatus as any,
      metadata: updatedMetaStr,
    }).where(and(
      eq(transactions.id, tx.id),
      // An upstream-confirmed success must also settle a row the stuck
      // recovery parked in action_required meanwhile (same as the success
      // path) — otherwise the retry sweeper provisions it a second time.
      // A failure only updates the row this attempt still owns, so it never
      // overwrites the retry sweeper's metadata (retryCount).
      resolvedStatus === "completed"
        ? inArray(transactions.status, ["processing_domain", "action_required"])
        : eq(transactions.status, "processing_domain"),
    ));

    // Only a confirmed upstream success touches the domain row. A failed
    // renew/privacy must not flip an ACTIVE domain to expired/cancelled, and
    // `action_required` is not a valid domains.status value.
    if (tx.domainId && resolvedStatus === "completed") {
      await db.update(domains).set({ status: "active" }).where(eq(domains.id, tx.domainId));
    }

    return { status: resolvedStatus === "action_required" ? "action_failed" : `reconciled_${resolvedStatus}`, error: err?.message || String(err) };
  }
}
