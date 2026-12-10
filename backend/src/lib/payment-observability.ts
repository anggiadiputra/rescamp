import { db } from "../db";
import { paymentEvents, transactions } from "../db/schema";
import { and, eq, or, sql } from "drizzle-orm";
import { sendEmail } from "./email";

/**
 * Payment observability: every processed payment event is recorded, every
 * "needs attention" outcome raises an alert, and rejected events that carry
 * enough information to retry are queued for automatic replay.
 *
 * Why all three: the Sumopod webhook ACKs with HTTP 200 even when it REFUSES an
 * event, so a silently dropped payment leaves no trace in the HTTP logs and no
 * retry from the provider. That combination turned a validation bug into a
 * permanently stuck order. Recording + alerting + retrying at the application
 * level is the structural fix.
 */

// Outcomes that mean "a human should look at this" (money may have moved but the
// order did not complete). Deliberately excludes benign/idempotent outcomes.
const ALERT_OUTCOMES = new Set([
  "amount_mismatch",
  "transaction_not_found",
  "missing_metadata",
  "invalid_metadata",
  "user_not_found",
  "error",
  "stuck_alert",
  "rejected_payment_unresolved",
]);

// Outcomes worth retrying automatically: the event was refused for a reason that
// a fixed guard or a later arriving record might resolve. Never auto-retry an
// amount mismatch — that is the underpayment signal and must stay rejected.
const RETRYABLE_OUTCOMES = new Set([
  "transaction_not_found",
  "missing_metadata",
  "invalid_metadata",
  "user_not_found",
]);

const MAX_AUTO_RETRIES = 3;
const RETRY_WINDOW_MS = 24 * 60 * 60 * 1000; // do not resurrect day-old events

export function severityForOutcome(outcome: string): "info" | "warn" | "critical" {
  if (outcome === "processed_successfully" || outcome.startsWith("updated_") || outcome.startsWith("ignored") || outcome === "already_processing") {
    return "info";
  }
  if (outcome === "amount_mismatch" || outcome === "error") return "critical";
  return "warn";
}

/**
 * Persist one processed event. Never throws — observability must not break the
 * payment flow it is observing.
 */
export async function recordPaymentEvent(args: {
  orderId?: string | null;
  paymentId?: string | null;
  gateway?: string | null;
  eventType?: string | null;
  outcome: string;
  detail?: any;
}): Promise<void> {
  try {
    const severity = severityForOutcome(args.outcome);
    let detailStr: string | null = null;
    if (args.detail !== undefined && args.detail !== null) {
      detailStr = typeof args.detail === "string" ? args.detail : JSON.stringify(args.detail);
      if (detailStr && detailStr.length > 4000) detailStr = detailStr.slice(0, 4000);
    }
    await db.insert(paymentEvents).values({
      orderId: args.orderId || null,
      paymentId: args.paymentId || null,
      gateway: args.gateway || null,
      eventType: args.eventType || null,
      outcome: args.outcome,
      severity,
      detail: detailStr,
    });
  } catch (e: any) {
    console.warn("[payment-events] failed to record event:", e?.message || e);
  }
}

/**
 * Alert the operators about an event that needs attention. Best-effort and
 * de-duplicated: one alert per (order, outcome) per hour, so a webhook flood or
 * a retrying gateway cannot spam the inbox.
 */
