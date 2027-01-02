/**
 * The printable scope estimate: measurement basis, line items (with the carrier
 * comparison when there is a carrier scope), code basis and reconciliation.
 * Pure: takes plain data and returns a whole HTML document.
 */

export interface ReportLine {
  code: string;
  /** Symbility item code; empty when we do not have one. */
  symbility?: string;
  description: string;
  /** "CODE" (building code), "MFR" (manufacturer instructions) or "". */
  tag: "CODE" | "MFR" | "";
  qty: number;
  unit: string;
  /** null: no price from the carrier or the price list. Left out of totals. */
  price: number | null;
  tax: number;
  /** What the carrier's scope pays for this line; 0 when it is not on it. */
  carrierRcv: number;
  /** Shaded in the table: an addition being requested. */
  highlight?: boolean;
  /** Against the carrier's scope; unset (a line typed in by hand) counts as new. */
  origin?: "original" | "revised" | "new";
  /** The carrier's line numbers and quantity for this item. */
  carrierNums?: number[];
  carrierQty?: string;
  /** The trade it prints under; worked out from the description when not set. */
  section?: string;
}

/** A dated field visit (brittle test, matching check) with its photos. */
export interface ReportVisit {
  date: string;
  title: string;
  finding: string;
  /** Data URLs. */
  photos: string[];
}

export interface ReportData {
  title?: string;
  /** What a saved or printed copy is called. */
  fileName?: string;
  /** Print Xactimate and Symbility code columns side by side. */
  dualCodes?: boolean;
  visits?: ReportVisit[];
  company: { name: string; contactLines: string[] };
  subtitle: string;
  insured: string;
  claimNumber: string;
  address: string;
  /** Empty when there is no carrier scope: the comparison columns are dropped. */
  carrierName: string;
  priceBasis: string;
  measuredLabel: string;
  measurements: {
    item: string;
    measured: string;
    carrier: string;
    note: string;
    tone?: "changed" | "missing";
  }[];
  lines: ReportLine[];
  /** Overhead & profit printed on the carrier's scope. */
  carrierOp?: number;
  overheadPct: number;
  profitPct: number;
  /** The homeowner's deductible, shown under the totals; 0 or unset leaves it off. */
  deductible?: number;
  codeHeading: string;
  codeNotes: { title: string; text: string }[];
  notes: string[];
}

export const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

export const lineRcv = (l: ReportLine) =>
  l.price === null ? null : round2(l.qty * l.price + l.tax);

const SECTION_ORDER = [
  "Roofing",
  "Gutters",
  "Siding",
  "Windows & doors",
  "Fencing",
  "Interior",
  "Other items",
  "Emergency services",
  "General conditions",
];
// Tried in this order; the first that matches names the line's section.
const SECTION_WORDS: [string, RegExp][] = [
  ["Emergency services", /\btarp|board[- ]?up|emergency/i],
  ["General conditions", /permit|debris|dumpster|haul|supervision|porta/i],
  ["Fencing", /fenc/i],
  ["Gutters", /gutter|downspout/i],
  ["Windows & doors", /window|screen|glazing|\bdoor/i],
  ["Siding", /siding|house ?wrap|j-channel|corner post|fascia|soffit|shutter/i],
  [
    "Interior",
    /drywall|ceiling|carpet|baseboard|wallpaper|cabinet|interior|texture|seal\/prime|floor(?!\s*perimeter)|insulation|paint the walls/i,
  ],
  [
    "Roofing",
    /shingle|roof|felt|underlayment|ice & water|drip edge|ridge|starter course|flashing|turtle|pipe jack|exhaust cap|valley|skylight|cricket|chimney/i,
  ],
];

export const sectionOf = (l: Pick<ReportLine, "section" | "description">) =>
  l.section ?? SECTION_WORDS.find(([, words]) => words.test(l.description))?.[0] ?? "Other items";

/** A scope with two or more trades prints in trade sections, the way a carrier's does. */
const hasTradeSections = (lines: ReportLine[]) =>
  new Set(lines.map(sectionOf).filter((s) => s !== "General conditions")).size > 1;

/** Lines in the order they print. The screen uses it too, so line numbers in the notes match. */
export const bySection = <T extends ReportLine>(lines: T[]): T[] =>
  hasTradeSections(lines)
    ? [...lines].sort((a, b) => SECTION_ORDER.indexOf(sectionOf(a)) - SECTION_ORDER.indexOf(sectionOf(b)))
    : lines;

