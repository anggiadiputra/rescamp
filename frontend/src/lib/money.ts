/**
 * Single home for rupiah handling (was copy-pasted into 7 pages).
 *
 * Prices and our own transactions arrive from the API as whole rupiah (the
 * backend scales Liquid's thousand-unit prices ×1000). Some Liquid passthrough
 * data (wholesale /billing/transactions/remote, reseller balance) is NOT
 * normalised by the backend, and its unit is unconfirmed — so the historical
 * heuristic "values below 1000 are thousands" is kept, but ONLY here. Once the
 * Liquid transaction unit is confirmed, fix it in the backend and drop this.
 */
export function toRupiah(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n < 1000 ? n * 1000 : n;
}

/** "Rp 150.000" / "IDR 150.000"; `empty` when the amount is missing or invalid. */
export function formatRupiah(value: unknown, prefix = "Rp", empty = ""): string {
  const r = toRupiah(value);
  return r === null ? empty : `${prefix} ${Math.round(r).toLocaleString("id-ID")}`;
}
