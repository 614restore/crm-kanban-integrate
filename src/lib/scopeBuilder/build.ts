/**
 * Turns roof measurements (and the carrier's scope, when there is one) into the
 * data for the printed estimate. Prices are only ever the carrier's, or ones a
 * person has entered before; anything else stays blank.
 */
import type { CarrierLine, CarrierScope } from "./carrier";
import { bySection, round2, type ReportData, type ReportLine } from "./report";

export type Trade = "roof" | "siding" | "gutters" | "interior";

export interface Measurements {
  source: string;
  areaSqft: number;
  eavesFt: number;
  rakesFt: number;
  ridgesFt: number;
  hipsFt: number;
  valleysFt: number;
  stepFt: number;
  facets: number;
  pitch: string;
}

/** What a wall report gives beyond the area. 0 = not in the report, so no line for it. */
export interface WallDetails {
  source: string;
  baseFt: number;
  topFt: number;
  outsideCornerFt: number;
  insideCornerFt: number;
  maxHeightFt: number;
  caulkTubes: number;
}

export interface RememberedPrice {
  price: number;
  taxPerUnit: number;
  /** Set when the price came from an online search, so it stays labelled. */
  source?: string;
  /** Set when the price is an AI estimate, so it stays labelled. */
  ai?: boolean;
}

export interface BuildInput {
  company: ReportData["company"];
  insured: string;
  address: string;
  claimNumber: string;
  trades: Trade[];
  measurements: Measurements | null;
  wallAreaSqft: number;
  walls?: WallDetails | null;
  carrier: CarrierScope | null;
  /** Shingle waste. */
  wastePct: number;
  /** Siding and trim waste; 10% when not given. */
  sidingWastePct?: number;
  /** Eave overhang, used for the ice barrier's 24" inside the wall line. */
  overhangIn: number;
  overheadPct: number;
  profitPct: number;
  remembered: Record<string, RememberedPrice>;
}

export interface BuiltLine extends ReportLine {
  /** Identifies the item for remembering its price. */
  key: string;
  priceFrom: "carrier" | "saved" | "online" | "ai" | "none";
  /** The page an online price came from. */
  source?: string;
}

export type BuiltData = Omit<ReportData, "lines"> & {
  lines: BuiltLine[];
  warnings: string[];
  /** The carrier's sales tax rate (0.0725 for 7.25%); 0 when its lines show none. */
  taxRate: number;
};

/** The rate the carrier charged, read from its taxed lines, to the nearest 0.01%. */
export const carrierTaxRate = (lines: CarrierLine[]) => {
  const taxed = lines.filter((l) => l.tax > 0 && l.price > 0);
  const base = taxed.reduce((s, l) => s + l.qty * l.price, 0);
  return base ? Math.round((taxed.reduce((s, l) => s + l.tax, 0) / base) * 10000) / 10000 : 0;
};

/** Sales tax on a line priced here. Permit fees are not taxed. */
export const lineTax = (key: string, qty: number, price: number | null, rate: number) =>
  price === null || key.startsWith("permit:") ? 0 : round2(qty * price * rate);

// Symbility codes are taken from the company's own sample estimate. Items it does not list get none.
export const SYMBILITY: Record<string, string> = {
  permit: "GEN-PRM-001",
  tearoff: "RFG-REM-LAM",
  shingles: "RFG-SHG-LAM",
  felt: "RFG-UND-15L",
  ice: "RFG-UND-IWS",
  starter: "RFG-STR-UNI",
  drip: "RFG-DRP-ALM",
  ridge: "RFG-RDG-HPR",
  step: "RFG-FLS-STP",
};

