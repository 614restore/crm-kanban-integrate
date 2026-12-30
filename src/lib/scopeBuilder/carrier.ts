/**
 * Reads the line items off a carrier's estimate (Xactimate-style layout) from
 * the PDF's own text. No AI: every line is accepted only when quantity × unit
 * price, plus tax and O&P, equals a total printed on that row.
 */

export interface CarrierLine {
  num: number;
  description: string;
  qty: number;
  unit: string;
  price: number;
  tax: number;
  op: number;
  /** As printed, including O&P; 0 when the carrier only pays it once incurred. */
  rcv: number;
  whenIncurred: boolean;
}

export interface CarrierScope {
  carrierName: string;
  insured: string;
  address: string;
  claimNumber: string;
  estimateId: string;
  priceList: string;
  surfaceAreaSqft: number | null;
  perimeterFt: number | null;
  ridgeFt: number | null;
  wastePct: number | null;
  lines: CarrierLine[];
  warnings: string[];
}

const UNITS = "SF|SQ|LF|EA|HR|CY|SY|CF|MO|DA|WK|RM|TN|LB|BX|RL|BD|BF";
const QTY_ROW = new RegExp(`^([\\d,]+\\.\\d{2})\\s*(${UNITS})\\b\\s*(.*)$`);
const INLINE_ROW = new RegExp(`^(.+?)\\s([\\d,]+\\.\\d{2})\\s*(${UNITS})\\b\\s+(\\$?\\d.*)$`);
// "17. 3 tab ..." may start with a digit; without the dot it must start with a word.
const ITEM_ROW = /^\*?\s*(\d{1,3})(?:[a-z]?\.\s+(?=\S)|\s+(?=[A-Za-z&(]))(.*)$/;
/** Rows that are never the rest of a wrapped description. */
const NOT_WRAP = /^(Totals?\b|Line Item|Auto |Options|Bundle|DESCRIPTION|This line|\[)|\d\.\d{2}/i;
const CARRIERS = [
  "State Farm",
  "Allstate",
  "Farmers",
  "Nationwide",
  "USAA",
  "Liberty Mutual",
  "Travelers",
  "Erie",
  "American Family",
  "Progressive",
  "Grange",
  "Westfield",
];

const toNum = (s: string) => parseFloat(s.replace(/,/g, ""));
const cents = (n: number) => Math.round(n * 100) / 100;

/** The money columns of a row, up to depreciation ("18/30 yrs", "(12.00)"). */
const moneyColumns = (rest: string): number[] => {
  const out: number[] = [];
  for (const token of rest.split(/\s+/)) {
    if (!/^\$?[\d,]+\.\d{2}$/.test(token)) break;
    out.push(toNum(token.replace("$", "")));
  }
  return out;
};

/**
 * Columns differ by carrier (price, tax, RCV) / (remove, replace, tax, O&P,
 * RCV), so find the split where the arithmetic works instead of assuming one.
 */
export function splitColumns(
  qty: number,
  nums: number[]
): Pick<CarrierLine, "price" | "tax" | "op" | "rcv"> | null {
  const slack = Math.max(0.03, qty * 0.005);
  for (let j = 1; j < nums.length; j++) {
    for (let k = 1; k <= Math.min(2, j); k++) {
      const price = nums.slice(0, k).reduce((s, n) => s + n, 0);
      const extras = nums.slice(k, j);
      const total = qty * price + extras.reduce((s, n) => s + n, 0);
      if (price > 0 && extras.length <= 2 && Math.abs(total - nums[j]) <= slack) {
        return { price: cents(price), tax: extras[0] ?? 0, op: extras[1] ?? 0, rcv: nums[j] };
      }
    }
  }
  return null;
}

export function parseCarrierRows(rows: string[]): CarrierScope {
  const all = rows.join("\n");
  const first = (re: RegExp) => all.match(re)?.[1]?.trim() ?? "";
  const amount = (re: RegExp) => {
    const m = all.match(re);
    return m ? toNum(m[1]) : null;
  };

  const lines: CarrierLine[] = [];
  const warnings: string[] = [];
  // The items end at "Line Item Totals". What follows can include a carrier's
  // "how to read your estimate" guide, whose made-up sample lines are not theirs.
  const end = rows.findIndex((r) => /^Line Item Totals:/i.test(r));
  const stop = end === -1 ? rows.length : end;
  for (let i = 0; i < stop; i++) {
    const item = rows[i].match(ITEM_ROW);
    if (!item) continue;
    let description = item[2];
    // Some carriers print the quantity on the description's own row.
    const inline = description.match(INLINE_ROW);
    if (inline) description = inline[1];
    let q: RegExpMatchArray | null = inline ? ["", inline[2], inline[3], inline[4]] : null;
    let at = inline ? i : i + 1;
    for (; !inline && at < Math.min(rows.length, i + 4); at++) {
      q = rows[at].match(QTY_ROW);
      if (q || ITEM_ROW.test(rows[at])) break;
      description += ` ${rows[at]}`;
    }
    if (!q) continue;
    const wrapped = inline ? rows[i + 1] : undefined;
    if (wrapped && wrapped.length <= 50 && !ITEM_ROW.test(wrapped) && !NOT_WRAP.test(wrapped)) {
      description += ` ${wrapped}`;
    }
    const num = Number(item[1]);
    const qty = toNum(q[1]);
    const base = { num, description: description.trim(), qty, unit: q[2] };
    i = at;

    if (/^PWARR/i.test(q[3])) {
      // Priced in the note under the row: "... at $2.06 unit price + tax $15.26 = $770.70"
      const note = rows
        .slice(at + 1, at + 5)
        .join(" ")
        .match(/\$([\d,.]+) unit price \+ tax \$([\d,.]+) = \$([\d,.]+)/i);
      lines.push({
        ...base,
        price: note ? toNum(note[1]) : 0,
        tax: note ? toNum(note[2]) : 0,
        op: 0,
        rcv: 0,
        whenIncurred: true,
      });
      continue;
    }
    const split = splitColumns(qty, moneyColumns(q[3]));
    if (split) lines.push({ ...base, ...split, whenIncurred: false });
    else warnings.push(`Line ${num} (${base.description}) could not be checked and was left out.`);
  }

  const read = cents(lines.reduce((s, l) => s + l.rcv, 0));
  // The totals row lists tax, RCV, depreciation and ACV in a carrier's own order.
  const printed = (end === -1 ? [] : (rows[end].match(/[\d,]+\.\d{2}/g) ?? [])).map(toNum);
  const total = amount(/Replacement Cost Value[^\d\n]*([\d,]+\.\d{2})/i);
  const expected = printed.length ? printed : total === null ? [] : [total];
  if (expected.length && !expected.some((n) => Math.abs(n - read) <= 1)) {
    warnings.push(
      `The lines read add up to $${read.toFixed(2)}, which does not match the total printed on the scope. Check for missing lines.`
    );
  }
  if (lines.length && lines.every((l) => !l.tax) && /Sales Tax\s+[1-9]/i.test(all)) {
    warnings.push(
      "This carrier adds sales tax in its summary, not on each line, so the line amounts here are before tax."
    );
  }
  // Whole-job measurements; earlier pages give them one roof at a time.
  const areas = all.slice(Math.max(0, all.indexOf("Grand Total Areas")));
  const measure = (re: RegExp) => {
    const m = areas.match(re);
    return m ? toNum(m[1]) : null;
  };

  const insured = first(/Insured:\s*(.+?)(?:\s+Estimate:|\n)/);
  const street = first(/Property:\s*(.+?)(?:\s+Claim Number:|\n)/);
  const cityLine = first(/Property:.*\n\s*([A-Z .'-]+, [A-Z]{2} [\d-]+)/);
  return {
    carrierName: CARRIERS.find((c) => new RegExp(c, "i").test(all)) ?? "Carrier",
    insured,
    address: [street, cityLine].filter(Boolean).join(", "),
    claimNumber: first(/Claim Number:\s*([A-Z0-9-]+)/i),
    estimateId: first(/Estimate:\s*([A-Z0-9_-]+)/),
    priceList: first(/Price List:\s*([A-Z0-9_]+)/i),
    surfaceAreaSqft: measure(/([\d,]+\.\d{2}) Surface Area/),
    perimeterFt: measure(/([\d,]+\.\d{2}) Total Perimeter Length/),
    ridgeFt: measure(/([\d,]+\.\d{2}) Total Ridge Length/),
    wastePct: amount(/Auto Calculated Waste:\s*([\d.]+)%/i),
    lines,
    warnings,
  };
}

/** The PDF's text as visual rows, top to bottom. */
export async function readPdfRows(file: File): Promise<string[]> {
  const pdfjs = await import("pdfjs-dist");
  if (!pdfjs.GlobalWorkerOptions.workerSrc)
    pdfjs.GlobalWorkerOptions.workerSrc = "/pdf.worker.min.mjs";
  const doc = await pdfjs.getDocument({
    data: new Uint8Array(await file.arrayBuffer()),
    isEvalSupported: false,
  }).promise;
  const rows: string[] = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const content = await (await doc.getPage(p)).getTextContent();
    const found: { y: number; cells: { x: number; s: string }[] }[] = [];
    for (const item of content.items as { str: string; transform: number[] }[]) {
      // A single letter on its own is the diagonal "DRAFT" watermark.
      if (!item.str?.trim() || /^[DRAFT]$/.test(item.str.trim())) continue;
      const [x, y] = [item.transform[4], item.transform[5]];
      let row = found.find((r) => Math.abs(r.y - y) < 3);
      if (!row) found.push((row = { y, cells: [] }));
      row.cells.push({ x, s: item.str });
    }
    found
      .sort((a, b) => b.y - a.y)
      .forEach((r) =>
        rows.push(
          r.cells
            .sort((a, b) => a.x - b.x)
            .map((c) => c.s)
            .join(" ")
            .replace(/\s+/g, " ")
            .trim()
        )
      );
  }
  return rows;
}