export async function alertPaymentIssue(args: {
  orderId?: string | null;
  paymentId?: string | null;
  outcome: string;
  detail?: any;
}): Promise<void> {
  try {
    if (!ALERT_OUTCOMES.has(args.outcome)) return;

    // De-dupe window.
    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
    const recent = await db
      .select({ id: paymentEvents.id })
      .from(paymentEvents)
      .where(and(
        eq(paymentEvents.outcome, args.outcome),
        sql`COALESCE(${paymentEvents.orderId}, '') = ${args.orderId || ""}`,
        sql`${paymentEvents.createdAt} > ${oneHourAgo}`,
      ))
      .limit(2);
    if (recent.length > 1) return; // the row we just wrote + an earlier one

    const { users } = await import("../db/schema");
    const admins = await db.select({ email: users.email }).from(users).where(eq(users.role, "admin"));
    const detailStr = args.detail === undefined ? "" : (typeof args.detail === "string" ? args.detail : JSON.stringify(args.detail));
    const subjectNote = `[PAYMENT ALERT] ${args.outcome} — order ${args.orderId || args.paymentId || "?"}`;

    for (const a of admins) {
      if (!a.email) continue;
      await sendEmail(a.email, "payment_alert", {
        outcome: args.outcome,
        orderId: args.orderId || "",
        paymentId: args.paymentId || "",
        detail: detailStr.slice(0, 800),
        subjectNote,
      }).catch((e: any) => console.warn("[payment-alert] send failed (non-blocking):", e?.message || e));
    }
  } catch (e: any) {
    console.warn("[payment-alert] failed:", e?.message || e);
  }
}

/** Record + alert in one call (the common path from the webhook processor). */
export async function reportPaymentOutcome(args: {
  orderId?: string | null;
  paymentId?: string | null;
  gateway?: string | null;
  eventType?: string | null;
  outcome: string;
  detail?: any;
}): Promise<void> {
  await recordPaymentEvent(args);
  await alertPaymentIssue({
    orderId: args.orderId,
    paymentId: args.paymentId,
    outcome: args.outcome,
    detail: args.detail,
  });
}

/**
 * Watchdog: find paid-but-stuck orders — money was received (payment_status is
 * completed OR the gateway reports the payment paid) but the domain was never
 * provisioned (no domain_id / non-terminal status) older than `minAgeMinutes`.
 *
 * This is the safety net for the exact failure mode where a provider ACKs with
 * 200 and never retries: nothing else in the system notices the order is stuck.
 */
export async function findStuckPaidOrders(minAgeMinutes = 30, limit = 50) {
  const cutoff = new Date(Date.now() - minAgeMinutes * 60 * 1000);
  return db
    .select({
      id: transactions.id,
      orderId: transactions.orderId,
      paymentId: transactions.paymentId,
      status: transactions.status,
      paymentStatus: transactions.paymentStatus,
      amount: transactions.amount,
      domainId: transactions.domainId,
      createdAt: transactions.createdAt,
    })
    .from(transactions)
    .where(and(
      // Money is in …
      eq(transactions.paymentStatus, "completed"),
      // … but the order never reached a settled state.
      or(
        eq(transactions.status, "pending_payment"),
        eq(transactions.status, "processing_domain"),
        eq(transactions.status, "action_required"),
      ),
      sql`${transactions.createdAt} < ${cutoff}`,
    ))
    .limit(limit);
}

/**
 * Re-process stuck paid orders that are safe to retry (i.e. not currently
 * mid-flight elsewhere). Returns the ids it touched so the caller can log them.
 * The per-order CAS inside processWebhookPayload makes concurrent runs safe.
 */
