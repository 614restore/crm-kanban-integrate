/**
 * Turns the per-coverage figures the AI copied off an insurance estimate into a
 * claim breakdown (one row per building / coverage, plus totals), doing the
 * arithmetic here rather than trusting the AI's: RCV, ACV, how the deductible
 * is spread across coverages, the upfront payment and the maximum claim.
 * Where the estimate prints a figure, it is used and checked against the sum
 * of its parts; anything that doesn't add up is reported in `checks`.
 */

export interface CoverageInput {
  name?: unknown;
  areas?: unknown;
  line_item_total?: unknown;
  overhead_and_profit?: unknown;
  sales_tax?: unknown;
  replacement_cost_value?: unknown;
  recoverable_depreciation?: unknown;
  non_recoverable_depreciation?: unknown;
  actual_cash_value?: unknown;
  deductible_applied?: unknown;
  net_claim?: unknown;
  highlights?: unknown;
}

export interface CoverageRow {
  label: string; // "Building 1"
  name: string; // coverage as printed, e.g. "AA-Dwelling"
  areas: string;
  line_items: number;
  overhead_and_profit: number;
  sales_tax: number;
  rcv: number;
  recoverable_depreciation: number;
  non_recoverable_depreciation: number;
  acv: number;
  deductible: number;
  upfront: number; // ACV less this coverage's share of the deductible
  max_claim: number; // upfront + recoverable depreciation
  highlights: string;
}

export interface Breakdown {
  coverages: CoverageRow[];
  totals: Omit<CoverageRow, 'label' | 'name' | 'areas' | 'highlights'>;
  deductible_total: number;
  tax_rate: number | null;
  checks: string[];
}

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : parseFloat(String(v).replace(/[$,\s()<>]/g, ''));
  return Number.isFinite(n) ? Math.abs(n) : null;
};
const r2 = (n: number) => Math.round(n * 100) / 100;
const money = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const TOLERANCE = 1; // dollars: rounding on the estimate itself

export function buildBreakdown(
  input: CoverageInput[] | unknown,
  totals: { deductible?: unknown; replacement_cost_value?: unknown; actual_cash_value?: unknown; tax_rate?: unknown },
): Breakdown | null {
  const list = Array.isArray(input) ? (input as CoverageInput[]) : [];
  const checks: string[] = [];
  const rows: CoverageRow[] = [];

  for (const c of list) {
    const items = num(c.line_item_total);
    const printedRcv = num(c.replacement_cost_value);
    if (items === null && printedRcv === null) continue;
    const op = num(c.overhead_and_profit) ?? 0;
    const tax = num(c.sales_tax) ?? 0;
    const name = String(c.name ?? '').trim() || `Coverage ${rows.length + 1}`;
    const sumRcv = items !== null ? r2(items + op + tax) : null;
    if (printedRcv !== null && sumRcv !== null && Math.abs(printedRcv - sumRcv) > TOLERANCE) {
      checks.push(`${name}: the estimate prints RCV ${money(printedRcv)}, but its line items, O&P and tax add up to ${money(sumRcv)}.`);
    }
    const rcv = printedRcv ?? (sumRcv as number);
    const rec = num(c.recoverable_depreciation) ?? 0;
    const non = num(c.non_recoverable_depreciation) ?? 0;
    const sumAcv = r2(rcv - rec - non);
    const printedAcv = num(c.actual_cash_value);
    if (printedAcv !== null && Math.abs(printedAcv - sumAcv) > TOLERANCE) {
      checks.push(`${name}: the estimate prints ACV ${money(printedAcv)}, but RCV less depreciation is ${money(sumAcv)}.`);
    }
    rows.push({
      label: `Building ${rows.length + 1}`,
      name,
      areas: String(c.areas ?? '').trim(),
      line_items: items ?? r2(rcv - op - tax),
      overhead_and_profit: op,
      sales_tax: tax,
      rcv: r2(rcv),
      recoverable_depreciation: r2(rec),
      non_recoverable_depreciation: r2(non),
      acv: printedAcv ?? sumAcv,
      deductible: num(c.deductible_applied) ?? -1, // -1: not printed, spread below
      upfront: 0,
      max_claim: 0,
      highlights: String(c.highlights ?? '').trim(),
    });
  }
  if (!rows.length) return null;

  // The deductible: use what the estimate applied to each coverage; where it
  // doesn't say, spread the rest of the policy deductible over the coverages in
  // order, never more than a coverage's ACV (how carriers apply it).
  const printedDed = num(totals.deductible);
  const given = rows.filter((r) => r.deductible >= 0).reduce((s, r) => s + r.deductible, 0);
  let remaining = Math.max(0, (printedDed ?? given) - given);
  for (const r of rows) {
    if (r.deductible >= 0) continue;
    r.deductible = r2(Math.min(remaining, r.acv));
    remaining = r2(remaining - r.deductible);
  }
  const dedTotal = r2(rows.reduce((s, r) => s + r.deductible, 0));
  if (printedDed !== null && Math.abs(printedDed - dedTotal) > TOLERANCE) {
    checks.push(`The policy deductible is ${money(printedDed)}, but ${money(dedTotal)} was applied across the coverages (the claim may be below the deductible).`);
  }

  for (const r of rows) {
    r.upfront = r2(Math.max(0, r.acv - r.deductible));
    r.max_claim = r2(r.upfront + r.recoverable_depreciation);
  }

  const sum = (k: keyof CoverageRow) => r2(rows.reduce((s, r) => s + (r[k] as number), 0));
  const t = {
    line_items: sum('line_items'),
    overhead_and_profit: sum('overhead_and_profit'),
    sales_tax: sum('sales_tax'),
    rcv: sum('rcv'),
    recoverable_depreciation: sum('recoverable_depreciation'),
    non_recoverable_depreciation: sum('non_recoverable_depreciation'),
    acv: sum('acv'),
    deductible: dedTotal,
    upfront: sum('upfront'),
    max_claim: sum('max_claim'),
  };
  const docRcv = num(totals.replacement_cost_value);
  if (docRcv !== null && Math.abs(docRcv - t.rcv) > TOLERANCE) {
    checks.push(`The estimate's overall RCV is ${money(docRcv)}, but the coverages add up to ${money(t.rcv)}. A coverage may be missing.`);
  }

  const rate = num(totals.tax_rate);
  return { coverages: rows, totals: t, deductible_total: dedTotal, tax_rate: rate, checks };
}