export function computeTotals(d: ReportData) {
  const priced = d.lines.filter((l) => l.price !== null);
  const tax = round2(priced.reduce((s, l) => s + l.tax, 0));
  const subtotal = round2(priced.reduce((s, l) => s + (lineRcv(l) as number), 0));
  const carrier = round2(d.lines.reduce((s, l) => s + l.carrierRcv, 0));
  const overhead = round2((subtotal * d.overheadPct) / 100);
  const profit = round2((subtotal * d.profitPct) / 100);
  const grand = round2(subtotal + overhead + profit);
  const diffs = priced.map((l) => round2((lineRcv(l) as number) - l.carrierRcv));
  return {
    tax,
    subtotal,
    carrier,
    carrierOp: d.carrierOp ?? 0,
    carrierGrand: round2(carrier + (d.carrierOp ?? 0)),
    overhead,
    profit,
    grand,
    additions: round2(diffs.filter((v) => v > 0).reduce((s, v) => s + v, 0)),
    reductions: round2(diffs.filter((v) => v < 0).reduce((s, v) => s + v, 0)),
    unpriced: d.lines.length - priced.length,
  };
}

const esc = (s: string) =>
  String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

export const money = (n: number) =>
  `${n < 0 ? "−" : ""}$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const signed = (n: number) => (n > 0 ? `+${money(n)}` : money(n));

const bullets = (items: { title: string; text: string }[]) =>
  `<ul>${items.map((i) => `<li><b>${esc(i.title)}:</b> ${esc(i.text)}</li>`).join("")}</ul>`;

/** Why each line differs from the carrier's scope, worked out from the lines as they are now. */
const varianceNotes = (lines: ReportLine[]) =>
  lines.flatMap((l) => {
    const rcv = lineRcv(l);
    if (rcv === null)
      return [{ title: `${l.description} (TBD)`, text: "Price to be confirmed; not in the totals." }];
    const diff = round2(rcv - l.carrierRcv);
    if (Math.abs(diff) < 0.02) return [];
    const why =
      l.carrierRcv === 0
        ? `Not paid on the carrier's scope: ${l.qty.toFixed(2)} ${l.unit}.`
        : `Full scope quantity is ${l.qty.toFixed(2)} ${l.unit}.`;
    return [{ title: `${l.description} ${signed(diff)}`, text: why }];
  });

/** The full siding quantity, printed beside a siding install line: it is what gets ordered. */
const sidingTotal = (d: ReportData, l: ReportLine) => {
  if (!/^Siding, install/.test(l.description)) return "";
  // After an R&R line the install line is the waste alone; otherwise it is already the total.
  const wall = l.description.startsWith("Siding, install:")
    ? d.lines.find((x) => x.description === "Remove and replace siding")?.qty ?? 0
    : 0;
  const sf = wall + l.qty;
  return ` (${sf.toLocaleString("en-US")} SF = ${(sf / 100).toFixed(2)} SQ of siding with waste)`;
};