export async function replayStuckPaidOrders(minAgeMinutes = 30): Promise<Array<{ id: number; orderId: string | null; result: string }>> {
  const stuck = await findStuckPaidOrders(minAgeMinutes);
  const out: Array<{ id: number; orderId: string | null; result: string }> = [];
  if (stuck.length === 0) return out;

  const { processWebhookPayload } = await import("../modules/payments/payments.service");

  for (const tx of stuck) {
    // Only auto-retry orders whose events were refused for a retryable reason.
    // An order stuck because of a hard underpayment must NOT be auto-provisioned.
    const retryable = await db
      .select({ id: paymentEvents.id })
      .from(paymentEvents)
      .where(and(
        sql`COALESCE(${paymentEvents.orderId}, '') = ${tx.orderId || ""}`,
        sql`${paymentEvents.outcome} IN ('transaction_not_found','missing_metadata','invalid_metadata','user_not_found','amount_mismatch')`,
      ))
      .limit(1);

    if (retryable.length > 0) {
      // amount_mismatch is surfaced for a human, never auto-replayed here.
      const isMismatch = await db
        .select({ id: paymentEvents.id })
        .from(paymentEvents)
        .where(and(
          sql`COALESCE(${paymentEvents.orderId}, '') = ${tx.orderId || ""}`,
          eq(paymentEvents.outcome, "amount_mismatch"),
        ))
        .limit(1);
      if (isMismatch.length > 0) {
        out.push({ id: tx.id, orderId: tx.orderId, result: "skipped_amount_mismatch" });
        continue;
      }
    }

    try {
      const meta = await db.select({ metadata: transactions.metadata }).from(transactions).where(eq(transactions.id, tx.id)).limit(1);
      const raw = meta[0]?.metadata;
      let parsed: any = {};
      try { parsed = typeof raw === "string" ? JSON.parse(raw) : raw || {}; } catch {}
      const fee = Number(parsed?.fee || 0);
      const amount = Number(tx.amount);

      const res = await processWebhookPayload({
        event_type: "payment.completed",
        data: {
          payment_id: tx.paymentId,
          order_id: tx.orderId,
          amount: amount + fee,
          fee,
          net_amount: amount,
          status: "completed",
          _autoReplay: true,
        },
      }, "sumopod");
      out.push({ id: tx.id, orderId: tx.orderId, result: (res as any)?.status || "unknown" });
    } catch (e: any) {
      out.push({ id: tx.id, orderId: tx.orderId, result: `error:${e?.message || e}` });
    }
  }
  return out;
}

/**
 * Watchdog #2 — the class of failure that actually happened.
 *
 * When a webhook event is REFUSED (e.g. amount_mismatch), the transaction is
 * left at payment_status='pending' / status='pending_payment': our DB never
 * learns money moved, so `findStuckPaidOrders` (which keys on
 * payment_status='completed') cannot see it. The only durable evidence is the
 * payment_events row. This finds orders that have a needs-attention event but
 * are still unsettled, so the initial one-shot alert cannot be the only signal.
 */
export async function findUnresolvedRejectedPayments(minAgeMinutes = 60, limit = 50) {
  const cutoff = new Date(Date.now() - minAgeMinutes * 60 * 1000);
  return db
    .select({
      id: transactions.id,
      orderId: transactions.orderId,
      paymentId: transactions.paymentId,
      status: transactions.status,
      paymentStatus: transactions.paymentStatus,
      amount: transactions.amount,
      createdAt: transactions.createdAt,
    })
    .from(transactions)
    .where(and(
      sql`(${transactions.paymentId} IS NOT NULL AND ${transactions.paymentId} <> '')`,
      or(eq(transactions.status, "pending_payment"), eq(transactions.status, "expired"), eq(transactions.status, "failed")),
      sql`${transactions.createdAt} < ${cutoff}`,
      sql`EXISTS (
        SELECT 1 FROM payment_events pe
        WHERE pe.order_id = ${transactions.orderId}
          AND pe.severity IN ('warn','critical')
      )`,
    ))
    .limit(limit);
}

/**
 * Sweep #2 driver: re-alert (de-duped to once per 6h per order) on orders whose
 * payment event was refused and which are still unsettled. Persistent signal so
 * a missed alert cannot mean a permanently silent failure.
 */
