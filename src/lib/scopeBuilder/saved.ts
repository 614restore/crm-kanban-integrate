/** An estimate saved from the scope builder (table scope_estimates). */
/** One item of a saved estimate. Prices go on the material order, never on a work order. */
export interface ScopeLine {
  description: string;
  qty: number;
  unit: string;
  section: string;
  /** The estimate's unit price and the line's tax; unset on estimates saved without them. */
  price?: number | null;
  tax?: number;
}

/** Whether a line is something to order from a supplier, not labor, removal, fees or access. */
export const isMaterial = (description: string) =>
  !/labou?r|minimum|permit|debris|dumpster|haul|disposal|access|^(remove|tear[ -]?off|detach)\b(?! (and|&) (replace|reset))/i.test(
    description.trim()
  );

export interface SavedEstimate {
  /** null on an estimate saved before its items were kept. */
  lines: ScopeLine[] | null;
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
 * Approved: always the carrier's own total, never an estimate's.
 * Pending: what the newest estimate adds over that. `rows` is newest first.
 */
export function summarizeEstimates(rows: SavedEstimate[], carrierRcv: number | null) {
  const latest = rows[0];
  const carrier = carrierRcv ?? latest?.carrier_total ?? null;
  const approved = carrier === null ? null : Number(carrier);
  const pending =
    latest && latest.status === "pending"
      ? Math.max(0, Math.round((Number(latest.total) - (approved ?? 0)) * 100) / 100)
      : 0;
  return { approved, pending };
}