export function renderReportHtml(d: ReportData): string {
  const t = computeTotals(d);
  const compare = !!d.carrierName;
  const variances = compare ? varianceNotes(d.lines) : [];
  let section = 0;
  const heading = (title: string) => `<h2>${++section}. ${esc(title)}</h2>`;

  const measurementTable = `<table>
<thead><tr><th>Measurement item</th><th class="r">${esc(d.measuredLabel)}</th>${
    compare
      ? `<th class="r">${esc(d.carrierName)}</th><th>Variance / impact</th>`
      : "<th>Used for</th>"
  }</tr></thead>
<tbody>${d.measurements
    .map(
      (m) =>
        `<tr class="${m.tone ?? ""}"><td>${esc(m.item)}</td><td class="r">${esc(m.measured)}</td>${
          compare ? `<td class="r">${esc(m.carrier)}</td>` : ""
        }<td>${esc(m.note)}</td></tr>`
    )
    .join("")}</tbody></table>`;

  // On a supplement: where each line stands against the carrier's scope. An original line edited here shows as revised.
  const originOf = (l: ReportLine) => {
    const rcv = lineRcv(l);
    if (l.origin === "original" && rcv !== null && Math.abs(rcv - l.carrierRcv) > 0.05) return "revised";
    return l.origin ?? "new";
  };
  const columns = 8 + (d.dualCodes ? 1 : 0) + (compare ? 2 : 0);
  const groupRow = (isNew: boolean) => {
    const group = d.lines.filter((l) => (originOf(l) === "new") === isNew);
    const sum = round2(group.reduce((s, l) => s + (lineRcv(l) ?? 0), 0));
    const was = round2(group.reduce((s, l) => s + l.carrierRcv, 0));
    const title = isNew ? "New items added by this estimate" : `Items on the original ${d.carrierName}`;
    return `<tr class="group ${isNew ? "new" : "old"}"><td colspan="${columns}">${esc(title)} — ${group.length} line${
      group.length === 1 ? "" : "s"
    } · ${money(sum)}${isNew ? "" : ` (carrier allowed ${money(was)})`}</td></tr>`;
  };
  const badge = (l: ReportLine) => {
    const origin = originOf(l);
    if (origin === "new") return '<span class="src new">NEW</span> ';
    const ref = l.carrierNums?.length ? ` · carrier line ${l.carrierNums.join(", ")}` : "";
    const was = origin === "revised" && l.carrierQty ? `, was ${l.carrierQty}` : "";
    return `<span class="src ${origin}">${origin.toUpperCase()}${esc(ref + was)}</span> `;
  };

  const totalRow = (
    label: string,
    tax: string,
    scope: string,
    carrier: string,
    diff: string,
    cls: string
  ) =>
    `<tr class="${cls}"><td colspan="${d.dualCodes ? 7 : 6}" class="r">${label}</td><td class="r">${tax}</td><td class="r">${scope}</td>${
      compare ? `<td class="r">${carrier}</td><td class="r">${diff}</td>` : ""
    }</tr>`;

  const sectioned = hasTradeSections(d.lines);
  const lines = bySection(d.lines);
  const sectionHead = (name: string) => {
    const group = lines.filter((l) => sectionOf(l) === name);
    const added = group.filter((l) => originOf(l) === "new").length;
    const counts = [
      group.length - added ? `${group.length - added} on the original scope` : "",
      added ? `${added} new` : "",
    ].filter(Boolean);
    return `<tr class="group trade"><td colspan="${columns}">${esc(name)}${compare ? ` — ${counts.join(", ")}` : ""}</td></tr>`;
  };
  const sectionTotal = (name: string) => {
    const group = lines.filter((l) => sectionOf(l) === name);
    const tax = round2(group.reduce((s, l) => s + (l.price === null ? 0 : l.tax), 0));
    const rcv = round2(group.reduce((s, l) => s + (lineRcv(l) ?? 0), 0));
    const was = round2(group.reduce((s, l) => s + l.carrierRcv, 0));
    return totalRow(`Total: ${esc(name)}`, money(tax), money(rcv), money(was), signed(round2(rcv - was)), "section");
  };

  const rows = lines
    .map((l, i) => {
      const isNew = originOf(l) === "new";
      const name = sectionOf(l);
      const starts = i === 0 || sectionOf(lines[i - 1]) !== name;
      const header = sectioned
        ? starts
          ? sectionHead(name)
          : ""
        : compare && (i === 0 || (originOf(lines[i - 1]) === "new") !== isNew)
          ? groupRow(isNew)
          : "";
      const footer = sectioned && (i === lines.length - 1 || sectionOf(lines[i + 1]) !== name) ? sectionTotal(name) : "";
      const rcv = lineRcv(l);
      // Required items are shaded; an estimated price shades the rest of the row its own colour.
      const shade = [l.tag && "req", l.highlight && "changed"].filter(Boolean).join(" ");
      return `${header}<tr${shade ? ` class="${shade}"` : ""}><td>${i + 1}</td><td class="code">${esc(l.code)}</td>${
        d.dualCodes ? `<td class="code">${esc(l.symbility || "—")}</td>` : ""
      }<td${l.tag ? ' class="reqd"' : ""}>${
        compare ? badge(l) : ""
      }${l.tag ? `<b class="tag">${l.tag} —</b> ` : ""}${esc(l.description + sidingTotal(d, l))}</td><td class="r">${l.qty.toFixed(2)}</td><td>${esc(l.unit)}</td>
<td class="r">${l.price === null ? "TBD" : money(l.price)}</td><td class="r">${l.price === null ? "—" : money(l.tax)}</td>
<td class="r">${rcv === null ? "TBD" : money(rcv)}</td>${
        compare
          ? `<td class="r">${money(l.carrierRcv)}</td><td class="r">${rcv === null ? "TBD" : signed(round2(rcv - l.carrierRcv))}</td>`
          : ""
      }</tr>${footer}`;
    })
    .join("");

  const lineTable = `<table class="lines">
<thead><tr><th>#</th>${d.dualCodes ? "<th>Xactimate</th><th>Symbility</th>" : "<th>Item</th>"}<th>Description</th><th class="r">Qty</th><th>Unit</th><th class="r">Unit price</th><th class="r">Tax</th><th class="r">${
    compare ? "Full scope RCV" : "RCV"
  }</th>${compare ? `<th class="r">${esc(d.carrierName)} RCV</th><th class="r">Variance</th>` : ""}</tr></thead>
<tbody>${rows}
${totalRow(d.overheadPct || d.profitPct || t.carrierOp ? "Subtotal — line items (before O&amp;P)" : "Subtotal — line items", money(t.tax), money(t.subtotal), money(t.carrier), signed(round2(t.subtotal - t.carrier)), "subtotal")}
${
  d.overheadPct || d.profitPct
    ? totalRow(
        `General contractor overhead (${d.overheadPct}%)`,
        "—",
        money(t.overhead),
        money(t.carrierOp / 2),
        signed(round2(t.overhead - t.carrierOp / 2)),
        ""
      ) +
      totalRow(
        `General contractor profit (${d.profitPct}%)`,
        "—",
        money(t.profit),
        money(t.carrierOp / 2),
        signed(round2(t.profit - t.carrierOp / 2)),
        ""
      )
    : ""
}
${totalRow("GRAND TOTAL (RCV)", money(t.tax), money(t.grand), money(t.carrierGrand), signed(round2(t.grand - t.carrierGrand)), "grand")}
</tbody></table>`;

  const deductibleRows = d.deductible
    ? `<tr><td>Less deductible</td><td class="r">${money(-d.deductible)}</td></tr>
<tr class="grand"><td>Grand total less deductible</td><td class="r">${money(Math.max(0, round2(t.grand - d.deductible)))}</td></tr>`
    : "";

  const reconciliation = `<table class="recon">
<thead><tr><th>Reconciliation component</th><th class="r">Amount</th></tr></thead><tbody>
<tr><td>${esc(d.carrierName)} base RCV</td><td class="r">${money(t.carrierGrand)}</td></tr>
<tr><td>Line-item additions</td><td class="r">${signed(t.additions)}</td></tr>
<tr><td>Line-item reductions</td><td class="r">${signed(t.reductions)}</td></tr>
${
  d.overheadPct || d.profitPct || t.carrierOp
    ? `<tr class="subtotal"><td>Full scope subtotal (before O&amp;P)</td><td class="r">${money(t.subtotal)}</td></tr>
<tr><td>Overhead (${d.overheadPct}%) and profit (${d.profitPct}%)</td><td class="r">${signed(round2(t.overhead + t.profit - t.carrierOp))}</td></tr>`
    : ""
}
<tr class="grand"><td>Full scope grand total</td><td class="r">${money(t.grand)}</td></tr>
<tr class="subtotal"><td>Total difference vs. ${esc(d.carrierName)}</td><td class="r">${signed(round2(t.grand - t.carrierGrand))}</td></tr>
${deductibleRows}
</tbody></table>`;

  const visitDate = (iso: string) => {
    const [y, m, day] = iso.split("-");
    return day ? `${Number(m)}/${Number(day)}/${y}` : "Date not recorded";
  };
  const visits = [...(d.visits ?? [])]
    .sort((a, b) => a.date.localeCompare(b.date))
    .map(
      (v) =>
        `<div class="visit"><b>${esc(visitDate(v.date))}${v.title ? ` — ${esc(v.title)}` : ""}</b><p>${esc(v.finding)}</p><div class="photos">${v.photos
          .map((src) => `<img src="${esc(src)}" alt="">`)
          .join("")}</div></div>`
    )
    .join("");

  const footer =
    `${d.company.name} • ${d.address}${d.claimNumber ? ` • Claim #${d.claimNumber}` : ""}`.replace(
      /["\\<>]/g,
      ""
    );

  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(d.fileName ?? `Scope estimate — ${d.insured}`)}</title>