export async function sweepUnresolvedRejectedPayments(): Promise<void> {
  try {
    const rows = await findUnresolvedRejectedPayments(60);
    for (const tx of rows) {
      const alreadyAlerted = await db
        .select({ id: paymentEvents.id })
        .from(paymentEvents)
        .where(and(
          sql`COALESCE(${paymentEvents.orderId}, '') = ${tx.orderId || ""}`,
          eq(paymentEvents.outcome, "rejected_payment_unresolved"),
          sql`${paymentEvents.createdAt} > ${new Date(Date.now() - 6 * 60 * 60 * 1000)}`,
        ))
        .limit(1);
      if (alreadyAlerted.length > 0) continue;

      let lastEvent: any = null;
      try {
        const evs = await db
          .select({ outcome: paymentEvents.outcome, detail: paymentEvents.detail, createdAt: paymentEvents.createdAt })
          .from(paymentEvents)
          .where(sql`COALESCE(${paymentEvents.orderId}, '') = ${tx.orderId || ""}`)
          .orderBy(sql`${paymentEvents.createdAt} DESC`)
          .limit(1);
        lastEvent = evs[0] || null;
      } catch {}

      await recordPaymentEvent({
        orderId: tx.orderId,
        paymentId: tx.paymentId,
        gateway: "sumopod",
        outcome: "rejected_payment_unresolved",
        detail: { status: tx.status, amount: tx.amount, lastEvent },
      });
      await alertPaymentIssue({
        orderId: tx.orderId,
        paymentId: tx.paymentId,
        outcome: "rejected_payment_unresolved",
        detail: `Order ${tx.orderId} (Rp${tx.amount}) masih ${tx.status} dan pembayarannya pernah ditolak (${lastEvent?.outcome || "unknown"}). Periksa apakah customer sudah membayar.`,
      });
    }
  } catch (e: any) {
    console.warn("[rejected-sweep] failed:", e?.message || e);
  }
}

/**
 * Admin: paginated payment event log for the monitoring page.
 * `onlyIssues` filters to warn/critical rows (what actually needs eyes).
 */
export async function listPaymentEvents(opts: {
  page?: number;
  perPage?: number;
  onlyIssues?: boolean;
  orderId?: string;
}) {
  const page = Math.max(1, Number(opts.page) || 1);
  const perPage = Math.min(100, Math.max(1, Number(opts.perPage) || 20));
  const offset = (page - 1) * perPage;

  const filters: any[] = [];
  if (opts.onlyIssues) filters.push(sql`${paymentEvents.severity} IN ('warn','critical')`);
  if (opts.orderId) filters.push(sql`COALESCE(${paymentEvents.orderId},'') = ${opts.orderId}`);
  const where = filters.length ? and(...filters) : undefined;

  // COUNT(*) OVER() gives the total in the same round trip as the page.
  const rows = await db
    .select({
      id: paymentEvents.id,
      orderId: paymentEvents.orderId,
      paymentId: paymentEvents.paymentId,
      gateway: paymentEvents.gateway,
      eventType: paymentEvents.eventType,
      outcome: paymentEvents.outcome,
      severity: paymentEvents.severity,
      detail: paymentEvents.detail,
      createdAt: paymentEvents.createdAt,
      total: sql<number>`COUNT(*) OVER()`,
    })
    .from(paymentEvents)
    .where(where as any)
    .orderBy(sql`${paymentEvents.createdAt} DESC, ${paymentEvents.id} DESC`)
    .limit(perPage)
    .offset(offset);

  const total = rows.length > 0 ? Number(rows[0]?.total ?? 0) : 0;
  return {
    data: rows.map(({ total: _t, ...r }) => r),
    meta: { page, perPage, total, totalPages: Math.max(1, Math.ceil(total / perPage)) },
  };
}

/** Admin: headline counters for the monitoring page. */
export async function getPaymentEventStats() {
  const [row] = await db
    .select({
      total: sql<number>`COUNT(*)`,
      critical: sql<number>`SUM(${paymentEvents.severity} = 'critical')`,
      warn: sql<number>`SUM(${paymentEvents.severity} = 'warn')`,
      last24h: sql<number>`SUM(${paymentEvents.createdAt} > ${new Date(Date.now() - 24 * 60 * 60 * 1000)})`,
    })
    .from(paymentEvents);

  const stuck = await findUnresolvedRejectedPayments(60);
  return {
    total: Number(row?.total || 0),
    critical: Number(row?.critical || 0),
    warn: Number(row?.warn || 0),
    last24h: Number(row?.last24h || 0),
    unresolved: stuck.length,
  };
}

