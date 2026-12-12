// Builds the "Claim Estimate Breakdown" PDF (Building & Scope Summary) from a
// read scope, laid out like the hand-made summary sheet contractors use.
// @ts-ignore -- remote ESM module
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'https://esm.sh/pdf-lib@1.17.1';
import type { Breakdown } from './breakdown.ts';

export interface PdfInfo {
  carrier?: string | null;
  type_of_loss?: string | null;
  insured_name?: string | null;
  claim_number?: string | null;
  property_address?: string | null;
  policy_number?: string | null;
  estimate_id?: string | null;
  price_list?: string | null;
  loss_date?: string | null;
  date_completed?: string | null;
  net_claim?: number | null; // as printed on the estimate, when it prints one
}

const NAVY = rgb(0.09, 0.15, 0.27);
const BLUE = rgb(0.0, 0.42, 0.66);
const GREY = rgb(0.4, 0.45, 0.52);
const LINE = rgb(0.82, 0.85, 0.89);
const SHADE = rgb(0.95, 0.96, 0.98);
const TOTAL = rgb(0.92, 0.95, 0.99);
const W = 612, H = 792, M = 48; // US Letter, margins

// The standard PDF fonts only cover Windows-1252; swap anything else for a close character.
const clean = (s: string) =>
  s
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[→]/g, '->')
    .replace(/[≥]/g, '>=')
    .replace(/[≤]/g, '<=')
    .replace(/[^\x20-\x7E\u00A0-\u00FF\u2013\u2014\u2022\u2026\u20AC]/g, '');