<style>
@page { size: letter; margin: 0.5in 0.45in 0.6in;
  @bottom-left { content: "${footer}"; font: 8px Roboto, Helvetica, Arial, sans-serif; color: #7a8699; }
  @bottom-right { content: "Page " counter(page) " of " counter(pages); font: 8px Roboto, Helvetica, Arial, sans-serif; color: #7a8699; } }
* { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
html { -webkit-text-size-adjust: 100%; text-size-adjust: 100%; }
body { margin: 0; font: 10px/1.45 Roboto, Helvetica, Arial, sans-serif; color: #1c2b3f; }
header { display: flex; justify-content: space-between; border-bottom: 2px solid #10273f; padding-bottom: 8px; }
h1 { margin: 0; font-size: 20px; color: #10273f; } .sub { color: #5b6b80; }
.co { text-align: right; } .co b { font-size: 13px; color: #10273f; }
h2 { font-size: 11.5px; text-transform: uppercase; color: #10273f; border-bottom: 1px solid #c9d4e3; padding-bottom: 3px; margin: 16px 0 8px; break-after: avoid; }
table { width: 100%; border-collapse: collapse; margin-bottom: 8px; }
th { background: #10273f; color: #fff; text-align: left; font-size: 9px; padding: 5px; }
td { border: 1px solid #c9d4e3; padding: 4px 5px; vertical-align: top; }
tr { break-inside: avoid; } .r { text-align: right; } th.r { text-align: right; }
.lines td { font-size: 9px; } .code { font-family: monospace; white-space: nowrap; }
.tag { color: #9a3412; }
.src { display: inline-block; font-size: 8px; line-height: 10px; font-weight: 700; padding: 0 4px 3px; border: 1px solid; border-radius: 3px; }
@media print { .src { padding: 1px 4px 2px; } }
.src.original { background: #fff; color: #475569; border-color: #94a3b8; } .src.revised { background: #dbeafe; color: #1e40af; border-color: #60a5fa; }
.src.new { background: #166534; color: #fff; border-color: #166534; }
tr.group { break-after: avoid; } tr.group td { font-weight: 700; font-size: 10px; }
tr.group.old td { background: #e2e8f0; } tr.group.new td { background: #bbf7d0; }
tr.group.trade td { background: #cbd5e1; font-size: 11px; } tr.section td { background: #eef2f7; font-weight: 700; }
tr.req td { background: #ffedd5; } tr.changed td { background: #fdf6c3; } tr td.reqd { background: #fed7aa; } tr.missing td { background: #fde2e2; }
tr.subtotal td { background: #def7e5; font-weight: 700; } tr.grand td { background: #10273f; color: #fff; font-weight: 700; }
.info td:nth-child(odd) { background: #f1f4f9; font-weight: 700; width: 15%; }
.box { border-left: 3px solid #10273f; background: #f7f9fc; padding: 8px 10px; break-inside: avoid; }
ul { margin: 4px 0 0; padding-left: 16px; }
.note { font-style: italic; color: #5b6b80; } .key { background: #fed7aa; padding: 0 4px; }
.visit p { margin: 2px 0 6px; white-space: pre-wrap; }
.photos { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; }
.photos img { width: calc(50% - 4px); height: 2.6in; object-fit: contain; border: 1px solid #c9d4e3; break-inside: avoid; }
</style></head><body>
<header><div><h1>${esc(d.title ?? "Full Roof Replacement Estimate")}</h1><div class="sub">${esc(
  d.dualCodes ? d.subtitle.replace("Xactimate formatted", "Xactimate & Symbility formatted") : d.subtitle
)}</div></div>
<div class="co"><b>${esc(d.company.name)}</b>${d.company.contactLines.map((c) => `<div>${esc(c)}</div>`).join("")}</div></header>
${heading(compare ? `Measurement basis & variance vs. ${d.carrierName}` : "Measurement basis")}
<table class="info"><tbody>
<tr><td>Insured / customers</td><td>${esc(d.insured)}</td><td>Claim number</td><td>${esc(d.claimNumber || "—")}</td></tr>
<tr><td>Property address</td><td colspan="3">${esc(d.address)}</td></tr></tbody></table>
${measurementTable}
${heading(d.dualCodes ? "Line-item estimate (Xactimate & Symbility format)" : "Line-item estimate")}
${d.priceBasis ? `<div class="note">${esc(d.priceBasis)}</div>` : ""}
${d.lines.some((l) => l.tag) ? `<div class="note"><span class="key">Orange</span> items are required by building code (CODE) or the manufacturer's installation instructions (MFR).</div>` : ""}
${compare ? '<p class="note">Each line is marked <span class="src original">ORIGINAL</span> (on the carrier\'s scope, unchanged), <span class="src revised">REVISED</span> (on the carrier\'s scope with a changed quantity or amount) or <span class="src new">NEW</span> (added by this estimate).</p>' : ""}
${lineTable}
${d.codeNotes.length ? `<div class="box"><b>${esc(d.codeHeading)}</b>${bullets(d.codeNotes)}</div>` : ""}
${
  compare
    ? `${heading("Variance breakdown & reconciliation")}${variances.length ? `<div class="box">${bullets(variances)}</div><br>` : ""}${reconciliation}`
    : d.deductible
      ? `<table class="recon"><tbody><tr><td>Grand total</td><td class="r">${money(t.grand)}</td></tr>${deductibleRows}</tbody></table>`
      : ""
}
${visits ? `${heading("Site visits & field testing")}${visits}` : ""}
${d.notes.map((n) => `<p class="note">${esc(n)}</p>`).join("")}
</body></html>`;
}

/** The same report as Print, as a PDF file to keep. Pages break between rows and boxes, never through them. */
export async function reportPdf(html: string): Promise<Blob> {
  const [{ default: html2canvas }, { jsPDF }] = await Promise.all([import("html2canvas"), import("jspdf")]);
  // The printable area of a letter page in CSS pixels, so the text comes out the size it prints.
  const width = 730;
  const pageHeight = 950;
  const frame = document.createElement("iframe");
  frame.scrolling = "no";
  frame.style.cssText = `position:fixed;left:0;top:0;width:${width}px;height:${pageHeight}px;border:0;opacity:0;pointer-events:none;z-index:-1;`;
  // html2canvas finds where text sits by measuring a small image in this page; the app's
  // "images are blocks" styling throws that off and every line of text prints low.
  const fix = document.createElement("style");
  fix.textContent = "body > div > img { display: inline !important; }";
  document.head.appendChild(fix);
  try {
    await new Promise((resolve) => {
      frame.onload = resolve;
      frame.srcdoc = html;
      document.body.appendChild(frame);
    });
    const doc = frame.contentDocument!;
    await Promise.all(Array.from(doc.images, (img) => img.decode().catch(() => undefined)));
    const body = doc.body;
    const top = body.getBoundingClientRect().top;
    const height = body.scrollHeight;
    const blocks = Array.from(body.querySelectorAll("header, h2, tr, li, .box, .note, .visit p, img"), (el) => {
      const box = el.getBoundingClientRect();
      return { top: box.top - top, bottom: box.bottom - top, heading: el.matches("h2, tr.group") };
    });
    const canvas = await html2canvas(body, { scale: 2, windowWidth: width });

    const pages: [number, number][] = [];
    for (let start = 0; start < height - 1; ) {
      let end = Math.min(height, start + pageHeight);
      for (let moved = end < height; moved; ) {
        // A heading left at the foot of a page goes over with what it heads.
        const cut = blocks.find(
          (b) => b.top > start && b.top < end && (b.bottom > end || (b.heading && b.bottom > end - 40))
        );
        moved = !!cut;
        if (cut) end = cut.top;
      }
      pages.push([start, end]);
      start = end;
    }

    const pdf = new jsPDF({ unit: "pt", format: "letter" });
    const footer = html.match(/@bottom-left \{ content: "([^"]*)"/)?.[1] ?? "";
    const scale = canvas.width / width;
    pages.forEach(([from, to], i) => {
      const slice = document.createElement("canvas");
      slice.width = canvas.width;
      slice.height = Math.round((to - from) * scale);
      const paint = slice.getContext("2d")!;
      paint.fillStyle = "#fff";
      paint.fillRect(0, 0, slice.width, slice.height);
      paint.drawImage(canvas, 0, -Math.round(from * scale));
      if (i) pdf.addPage();
      pdf.addImage(slice.toDataURL("image/jpeg", 0.92), "JPEG", 32.4, 36, 547.2, ((to - from) * 547.2) / width);
      pdf.setFontSize(6.5);
      pdf.setTextColor(122, 134, 153);
      pdf.text(footer, 32.4, 766);
      pdf.text(`Page ${i + 1} of ${pages.length}`, 579.6, 766, { align: "right" });
    });
    return pdf.output("blob");
  } finally {
    frame.remove();
    fix.remove();
  }
}