/**
 * Ask the gateway itself whether `tx` was paid. The admin replay used to forge a
 * "completed" event with amounts copied from our own row, which always passed
 * the amount guard — one click provisioned an unpaid or underpaid order.
 *
 * Returns the gateway-reported amount fields so the normal amount guard in
 * processWebhookPayload judges the replay against what was actually paid.
 */
export async function confirmPaymentAtGateway(tx: {
  orderId: string | null;
  paymentId: string | null;
  paymentGateway: string | null;
}): Promise<{ paid: boolean; reason?: string; data?: Record<string, any> }> {
  const gateway = tx.paymentGateway === "duitku" ? "duitku" : "sumopod";
  try {
    if (gateway === "duitku") {
      if (!tx.orderId) return { paid: false, reason: "order tanpa orderId" };
      const { DuitkuClient } = await import("./duitku");
      const st = await new DuitkuClient().checkStatus(tx.orderId);
      if (st.statusCode !== "00") {
        return { paid: false, reason: `Duitku melaporkan status ${st.statusCode || "?"} (${st.statusMessage || "-"})` };
      }
      return { paid: true, data: { amount: st.amount, payment_id: st.reference || tx.paymentId } };
    }

    if (!tx.paymentId) return { paid: false, reason: "order belum punya paymentId Sumopod" };
    const { sumopodClient } = await import("./sumopod");
    const raw = await sumopodClient.getPayment(tx.paymentId);
    const detail = raw?.data && typeof raw.data === "object" ? raw.data : raw;
    const st = String(detail?.status || "").toUpperCase();
    if (!["COMPLETED", "PAID", "SUCCESS"].includes(st)) {
      return { paid: false, reason: raw ? `Sumopod melaporkan status ${st || "?"}` : "Sumopod tidak dapat dihubungi" };
    }
    const data: Record<string, any> = { payment_id: tx.paymentId };
    for (const k of ["amount", "fee", "net_amount", "netAmount"]) {
      if (detail?.[k] != null) data[k] = detail[k];
    }
    return { paid: true, data };
  } catch (e: any) {
    return { paid: false, reason: `gagal cek status ke gateway: ${e?.message || e}` };
  }
}

/**
 * Admin: replay ONE order by its order id (the dashboard button). The gateway
 * must confirm the payment first (see confirmPaymentAtGateway); the replay then
 * goes through the same idempotent, CAS-guarded path as the watchdog.
 */