const usd = (n: number, deduct = false) => {
  const s = `$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return deduct ? `(${s})` : s;
};

class Writer {
  doc!: PDFDocument;
  page!: PDFPage;
  y = 0;
  font!: PDFFont;
  bold!: PDFFont;
  italic!: PDFFont;
  footer = '';
  pages: PDFPage[] = [];

  static async create(footer: string) {
    const w = new Writer();
    w.doc = await PDFDocument.create();
    w.font = await w.doc.embedFont(StandardFonts.Helvetica);
    w.bold = await w.doc.embedFont(StandardFonts.HelveticaBold);
    w.italic = await w.doc.embedFont(StandardFonts.HelveticaOblique);
    w.footer = clean(footer);
    w.newPage();
    return w;
  }

  newPage() {
    this.page = this.doc.addPage([W, H]);
    this.pages.push(this.page);
    this.y = H - M;
  }

  ensure(h: number) {
    if (this.y - h < M + 24) this.newPage();
  }

  wrap(text: string, font: PDFFont, size: number, width: number): string[] {
    const out: string[] = [];
    for (const para of clean(text).split('\n')) {
      let line = '';
      for (const word of para.split(/\s+/).filter(Boolean)) {
        const next = line ? `${line} ${word}` : word;
        if (font.widthOfTextAtSize(next, size) <= width) line = next;
        else {
          if (line) out.push(line);
          // a single word wider than the line: break it
          let w = word;
          while (font.widthOfTextAtSize(w, size) > width && w.length > 1) {
            let i = w.length;
            while (i > 1 && font.widthOfTextAtSize(w.slice(0, i), size) > width) i--;
            out.push(w.slice(0, i));
            w = w.slice(i);
          }
          line = w;
        }
      }
      out.push(line);
    }
    return out;
  }

  text(t: string, opts: { size?: number; font?: PDFFont; color?: ReturnType<typeof rgb>; gap?: number; width?: number } = {}) {
    const size = opts.size ?? 10, font = opts.font ?? this.font;
    const lines = this.wrap(t, font, size, opts.width ?? W - 2 * M);
    for (const l of lines) {
      this.ensure(size + 4);
      this.y -= size + 3;
      this.page.drawText(l, { x: M, y: this.y, size, font, color: opts.color ?? rgb(0.12, 0.14, 0.18) });
    }
    this.y -= opts.gap ?? 4;
  }

  heading(t: string) {
    this.ensure(40);
    this.y -= 10;
    this.text(t, { size: 14, font: this.bold, color: NAVY, gap: 4 });
    this.page.drawLine({ start: { x: M, y: this.y }, end: { x: W - M, y: this.y }, thickness: 0.8, color: LINE });
    this.y -= 10;
  }

  /** A table: widths are fractions of the line; align 'r' right-aligns a column. */
  table(
    head: string[] | null,
    rows: { cells: string[]; bold?: boolean; shade?: ReturnType<typeof rgb> }[],
    widths: number[],
    align: ('l' | 'r')[],
    size = 9,
  ) {
    const total = W - 2 * M, pad = 5;
    const cols = widths.map((f) => f * total);
    const draw = (cells: string[], font: PDFFont, color: ReturnType<typeof rgb>, fill?: ReturnType<typeof rgb>, rule = LINE) => {
      const wrapped = cells.map((c, i) => this.wrap(c, font, size, cols[i] - 2 * pad));
      const h = Math.max(...wrapped.map((w) => w.length)) * (size + 3) + 2 * pad;
      if (this.y - h < M + 24) {
        this.newPage();
        if (head) drawHead();
      }
      let x = M;
      if (fill) this.page.drawRectangle({ x: M, y: this.y - h, width: total, height: h, color: fill });
      wrapped.forEach((lines, i) => {
        lines.forEach((l, j) => {
          const tw = font.widthOfTextAtSize(l, size);
          const tx = align[i] === 'r' ? x + cols[i] - pad - tw : x + pad;
          this.page.drawText(l, { x: tx, y: this.y - pad - (j + 1) * (size + 3) + 3, size, font, color });
        });
        x += cols[i];
      });
      this.y -= h;
      this.page.drawLine({ start: { x: M, y: this.y }, end: { x: W - M, y: this.y }, thickness: 0.6, color: rule });
    };
    const drawHead = () => head && draw(head, this.bold, rgb(1, 1, 1), NAVY, NAVY);
    drawHead();
    for (const r of rows) draw(r.cells, r.bold ? this.bold : this.font, rgb(0.12, 0.14, 0.18), r.shade);
    this.y -= 8;
  }

  /** Large figures in boxes, two to a row: the main claim numbers. */
  tiles(items: { label: string; value: string; fill: ReturnType<typeof rgb>; color: ReturnType<typeof rgb> }[]) {
    const gap = 10, h = 54, w = (W - 2 * M - gap) / 2;
    for (let i = 0; i < items.length; i += 2) {
      this.ensure(h + gap);
      items.slice(i, i + 2).forEach((t, j) => {
        const x = M + j * (w + gap), y = this.y - h;
        this.page.drawRectangle({ x, y, width: w, height: h, color: t.fill, borderColor: LINE, borderWidth: 0.8 });
        this.page.drawText(clean(t.label).toUpperCase(), { x: x + 10, y: y + h - 16, size: 8, font: this.bold, color: GREY });
        this.page.drawText(clean(t.value), { x: x + 10, y: y + 12, size: 20, font: this.bold, color: t.color });
      });
      this.y -= h + gap;
    }
  }

  finish() {
    const n = this.pages.length;
    this.pages.forEach((p, i) => {
      p.drawLine({ start: { x: M, y: M - 6 }, end: { x: W - M, y: M - 6 }, thickness: 0.6, color: LINE });
      p.drawText(this.footer, { x: M, y: M - 20, size: 8, font: this.font, color: GREY });
      const pg = `Page ${i + 1} of ${n}`;
      p.drawText(pg, { x: W - M - this.font.widthOfTextAtSize(pg, 8), y: M - 20, size: 8, font: this.font, color: GREY });
    });
    return this.doc.save();
  }
}

export async function renderBreakdownPdf(info: PdfInfo, b: Breakdown): Promise<Uint8Array> {
  const claimRef = [info.estimate_id ? `Estimate ${info.estimate_id}` : '', info.claim_number ? `Claim #${info.claim_number}` : '']
    .filter(Boolean)
    .join(' — ');
  const w = await Writer.create(claimRef || 'Claim Estimate Breakdown');

  w.text('INSURANCE CLAIM ESTIMATE BREAKDOWN', { size: 9, font: w.bold, color: BLUE, gap: 2 });
  w.text('Building & Scope Summary', { size: 22, font: w.bold, color: NAVY, gap: 2 });
  const sub = [info.carrier, info.type_of_loss ? `${info.type_of_loss} Loss Evaluation` : ''].filter(Boolean).join(' — ');
  if (sub) w.text(sub, { size: 10.5, color: GREY, gap: 6 });
  w.page.drawLine({ start: { x: M, y: w.y }, end: { x: W - M, y: w.y }, thickness: 2, color: NAVY });
  w.y -= 14;

  const kv = [
    ['Insured', info.insured_name, 'Claim Number', info.claim_number],
    ['Property', info.property_address, 'Policy Number', info.policy_number],
    [
      'Estimate ID',
      [info.estimate_id, info.price_list ? `(Price List: ${info.price_list})` : ''].filter(Boolean).join(' '),
      'Date of Loss',
      [info.loss_date, info.date_completed ? `(Completed: ${info.date_completed})` : ''].filter(Boolean).join(' '),
    ],
  ].filter((r) => r[1] || r[3]);
  if (kv.length) {
    w.table(
      null,
      kv.map((r) => ({ cells: r.map((c) => String(c ?? '—')) })),
      [0.16, 0.34, 0.17, 0.33],
      ['l', 'l', 'l', 'l'],
    );
  }

  const tax = `Sales Tax${b.tax_rate ? ` (${b.tax_rate}%)` : ''}`;
  const hasOp = b.totals.overhead_and_profit > 0;
  w.heading('1. Breakdown by Building');
  w.table(
    ['Building #', 'Building / Area Included', 'Coverage', 'Line Items', ...(hasOp ? ['O&P'] : []), tax, 'RCV', 'Deprec.', 'ACV'],
    [
      ...b.coverages.map((c) => ({
        cells: [
          c.label,
          c.areas || '—',
          c.name,
          usd(c.line_items),
          ...(hasOp ? [usd(c.overhead_and_profit)] : []),
          usd(c.sales_tax),
          usd(c.rcv),
          usd(c.recoverable_depreciation + c.non_recoverable_depreciation, true),
          usd(c.acv),
        ],
      })),
      {
        cells: [
          'Combined Totals',
          '',
          '',
          usd(b.totals.line_items),
          ...(hasOp ? [usd(b.totals.overhead_and_profit)] : []),
          usd(b.totals.sales_tax),
          usd(b.totals.rcv),
          usd(b.totals.recoverable_depreciation + b.totals.non_recoverable_depreciation, true),
          usd(b.totals.acv),
        ],
        bold: true,
        shade: TOTAL,
      },
    ],
    hasOp ? [0.09, 0.19, 0.12, 0.1, 0.09, 0.09, 0.11, 0.1, 0.11] : [0.1, 0.22, 0.13, 0.11, 0.1, 0.12, 0.11, 0.11],
    hasOp ? ['l', 'l', 'l', 'r', 'r', 'r', 'r', 'r', 'r'] : ['l', 'l', 'l', 'r', 'r', 'r', 'r', 'r'],
    8,
  );

  w.heading('2. Overall Scope Financial Summary');
  const cols = [...b.coverages, b.totals] as (typeof b.totals)[];
  const head = ['Financial Summary Component', ...b.coverages.map((c) => `${c.name} (${c.label.replace('Building ', 'Bldg ')})`), 'Total Scope'];
  const line = (label: string, f: (c: typeof b.totals) => number, deduct = false, strong = false, show = true) =>
    show ? [{ cells: [label, ...cols.map((c) => usd(f(c), deduct))], bold: strong, shade: strong ? SHADE : undefined }] : [];
  const n = cols.length;
  const first = n > 3 ? 0.32 : 0.46;
  w.table(
    head,
    [
      ...line('Line Item Total (Materials & Labor)', (c) => c.line_items),
      ...line('Overhead & Profit', (c) => c.overhead_and_profit, false, false, hasOp),
      ...line(tax, (c) => c.sales_tax),
      ...line('Replacement Cost Value (RCV)', (c) => c.rcv, false, true),
      ...line('Less Recoverable Depreciation', (c) => c.recoverable_depreciation, true),
      ...line('Less Non-Recoverable Depreciation', (c) => c.non_recoverable_depreciation, true, false, b.totals.non_recoverable_depreciation > 0),
      ...line('Actual Cash Value (ACV)', (c) => c.acv, false, true),
      ...line(`Less Policy Deductible Applied (${usd(b.deductible_total)} Total)`, (c) => c.deductible, true),
      ...line('Upfront Net Claim Payment (ACV Less Deductible)', (c) => c.upfront),
      ...line('Plus Recoverable Depreciation (Upon Completion)', (c) => c.recoverable_depreciation),
      ...line('Maximum Net Claim (If Depreciation Recovered)', (c) => c.max_claim, false, true),
    ],
    [first, ...Array(n).fill((1 - first) / n)],
    ['l', ...Array(n).fill('r')],
    9,
  );

  const notes = b.coverages.filter((c) => c.highlights);
  if (notes.length) {
    w.heading('3. Scope Highlights by Building');
    for (const c of notes) {
      w.text(`•  ${c.label} — ${c.name} (${usd(c.line_items)} pre-tax): ${c.highlights}`, { size: 10, gap: 6 });
    }
  }
  if (b.checks.length) {
    w.heading('Figures to check against the estimate');
    for (const c of b.checks) w.text(`•  ${c}`, { size: 9.5, gap: 4 });
  }
  // The main numbers, large, at the end of the document.
  const net = info.net_claim ?? b.totals.upfront;
  w.heading('Claim Numbers');
  w.tiles([
    { label: 'Replacement Cost Value (RCV)', value: usd(b.totals.rcv), fill: rgb(1, 1, 1), color: NAVY },
    { label: 'Actual Cash Value (ACV)', value: usd(b.totals.acv), fill: rgb(1, 1, 1), color: NAVY },
    {
      label: 'Deductible',
      value: b.deductible_total > 0 ? usd(b.deductible_total) : 'Not on estimate',
      fill: rgb(1, 0.97, 0.88),
      color: rgb(0.55, 0.33, 0.0),
    },
    { label: 'Net Claim Payment', value: usd(net), fill: rgb(0.93, 0.98, 0.94), color: rgb(0.08, 0.45, 0.2) },
  ]);

  // The homeowner's two checks.
  const rec = b.totals.recoverable_depreciation;
  w.heading('Homeowner Checks');
  w.tiles([
    { label: 'First Check (ACV less deductible, paid now)', value: usd(net), fill: TOTAL, color: NAVY },
    { label: 'Final Check (depreciation, when work is done)', value: usd(rec), fill: TOTAL, color: NAVY },
    { label: 'Total to Homeowner (both checks)', value: usd(net + rec), fill: rgb(0.93, 0.98, 0.94), color: rgb(0.08, 0.45, 0.2) },
  ]);
  w.text('Prepared from the carrier estimate by TrussCTR. Verify all figures against the original estimate.', {
    size: 8,
    font: w.italic,
    color: GREY,
  });
  return w.finish();
}
