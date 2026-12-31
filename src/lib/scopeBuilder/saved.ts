/** An estimate saved from the scope builder (table scope_estimates). */
export interface SavedEstimate {
  id: string;
  title: string;
  total: number;
  carrier_total: number | null;
  unpriced_lines: number;
  status: "pending" | "approved";
  created_at: string;
  url: string;
}

/** Fired on window after a save, so an open list reloads. */
export const ESTIMATE_SAVED = "scope-estimate-saved";

/**
 * Approved: the newest estimate marked approved, otherwise the uploaded scope's total.
 * Pending: what the newest estimate adds over that. `rows` is newest first.
 */
export function summarizeEstimates(rows: SavedEstimate[], carrierRcv: number | null) {
  const latest = rows[0];
  const marked = rows.find((r) => r.status === "approved");
  const carrier = carrierRcv ?? latest?.carrier_total ?? null;
  const approved = marked ? Number(marked.total) : carrier === null ? null : Number(carrier);
  const pending =
    latest && latest.status === "pending"
      ? Math.max(0, Math.round((Number(latest.total) - (approved ?? 0)) * 100) / 100)
      : 0;
  return { approved, pending };
}