export async function replayOrderForAdmin(orderId: string): Promise<{ ok: boolean; status: string; message?: string }> {
  const [tx] = await db
    .select()
    .from(transactions)
    .where(eq(transactions.orderId, orderId))
    .limit(1);

  if (!tx) return { ok: false, status: "not_found", message: "Order tidak ditemukan." };
  if (tx.status === "completed") {
    return { ok: true, status: tx.status, message: "Order sudah selesai (completed)." };
  }
  if (tx.status === "processing_domain") {
    return { ok: false, status: tx.status, message: "Order sedang diproses. Cek lagi dalam beberapa menit sebelum replay." };
  }

  const confirmation = await confirmPaymentAtGateway(tx);
  if (!confirmation.paid) {
    return {
      ok: false,
      status: "not_paid_at_gateway",
      message: `Replay ditolak: pembayaran belum terkonfirmasi di gateway (${confirmation.reason}).`,
    };
  }

  // Without gateway amounts the guard cannot see an underpayment, so an order
  // that was already rejected for amount_mismatch stays rejected.
  const gatewayData = confirmation.data || {};
  const hasAmount = ["amount", "net_amount", "netAmount"].some((k) => gatewayData[k] != null);
  if (!hasAmount) {
    const [mismatch] = await db
      .select({ id: paymentEvents.id })
      .from(paymentEvents)
      .where(and(eq(paymentEvents.orderId, orderId), eq(paymentEvents.outcome, "amount_mismatch")))
      .limit(1);
    if (mismatch) {
      return {
        ok: false,
        status: "amount_unverified",
        message: "Replay ditolak: order pernah ditolak karena nominal tidak cocok dan gateway tidak mengembalikan nominal untuk diverifikasi.",
      };
    }
  }

  const gateway = tx.paymentGateway === "duitku" ? "duitku" : "sumopod";
  const { processWebhookPayload } = await import("../modules/payments/payments.service");
  const res: any = await processWebhookPayload({
    event_type: "payment.completed",
    data: {
      ...gatewayData,
      payment_id: gatewayData.payment_id || tx.paymentId,
      order_id: tx.orderId,
      status: "completed",
      _adminReplay: true,
    },
  }, gateway, { allowFromActionRequired: true });

  // Only a real end-to-end success counts. `already_processing` means this
  // replay did NOT run anything (another attempt owns the row) and
  // `action_failed` means provisioning failed again — reporting either as
  // "berhasil" told admins a stuck order was fixed when it was not.
  const status = String(res?.status || "unknown");
  const ok = status === "processed_successfully" || status === "reconciled_completed";
  const message = ok
    ? "Order berhasil diproses ulang."
    : status === "already_processing"
      ? "Replay tidak dijalankan: order sedang diproses oleh proses lain. Cek lagi dalam beberapa menit."
      : status === "action_failed"
        ? `Replay gagal: provisioning di Resellercamp masih error (${res?.error || "lihat log"}).`
        : `Replay ditolak oleh sistem: ${status}.`;
  return { ok, status, message };
}

/**
 * Sweep: auto-replay safe stuck orders and alert on the rest. Runs from the
 * background sweeper in index.ts.
 */
export async function sweepStuckPaidOrders(): Promise<void> {
  try {
    const results = await replayStuckPaidOrders(30);
    for (const r of results) {
      const ok = !r.result.startsWith("skipped") && !r.result.startsWith("error");
      console.log(`[stuck-sweep] tx ${r.id} (${r.orderId}): ${r.result}`);
      if (!ok) {
        await alertPaymentIssue({
          orderId: r.orderId,
          outcome: "error",
          detail: `Auto-replay could not settle this paid order: ${r.result}`,
        });
      }
    }

    // Orders that are still stuck after the replay attempt need a human.
    const stillStuck = await findStuckPaidOrders(60);
    for (const tx of stillStuck) {
      const recentlyAlerted = await db
        .select({ id: paymentEvents.id })
        .from(paymentEvents)
        .where(and(
          sql`COALESCE(${paymentEvents.orderId}, '') = ${tx.orderId || ""}`,
          eq(paymentEvents.outcome, "stuck_alert"),
          sql`${paymentEvents.createdAt} > ${new Date(Date.now() - 6 * 60 * 60 * 1000)}`,
        ))
        .limit(1);
      if (recentlyAlerted.length > 0) continue;

      await recordPaymentEvent({
        orderId: tx.orderId,
        paymentId: tx.paymentId,
        gateway: "sumopod",
        outcome: "stuck_alert",
        detail: { status: tx.status, paymentStatus: tx.paymentStatus, amount: tx.amount },
      });
      await alertPaymentIssue({
        orderId: tx.orderId,
        outcome: "stuck_alert",
        detail: `Order ${tx.orderId} has been paid (Rp${tx.amount}) but is still ${tx.status} after ${60}+ minutes. Manual review needed.`,
      });
    }
  } catch (e: any) {
    console.warn("[stuck-sweep] failed:", e?.message || e);
  }
}