/** Lines kept from the carrier's scope that the sample estimate has codes for: [match, Xactimate, Symbility]. */
const CARRIER_CODES: [RegExp, string, string][] = [
  [/pipe (jack|flashing)/i, "RFG FLPIPE", "RFG-FLS-PIP"],
  [/turtle/i, "RFG VENTT", "RFG-VNT-TRT"],
  [/exhaust cap.*6\D{0,6}8/i, "RFG EXCAP8", "RFG-VNT-EXH"],
  [/remove.*charge.*high roof/i, "RFG HIGH-", "RFG-REM-HGH"],
  [/charge for high roof/i, "RFG HIGH", "RFG-INS-HGH"],
  [/tarp/i, "TMP TARP+", "TMP-TRP-001"],
  [/building permit/i, "RFG PERMIT", "GEN-PRM-001"],
];

export const tradeOf = (description: string): Trade | "general" => {
  const d = description.toLowerCase();
  if (/gutter|downspout/.test(d)) return "gutters";
  if (
    /drywall|ceiling|carpet|baseboard|wallpaper|cabinet|interior|texture|seal\/prime|floor(?!\s*perimeter)|insulation|paint the (walls|ceiling)/.test(
      d
    )
  )
    return "interior";
  if (
    /shingle|roof|felt|underlayment|ice & water|drip edge|ridge|starter course|flashing|turtle|pipe jack|exhaust cap|valley|skylight|cricket|chimney/.test(
      d
    )
  )
    return "roof";
  if (/siding|house ?wrap|fascia|soffit|shutter|window|screen|j-channel|corner post/.test(d))
    return "siding";
  return "general";
};

const lf = (n: number) => `${n.toFixed(2)} LF`;
/** Shingles are sold in thirds of a square (bundles). */
const toBundles = (squares: number) => Math.ceil(squares * 3 - 1e-6) / 3;

interface Wanted {
  key: string;
  trade: Trade;
  code: string;
  description: string;
  tag: ReportLine["tag"];
  qty: number;
  unit: string;
  match?: RegExp;
  not?: RegExp;
}

