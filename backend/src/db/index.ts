import { drizzle } from "drizzle-orm/mysql2";
import mysql from "mysql2/promise";
import { env } from "../config/env";

import { sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import { AppError } from "../lib/error";

const pool = mysql.createPool({
  host: env.DB_HOST,
  port: env.DB_PORT,
  user: env.DB_USER,
  password: env.DB_PASSWORD,
  database: env.DB_NAME,
  // Bound how many connections may wait for a free pool slot. withMutexLock
  // holds one dedicated connection per in-flight critical section; without a
  // cap, a burst of concurrent same-domain orders could build an unbounded
  // wait queue and pile up latency/timeouts (R1 hardening). Exceeding the cap
  // makes the caller error out fast instead of hanging.
  // Both bounds come from env (DB_CONNECTION_LIMIT / DB_QUEUE_LIMIT) with the
  // previous values as defaults, so capacity can be raised on a busy host
  // without a code change.
  connectionLimit: env.DB_CONNECTION_LIMIT,
  queueLimit: env.DB_QUEUE_LIMIT,
});

export const db = drizzle(pool);

/**
 * Run `fn` while holding a MySQL named advisory lock on a single dedicated
 * connection. `GET_LOCK`/`RELEASE_LOCK` are connection-scoped, so we acquire
 * and release on ONE retained connection while `fn` issues its reads/writes
 * through the normal pool. This serialises a critical section ACROSS
 * processes/instances (unlike an in-memory flag), which is what we need for
 * cross-user domain ordering (R1): the pre-check + claim INSERT must be
 * atomic so two different users can never both pass the "is this domain
 * taken?" check before either has inserted a claim row.
 *
 * On lock timeout (resource busy) an AppError(409) is thrown. `fn` may throw;
 * the lock is always released (and the connection returned to the pool) via
 * the finally block.
 */
export async function withMutexLock<T>(
  name: string,
  fn: () => Promise<T>,
  timeoutSec = 5,
): Promise<T> {
  // MySQL GET_LOCK names are limited to 64 chars; anything longer returns NULL
  // (acquisition always fails) for EVERY caller. A raw domain name can exceed
  // 255 chars, so always hash the lock name to a bounded, collision-resistant
  // key — hashing is mandatory, not optional, to keep the lock usable for
  // resource names of unbounded length.
  const lockName = `lock:${name}`.length > 60
    ? `lock:${createHash("sha256").update(name).digest("hex").slice(0, 40)}`
    : `lock:${name}`;
  const conn = await pool.getConnection();
  let acquired = false;
  try {
    const [rows]: any = await conn.query("SELECT GET_LOCK(?, ?) AS ok", [lockName, timeoutSec]);
    acquired = rows?.[0]?.ok === 1;
    if (!acquired) {
      throw new AppError(
        "Sumber daya sedang diproses pengguna lain. Silakan coba beberapa saat lagi.",
        409,
      );
    }
    return await fn();
  } finally {
    if (acquired) {
      // Must release THE SAME lock name that was acquired (lockName, which for
      // R1 callers is `lock:<name>` where name is already `lock:order:<domain>`,
      // i.e. "lock:lock:order:<domain>"). Releasing with the unprefixed `name`
      // frees a lock that was never taken — the real lock then leaks on this
      // pooled connection, and every later order for the same domain that lands
      // on a different pooled connection is wrongly rejected with 409 lock-busy.
      await conn.query("SELECT RELEASE_LOCK(?)", [lockName]).catch(() => {});
    }
    conn.release();
  }
}

export async function ensureDatabaseSchema() {
  try {
    await db.execute(sql`ALTER TABLE transactions MODIFY COLUMN payment_status ENUM('pending','completed','failed','expired','cancelled') DEFAULT 'pending'`);
    await db.execute(sql`ALTER TABLE transactions MODIFY COLUMN status ENUM('pending_payment','processing_domain','completed','failed','cancelled','expired','action_required') DEFAULT 'pending_payment'`);
    await db.execute(sql`ALTER TABLE domains MODIFY COLUMN status ENUM('active','pending','expired','suspended','transferred','cancelled') DEFAULT 'pending'`);
    // suspend reason fields (added for suspend reason audit trail)
    await db.execute(sql`ALTER TABLE domains ADD COLUMN IF NOT EXISTS suspend_reason VARCHAR(500) NULL`);
    await db.execute(sql`ALTER TABLE domains ADD COLUMN IF NOT EXISTS suspended_at TIMESTAMP NULL`);
    await db.execute(sql`ALTER TABLE users MODIFY COLUMN role ENUM('admin','reseller','customer') DEFAULT 'customer'`);
    await db.execute(sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS session_version INT NOT NULL DEFAULT 0`);
    await db.execute(sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS last_active_at TIMESTAMP NULL`);
    await db.execute(sql`ALTER TABLE users MODIFY COLUMN api_key_encrypted TEXT NULL`);
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS webhook_receipts (
        id VARCHAR(255) NOT NULL PRIMARY KEY,
        received_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    // Audit trail for payment events: the webhook ACKs with HTTP 200 even when
    // an event is refused, so the HTTP status can never reveal a dropped
    // payment. This table is the durable record (outcome + severity per event).
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS payment_events (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        order_id VARCHAR(100) NULL,
        payment_id VARCHAR(100) NULL,
        gateway VARCHAR(50) NULL,
        event_type VARCHAR(50) NULL,
        outcome VARCHAR(80) NOT NULL,
        severity VARCHAR(20) NOT NULL DEFAULT 'info',
        detail TEXT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        INDEX payment_events_order_idx (order_id),
        INDEX payment_events_created_idx (created_at)
      )
    `);
    // order_id UNIQUE is the double-submit/double-charge gate in
    // createDomainOrderPayment. It is created by migration 0008 (which first
    // de-duplicates existing rows), not here — just make a missing index loud.
    try {
      const [rows] = (await db.execute(sql`
        SELECT 1 FROM information_schema.statistics
        WHERE table_schema = DATABASE() AND table_name = 'transactions'
          AND index_name = 'order_id_unique' AND non_unique = 0
        LIMIT 1
      `)) as any;
      if (!Array.isArray(rows) || rows.length === 0) {
        console.error("[db] UNIQUE index transactions.order_id_unique is MISSING — double orders/charges are possible. Run `bun run db:migrate` (migration 0008).");
      }
    } catch (idxErr: any) {
      console.warn("[db] order_id_unique check skipped:", idxErr?.message || idxErr);
    }
    // One-time bootstrap: promote the most relevant master reseller to admin if no
    // admin exists yet. Deliberately non-fatal — this idempotent data migration
    // re-runs on every boot, so a failure here must never block server startup
    // (and on multi-instance boots the NOT EXISTS guard makes double-promotion
    // harmless — worst case the winner's session_version is bumped twice).
    try {
      await db.execute(sql`
        UPDATE users
        SET role = 'admin', session_version = session_version + 1
        WHERE id = (
          SELECT candidate.id FROM (
            SELECT u.id
            FROM users u
            WHERE u.role = 'reseller' AND u.parent_reseller_id IS NULL
            ORDER BY
              CASE WHEN (u.api_key IS NOT NULL AND u.api_key <> '')
                OR (u.api_key_encrypted IS NOT NULL AND u.api_key_encrypted <> '')
                THEN 1 ELSE 0 END DESC,
              (SELECT COUNT(*) FROM users child WHERE child.parent_reseller_id = u.id) DESC,
              (SELECT COUNT(*) FROM transactions txn WHERE txn.user_id = u.id) DESC,
              (SELECT COUNT(*) FROM customers customer WHERE customer.user_id = u.id) DESC,
              u.id ASC
            LIMIT 1
          ) candidate
        )
        AND NOT EXISTS (
          SELECT 1 FROM (SELECT id FROM users WHERE role = 'admin' LIMIT 1) existing_admin
        )
      `);
    } catch (promoErr: any) {
      console.warn("[db] admin bootstrap promotion skipped:", promoErr?.message || promoErr);
    }
  } catch (err: any) {
    console.warn("[db] ensureDatabaseSchema warning:", err?.message || err);
    throw err;
  }
}
