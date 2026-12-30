/**
 * The carrier's line items, read by AI, for scans the scope builder cannot read itself. A line is kept only
 * when quantity × unit price, plus tax and O&P, equals the total printed on it.
 */
export const LINES_PROMPT = `This is an insurance carrier's estimate, possibly a scan. Copy its line items exactly as printed; never calculate or guess a value.

Return ONLY this JSON:
{"carrier":string|null,"insured_name":string|null,"property_address":string|null,"claim_number":string|null,"estimate_id":string|null,"price_list":string|null,"replacement_cost_value":number|null,"surface_area_sqft":number|null,"perimeter_ft":number|null,"ridge_ft":number|null,
"lines":[{"num":number,"description":string,"qty":number,"unit":string,"price":number,"tax":number,"op":number,"rcv":number}]}

- Include every numbered line, from every section. Leave out subtotals and any sample page explaining how to read an estimate.
- "unit" is the unit of measure next to the quantity (SF, LF, EA, SQ, HR).
- "price" is the price per unit, often in a column headed UNIT or UNIT PRICE. With separate REMOVE and REPLACE columns, add the two.
- "tax" and "op" are 0 when there is no such column. "rcv" is the line's RCV or total.
- The area, perimeter and ridge figures are the whole-job ("Grand Total Areas") ones.`;

const num = (v: unknown): number => {
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? '').replace(/[$,\s]/g, ''));
  return Number.isFinite(n) ? n : 0;
};
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const cents = (n: number) => Math.round(n * 100) / 100;

/** Same shape as the web app's CarrierScope. */
export function toCarrierScope(parsed: Record<string, unknown>) {
  const warnings = ['These lines were read from the file by AI. Check each one against the scope.'];
  const lines = [];
  for (const row of Array.isArray(parsed.lines) ? (parsed.lines as Record<string, unknown>[]) : []) {
    const qty = num(row?.qty);
    const line = {
      num: num(row?.num),
      description: str(row?.description),
      qty,
      unit: str(row?.unit).toUpperCase(),
      price: num(row?.price),
      tax: num(row?.tax),
      op: num(row?.op),
      rcv: num(row?.rcv),
      whenIncurred: false,
    };
    const adds = Math.abs(qty * line.price + line.tax + line.op - line.rcv) <= Math.max(0.03, qty * 0.005);
    if (line.description && qty > 0 && line.price > 0 && adds) lines.push(line);
    else warnings.push(`Line ${line.num} (${line.description}) could not be checked and was left out.`);
  }
  const read = cents(lines.reduce((s, l) => s + l.rcv, 0));
  const total = num(parsed.replacement_cost_value);
  if (total && Math.abs(total - read) > 1) {
    warnings.push(
      `The lines read add up to $${read.toFixed(2)} and the scope's total is $${total.toFixed(2)}. Check for missing lines, or tax and O&P added in the summary.`
    );
  }
  return {
    carrierName: str(parsed.carrier) || 'Carrier',
    insured: str(parsed.insured_name),
    address: str(parsed.property_address),
    claimNumber: str(parsed.claim_number),
    estimateId: str(parsed.estimate_id),
    priceList: str(parsed.price_list),
    surfaceAreaSqft: num(parsed.surface_area_sqft) || null,
    perimeterFt: num(parsed.perimeter_ft) || null,
    ridgeFt: num(parsed.ridge_ft) || null,
    wastePct: null,
    lines,
    warnings,
  };
}