export function buildScope(input: BuildInput): BuiltData {
  const { carrier, measurements: m, trades } = input;
  const ohio = /\bOH\b|\bOhio\b/.test(input.address);
  const sidingWaste = input.sidingWastePct ?? 10;
  const withWaste = (qty: number) => (qty * (100 + sidingWaste)) / 100;
  const warnings = [...(carrier?.warnings ?? [])];
  const taxRate = carrierTaxRate(carrier?.lines ?? []);
  const inScope = (l: CarrierLine) => {
    const t = tradeOf(l.description);
    return t === "general" || trades.includes(t) || /permit/i.test(l.description);
  };
  const open = new Set(carrier?.lines.filter(inScope) ?? []);
  const wanted: Wanted[] = [];
  const add = (w: Wanted) => {
    if (w.qty > 0.004) wanted.push({ ...w, qty: round2(w.qty) });
  };

  let iceSf = 0;
  if (trades.includes("roof") && m) {
    const rise = parseFloat(m.pitch) || 0;
    const slope = Math.sqrt(1 + (rise / 12) ** 2);
    // 24" inside the wall line, measured along the slope, plus the overhang; 36" minimum at 8/12 and steeper.
    const widthIn = Math.max(input.overhangIn * slope + 24, rise >= 8 ? 36 : 0);
    iceSf = round2((m.eavesFt * widthIn) / 12 + m.valleysFt * 3);
    const carrierIce = carrier?.lines.find((l) => /ice (&|and) water/i.test(l.description));
    if (carrierIce && carrierIce.qty > iceSf) iceSf = carrierIce.qty;
    const squares = m.areaSqft / 100;
    const edges = m.eavesFt + m.rakesFt;
    // New shingles match what the carrier's scope shows. 3-tab has its own keys so a laminated price is never reused.
    const threeTab = !!carrier?.lines.some((l) => /3[\s-]*tab/i.test(l.description) && !/starter|ridge/i.test(l.description));

    add({
      key: threeTab ? "tearoff-3tab" : "tearoff",
      trade: "roof",
      code: threeTab ? "—" : "RFG ARMV",
      description: `Tear off, haul & dispose of comp. shingles - ${threeTab ? "3 tab" : "Laminated"}`,
      tag: "",
      qty: squares,
      unit: "SQ",
      match: /(tear off|remove).*shingle/i,
      not: /additional charge/i,
    });
    add({
      key: threeTab ? "shingles-3tab" : "shingles",
      trade: "roof",
      code: threeTab ? "—" : "RFG 300",
      description: `${threeTab ? "3 tab - 25 yr. comp." : "Laminated comp."} shingle roofing, without felt (${input.wastePct}% waste, rounded up to full bundles)`,
      tag: "",
      qty: toBundles(squares * (1 + input.wastePct / 100)),
      unit: "SQ",
      match: /shingle rfg|shingle roofing|laminated - comp|3 tab/i,
      not: /tear off|remove|starter|ridge|additional charge/i,
    });
    add({
      key: "felt",
      trade: "roof",
      code: "RFG FELT15",
      description: "Roofing underlayment (roof area less the ice & water barrier)",
      tag: "",
      qty: Math.max(0, m.areaSqft - iceSf) / 100,
      unit: "SQ",
      match: /felt|underlayment/i,
      not: /without felt|w\/out felt|shingle/i,
    });
    add({
      key: "ice",
      trade: "roof",
      code: "RFG IWS",
      description: "Ice & water barrier (eaves and valleys)",
      tag: ohio ? "CODE" : "",
      qty: iceSf,
      unit: "SF",
      match: /ice (&|and) water/i,
    });
    add({
      key: "starter",
      trade: "roof",
      code: "RFG ASTR",
      description: "Asphalt starter course (eaves + rakes)",
      tag: "MFR",
      qty: edges,
      unit: "LF",
      match: /starter/i,
      not: /shingle rfg|siding/i,
    });
    add({
      key: "drip",
      trade: "roof",
      code: "RFG DRIP",
      description: "Drip edge (eaves + rakes)",
      tag: "MFR",
      qty: edges,
      unit: "LF",
      match: /drip edge/i,
    });
    add({
      key: "ridge",
      trade: "roof",
      code: "RFG RIDGC",
      description: "Hip / ridge cap, composition shingles",
      tag: "",
      qty: m.ridgesFt + m.hipsFt,
      unit: "LF",
      match: /ridge cap|hip \/ ridge/i,
    });
    add({
      key: "step",
      trade: "roof",
      code: "RFG STEP",
      description: "Step flashing at roof-to-wall intersections",
      tag: ohio ? "CODE" : "",
      qty: m.stepFt,
      unit: "LF",
      match: /step flashing/i,
    });
    if (rise >= 7 && !carrier?.lines.some((l) => /steep/i.test(l.description))) {
      add({
        key: "steep",
        trade: "roof",
        code: "RFG STEEP",
        description: `Additional charge for steep roof (${m.pitch})`,
        tag: "",
        qty: squares,
        unit: "SQ",
      });
    }
  }
  if (
    trades.includes("gutters") &&
    m &&
    !carrier?.lines.some((l) => tradeOf(l.description) === "gutters")
  ) {
    add({
      key: "gutter",
      trade: "gutters",
      code: "SFG GUTA",
      description: "Gutter, aluminum, remove and replace (eaves)",
      tag: "",
      qty: m.eavesFt,
      unit: "LF",
    });
  }
  if (trades.includes("siding") && input.wallAreaSqft) {
    const theirs =
      carrier?.lines.filter(
        (l) => l.unit === "SF" && /siding/i.test(l.description) && !/wrap/i.test(l.description)
      ) ?? [];
    // A carrier's "R&R" price covers both halves, so it is compared with one line, not two.
    if (theirs.some((l) => /(R&R|remove (and|&) replace)/i.test(l.description))) {
      add({
        key: "siding-rr",
        trade: "siding",
        code: "SDG",
        description: "Remove and replace siding",
        tag: "",
        qty: input.wallAreaSqft,
        unit: "SF",
        match: /siding/i,
        not: /wrap/i,
      });
      // The R&R quantity is the wall itself. Waste is installed material with nothing to remove, so it is its own line.
      add({
        key: "siding-waste",
        trade: "siding",
        code: "SDG",
        description: `Siding, install: ${sidingWaste}% waste`,
        tag: "",
        qty: Math.round(withWaste(input.wallAreaSqft)) - input.wallAreaSqft,
        unit: "SF",
      });
    } else {
      add({
        key: "siding-off",
        trade: "siding",
        code: "SDG",
        description: "Remove siding",
        tag: "",
        qty: input.wallAreaSqft,
        unit: "SF",
        match: /(remove|tear off).*siding/i,
        not: /wrap/i,
      });
      add({
        key: "siding",
        trade: "siding",
        code: "SDG",
        description: `Siding, install (${sidingWaste}% waste)`,
        tag: "",
        qty: Math.round(withWaste(input.wallAreaSqft)),
        unit: "SF",
        match: /siding/i,
        not: /remove|tear off|wrap|detach/i,
      });
    }
    if (!carrier?.lines.some((l) => /house ?wrap/i.test(l.description))) {
      add({
        key: "housewrap",
        trade: "siding",
        code: "SDG WRAP",
        description: "House wrap / weather barrier (7% overlap)",
        tag: ohio ? "CODE" : "",
        qty: Math.round(input.wallAreaSqft * 1.07),
        unit: "SF",
      });
    }
    const w = input.walls;
    if (w) {
      const extra = (
        key: string,
        description: string,
        qty: number,
        unit: string,
        match: RegExp,
        tag: ReportLine["tag"] = ""
      ) => add({ key, trade: "siding", code: "SDG", description, tag, qty, unit, match });
      extra("siding-starter", "Siding starter strip (wall base)", Math.ceil(w.baseFt), "LF", /starter strip|siding.*starter/i);
      extra("corner-out", "Outside corner post", w.outsideCornerFt, "LF", /outside corner/i);
      extra("corner-in", "Inside corner post", w.insideCornerFt, "LF", /inside corner/i);
      extra("frieze", `Wall top trim and J-channel (${sidingWaste}% waste)`, Math.ceil(withWaste(w.topFt)), "LF", /j-?channel|frieze/i);
      extra("kickout", "Kick-out flashing at roof-to-wall ends (allowance)", 4, "EA", /kick.?out|diverter/i, ohio ? "CODE" : "");
      extra("caulk", "Exterior caulk / sealant, paintable and color-matched", w.caulkTubes, "EA", /caulk|sealant/i);
      if (w.maxHeightFt > 12)
        extra("high-wall", `High wall access (up to ${w.maxHeightFt} ft)`, 1, "EA", /high wall|scaffold/i);
      // A roof tear-off line already includes hauling its debris.
      if (!trades.includes("roof"))
        add({ key: "dumpster", trade: "siding", code: "DMO", description: "Dumpster load, siding debris", tag: "", qty: 1, unit: "EA", match: /dumpster/i });
      warnings.push(
        "Kick-out flashing (4) is an allowance, not a measurement. Check the roof-to-wall ends on site."
      );
    }
    const allowed = Math.max(0, ...theirs.map((l) => l.qty));
    if (allowed && allowed < input.wallAreaSqft / 2) {
      warnings.push(
        `The carrier allows ${allowed} SF of siding; this estimate replaces all ${input.wallAreaSqft} SF in the wall report. Keep it only if you are claiming the whole house.`
      );
    }
  }

  // Every scope carries a permit line. Fees differ by town, so a saved one is only reused for the same town.
  add({
    key: `permit:${input.address.split(",").slice(1).join(",").trim().toLowerCase()}`,
    trade: trades[0] ?? "roof",
    code: trades.includes("roof") ? "RFG PERMIT" : "—",
    description: "Building permit (receipted cost)",
    tag: ohio ? "CODE" : "",
    qty: 1,
    unit: "EA",
    match: /permit/i,
  });

  const lines: BuiltLine[] = [];
  let carrierOp = 0;
  const priced = (key: string, qty: number) => {
    const s = input.remembered[key];
    return s
      ? {
          price: s.price,
          tax: taxRate ? lineTax(key, qty, s.price, taxRate) : round2(s.taxPerUnit * qty),
          priceFrom: s.source ? ("online" as const) : s.ai ? ("ai" as const) : ("saved" as const),
          source: s.source,
        }
      : { price: null, tax: 0, priceFrom: "none" as const };
  };

  for (const w of wanted) {
    const hits = [...open].filter(
      (l) => w.match?.test(l.description) && !w.not?.test(l.description) && l.unit === w.unit
    );
    hits.forEach((h) => open.delete(h));
    const hit = hits[0];
    carrierOp += hits.reduce((s, h) => s + h.op, 0);
    lines.push({
      key: w.key,
      section: w.key.startsWith("permit:")
        ? "General conditions"
        : { roof: "Roofing", siding: "Siding", gutters: "Gutters", interior: "Interior" }[w.trade],
      code: w.code,
      symbility: SYMBILITY[w.key.split(":")[0]],
      description: w.description,
      tag: w.tag,
      qty: w.qty,
      unit: w.unit,
      carrierRcv: round2(hits.reduce((s, h) => s + h.rcv - h.op, 0)),
      ...(!carrier
        ? {}
        : hit
          ? {
              origin: Math.abs(hits.reduce((s, h) => s + h.qty, 0) - w.qty) < 0.005 ? ("original" as const) : ("revised" as const),
              carrierNums: hits.map((h) => h.num),
              carrierQty: `${hits.reduce((s, h) => s + h.qty, 0).toFixed(2)} ${hit.unit}`,
            }
          : { origin: "new" as const }),
      ...(hit && hit.price > 0
        ? {
            price: hit.price,
            tax: round2((hit.tax / hit.qty) * w.qty),
            priceFrom: "carrier" as const,
          }
        : priced(w.key, w.qty)),
    });
  }
  // A whole-house replacement is well past a minimum charge: the line stays, at zero, so the report shows it coming off.
  const allowedSiding = carrier?.lines.filter((l) => l.unit === "SF" && /siding/i.test(l.description)).map((l) => l.qty) ?? [];
  const fullSiding = trades.includes("siding") && Math.max(0, ...allowedSiding) < input.wallAreaSqft / 2;

  // A measured roof replacement covers the carrier's shingle-by-shingle repairs and roofing minimum, the same way.
  const fullRoof = trades.includes("roof") && !!m;
  const isRoofRepair = (l: CarrierLine) =>
    /roofing labor minimum/i.test(l.description) ||
    (l.unit === "EA" && /per shingle|3[\s-]*tab.*shingle/i.test(l.description));
  const zeroed: number[] = [];

  // Whatever else is on the carrier's scope stays as they wrote it, including other trades: a supplement
  // has to carry everything already on the original.
  for (const l of (carrier?.lines ?? []).filter((l) => open.has(l) || !inScope(l))) {
    carrierOp += l.op;
    const repair = fullRoof && isRoofRepair(l);
    if (repair) zeroed.push(l.num);
    const dropped = repair || (fullSiding && /siding labor minimum/i.test(l.description));
    const permit = /building permit/i.test(l.description);
    const [, code, symbility] = CARRIER_CODES.find(([re]) => re.test(l.description)) ?? [];
    lines.push({
      key: l.description.toLowerCase(),
      code: code ?? "—",
      symbility,
      description: `${l.description} (per carrier${dropped ? ", not charged on a full replacement" : ""})`,
      tag: permit && ohio ? "CODE" : "",
      qty: dropped ? 0 : l.qty,
      unit: l.unit,
      price: l.price || null,
      tax: dropped ? 0 : l.tax,
      priceFrom: l.price ? "carrier" : "none",
      carrierRcv: round2(l.rcv - l.op),
      origin: dropped ? "revised" : "original",
      carrierNums: [l.num],
      carrierQty: `${l.qty.toFixed(2)} ${l.unit}`,
    });
  }
  if (zeroed.length)
    warnings.push(
      `Set to zero because this estimate replaces the roof: carrier line(s) ${zeroed.join(", ")}. If one is for a different roof, put its quantity back.`
    );
  // On a supplement the original items come first, in the carrier's order, then the new ones.
  if (carrier) {
    const place = (l: BuiltLine) => (l.carrierNums ? Math.min(...l.carrierNums) : Number.MAX_SAFE_INTEGER);
    lines.sort((a, b) => place(a) - place(b));
  }

  const notes: string[] = [];
  if (taxRate)
    notes.push(
      `Sales tax on items added or repriced here is ${+(taxRate * 100).toFixed(2)}%, matching the ${carrier!.carrierName} estimate. Permit fees are not taxed.`
    );
  if (!ohio)
    warnings.push("Building-code citations are only built in for Ohio, so this estimate has none.");

  const codeNotes: ReportData["codeNotes"] = [];
  const has = (key: string) => lines.some((l) => l.key === key);
  if (trades.includes("siding") && input.walls)
    notes.push(
      "Window, door and garage trim, detach-and-reset items, sheathing and furring strips are not included; confirm them on site and after tear-off."
    );
  if (ohio) {
    if (has("housewrap"))
      codeNotes.push({
        title: "Water-resistive barrier (703.2)",
        text: "One layer of No. 15 asphalt felt or another approved water-resistive barrier is applied over the studs or sheathing of all exterior walls.",
      });
    if (has("kickout"))
      codeNotes.push({
        title: "Kick-out flashing (903.2.1)",
        text: "A flashing is installed to divert water away from where the eave of a sloped roof intersects a vertical sidewall.",
      });
    if (has("ice"))
      codeNotes.push({
        title: "Ice barrier (905.1.2)",
        text: "Where a history of ice forming is designated, a self-adhering sheet (or two cemented layers) extends from the lowest roof edges to at least 24 inches inside the exterior wall line, measured along the slope.",
      });
    if (has("step"))
      codeNotes.push({
        title: "Wall flashing (903.2.1, 905.2.8.3)",
        text: "Flashing is required at wall and roof intersections. Against a vertical sidewall it is continuous or step flashing, at least 4 inches high and 4 inches wide.",
      });
    if (has("drip") || has("starter"))
      codeNotes.push({
        title: "Drip edge and starter course (905.1)",
        text: "Roof coverings are installed in accordance with the manufacturer's installation instructions.",
      });
    if (lines.some((l) => /building permit/i.test(l.description)))
      codeNotes.push({
        title: "Building permit",
        text: "Billed at the receipted cost where the local building department requires a permit.",
      });
    if (has("tearoff") || has("tearoff-3tab"))
      codeNotes.push({
        title: "Roof replacement (908.3)",
        text: "Replacement includes removing the existing roof covering down to the deck.",
      });
  }

  const measurements: ReportData["measurements"] = [];
  const row = (
    item: string,
    ours: number,
    text: string,
    theirs: number | null,
    theirsText: string,
    use: string
  ) => {
    const diff = theirs === null ? null : round2(ours - theirs);
    measurements.push({
      item,
      measured: text,
      carrier: theirs === null ? "—" : theirsText,
      note: carrier
        ? diff === null
          ? use
          : diff === 0
            ? "Matches"
            : `${diff > 0 ? "+" : ""}${diff.toFixed(2)}`
        : use,
      tone: diff ? "changed" : undefined,
    });
  };
  if (trades.includes("siding") && input.wallAreaSqft) {
    // The largest siding line, so a separate remove and install pair is not counted twice.
    const sf = Math.max(
      0,
      ...(carrier?.lines
        .filter(
          (l) => l.unit === "SF" && /siding/i.test(l.description) && !/wrap/i.test(l.description)
        )
        .map((l) => l.qty) ?? [])
    );
    row(
      "Wall area (siding)",
      input.wallAreaSqft,
      `${input.wallAreaSqft} SF`,
      sf || null,
      `${sf} SF`,
      "Siding quantities"
    );
    const w = input.walls;
    if (w) {
      const extra = (item: string, value: number, unit: string, use: string) => {
        if (value) row(item, value, `${value.toFixed(unit === "LF" ? 2 : 0)} ${unit}`, null, "", use);
      };
      extra("Wall base", w.baseFt, "LF", "Starter strip");
      extra("Wall top", w.topFt, "LF", `Trim and J-channel (+${sidingWaste}% waste)`);
      extra("Outside corners", w.outsideCornerFt, "LF", "Outside corner post");
      extra("Inside corners", w.insideCornerFt, "LF", "Inside corner post");
      extra(`Siding with ${sidingWaste}% waste`, Math.round(withWaste(input.wallAreaSqft)), "SF", "Siding install");
      extra("Barrier with 7% overlap", Math.round(input.wallAreaSqft * 1.07), "SF", "House wrap");
    }
  }
  if (m) {
    const c = carrier;
    row(
      "Total roof area",
      m.areaSqft,
      `${m.areaSqft.toFixed(0)} SF (${(m.areaSqft / 100).toFixed(2)} SQ)`,
      c?.surfaceAreaSqft ?? null,
      `${c?.surfaceAreaSqft} SF`,
      "Tear-off, shingles, underlayment"
    );
    row("Eaves", m.eavesFt, lf(m.eavesFt), null, "", "Ice barrier, starter, drip edge");
    row("Rakes", m.rakesFt, lf(m.rakesFt), null, "", "Starter, drip edge");
    row(
      "Eaves + rakes",
      m.eavesFt + m.rakesFt,
      lf(m.eavesFt + m.rakesFt),
      c?.perimeterFt ?? null,
      `${c?.perimeterFt} LF`,
      "Starter, drip edge"
    );
    row(
      "Ridges + hips",
      m.ridgesFt + m.hipsFt,
      lf(m.ridgesFt + m.hipsFt),
      c?.ridgeFt ?? null,
      `${c?.ridgeFt} LF`,
      "Ridge cap"
    );
    if (m.valleysFt) row("Valleys", m.valleysFt, lf(m.valleysFt), null, "", "Ice barrier");
    if (m.stepFt) row("Step flashing", m.stepFt, lf(m.stepFt), null, "", "Step flashing");
    row("Pitch / facets", 0, `${m.pitch} (${m.facets} facets)`, null, "", "Steepness charges");
  }

  const title =
    trades.join() === "roof"
      ? "Full Roof Replacement Estimate"
      : trades.join() === "siding"
        ? "Siding Replacement Estimate"
        : "Scope of Work Estimate";

  return {
    title,
    company: input.company,
    subtitle: `${trades.map((t) => t[0].toUpperCase() + t.slice(1)).join(", ")} • Xactimate formatted scope`,
    insured: input.insured,
    claimNumber: input.claimNumber,
    address: input.address,
    carrierName: carrier ? `${carrier.carrierName} scope` : "",
    carrierOp: round2(carrierOp),
    priceBasis: carrier?.priceList
      ? `Unit prices marked by the carrier are from its estimate ${carrier.estimateId} (price list ${carrier.priceList}). Items marked TBD are not included in any total.`
      : "Items marked TBD are not included in any total.",
    measuredLabel: m?.source ?? input.walls?.source ?? "Measured",
    measurements,
    lines: bySection(lines),
    overheadPct: input.overheadPct,
    profitPct: input.profitPct,
    codeHeading: `Code and installation basis (Residential Code of Ohio, OAC ${
      has("housewrap") ? "4101:8-7-01 and 8-9-01" : "4101:8-9-01"
    }, effective July 1, 2019)`,
    codeNotes,
    notes,
    warnings,
    taxRate,
  };
}
