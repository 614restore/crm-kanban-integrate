/** An estimate saved from the scope builder (table scope_estimates). */
import type { BuiltData } from "./build";
import type { ReportVisit } from "./report";
import type { Trade } from "./build";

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
  /** Null until the estimate has been reopened and saved again. */
  updated_at?: string | null;
  url: string;
}

/**
 * Everything the builder needs to reopen a saved estimate exactly as it was left, so
 * rows can be added, removed and retyped rather than rebuilt from scratch. Kept in
 * scope_estimates.built, and only fetched when someone clicks Edit: it carries the
 * visit photos, so it is far too heavy for the list query.
 *
 * `version` is here so an older snapshot can be recognised rather than misread if the
 * shape changes; anything unreadable falls back to the line items alone.
 */
export interface ScopeSnapshot {
  version: 1;
  built: BuiltData;
  visits: ReportVisit[];
  notes: string;
  insured: string;
  address: string;
  claim: string;
  dualCodes: boolean;
  deductible: number;
  overhead: number;
  profit: number;
  trades: Trade[];
  waste: number;
  sidingWaste: number;
  overhang: number;
}

/** A saved estimate being reopened for editing. */
export interface EstimateEdit {
  id: string;
  title: string;
  /** Null on an estimate saved before snapshots were kept: its lines are rebuilt from `lines`. */
  snapshot: ScopeSnapshot | null;
  lines: ScopeLine[] | null;
}

/**
 * An estimate saved before snapshots were kept has only its line items, so the rest of
 * the sheet is rebuilt empty and the carrier comparison columns are dropped. The items
 * themselves — description, quantity, unit, price and tax — come back in full, which is
 * what there is to edit.
 */
export function snapshotFromLines(
  lines: ScopeLine[],
  header: { insured: string; address: string }
): ScopeSnapshot {
  return {
    version: 1,
    built: {
      company: { name: "", contactLines: [] },
      subtitle: "",
      insured: header.insured,
      claimNumber: "",
      address: header.address,
      carrierName: "",
      priceBasis: "",
      measuredLabel: "",
      measurements: [],
      overheadPct: 0,
      profitPct: 0,
      codeHeading: "",
      codeNotes: [],
      notes: [],
      warnings: [],
      taxRate: 0,
      lines: lines.map((l) => ({
        key: l.description.trim().toLowerCase(),
        priceFrom: l.price === null || l.price === undefined ? "none" : "saved",
        code: "",
        description: l.description,
        tag: "",
        qty: l.qty,
        unit: l.unit,
        price: l.price ?? null,
        tax: l.tax ?? 0,
        carrierRcv: 0,
      })),
    },
    visits: [],
    notes: "",
    insured: header.insured,
    address: header.address,
    claim: "",
    dualCodes: false,
    deductible: 0,
    overhead: 0,
    profit: 0,
    trades: ["roof"],
    waste: 10,
    sidingWaste: 10,
    overhang: 12,
  };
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
