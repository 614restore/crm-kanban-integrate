import {
  ESTIMATE_SAVED,
  snapshotFromLines,
  type EstimateEdit,
  type ScopeSnapshot,
} from "@/lib/scopeBuilder/saved";
import { fillClaimFromScope, type ClaimFields, type ScopeExtract } from "@/lib/scopeCustomer";
import React, { useEffect, useRef, useState } from "react";
import { X, Loader2, Printer, Plus, Save } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/lib/supabase";
import { useAuth } from "@/lib/authContext";
import { formatCurrency, type Document } from "@/lib/crmData";
import { db } from "@/lib/database";
import { buildStoredDocumentUrl } from "@/lib/documentAccess";
import { formatFileSize } from "@/lib/storage";
import { secureUpload } from "@/lib/storageUtils";
import {
  parseEagleViewWallsReportFromFile,
  parseRoofrPdfReport,
  type RoofrParsedReport,
} from "@/lib/roofrReport";
import { parseCarrierRows, readPdfRows, type CarrierScope } from "@/lib/scopeBuilder/carrier";
import {
  buildScope,
  lineTax,
  type BuiltData,
  type BuiltLine,
  type Measurements,
  type RememberedPrice,
  type Trade,
  type WallDetails,
} from "@/lib/scopeBuilder/build";
import { applyInstructions } from "@/lib/scopeBuilder/instructions";
import {
  bySection,
  computeTotals,
  renderReportHtml,
  reportPdf,
  sectionOf,
  type ReportVisit,
} from "@/lib/scopeBuilder/report";

interface Props {
  companyId: string;
  /** Whose documents a saved estimate goes into. */
  contactId: string;
  onDocumentSaved?: (doc: Document) => void;
  /** Claim details were copied from a carrier scope into the customer. */
  onClaimFilled?: (fields: ClaimFields) => void;
  customerName: string;
  customerAddress: string;
  /** A wall report to read on opening, for a siding scope. */
  wallReport?: File;
  /** A saved estimate reopened to be changed; saving rewrites it instead of adding another. */
  editing?: EstimateEdit;
  onClose: () => void;
}

const TRADES: { id: Trade; label: string }[] = [
  { id: "roof", label: "Roof" },
  { id: "siding", label: "Siding" },
  { id: "gutters", label: "Gutters" },
  { id: "interior", label: "Interior" },
];

/** The section each trade prints under. */
const SECTION: Record<Trade, string> = { roof: "Roofing", siding: "Siding", gutters: "Gutters", interior: "Interior" };

/** Carriers generally allow overhead & profit once a job needs three or more trades. */
const defaultOp = (trades: Trade[]) => (trades.length >= 3 ? 10 : 0);

const storageKey = (companyId: string) => `scope-prices:${companyId}`;
const loadPrices = (companyId: string): Record<string, RememberedPrice> => {
  try {
    return JSON.parse(localStorage.getItem(storageKey(companyId)) ?? "{}");
  } catch {
    return {};
  }
};

/** A photo scaled down enough to sit inside the printed document. */
async function toPrintPhoto(file: File): Promise<string> {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, 1200 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext("2d")?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  return canvas.toDataURL("image/jpeg", 0.8);
}

function combine(report: RoofrParsedReport, picked: number[]): Measurements | null {
  const all = report.structures.length
    ? report.structures
    : report.reportSummary
      ? [report.reportSummary]
      : [];
  const used = all.filter((s) => picked.includes(s.structureNumber));
  if (!used.length) return null;
  const sum = (f: (s: (typeof used)[number]) => number) =>
    used.reduce((total, s) => total + (f(s) || 0), 0);
  const largest = [...used].sort((a, b) => b.totalRoofAreaSqft - a.totalRoofAreaSqft)[0];
  const provider = report.source === "eagleview" ? "EagleView" : "Roofr";
  return {
    source:
      used.length < all.length
        ? `${provider} structure ${used.map((s) => `#${s.structureNumber}`).join(", ")}`
        : provider,
    areaSqft: sum((s) => s.totalRoofAreaSqft),
    eavesFt: sum((s) => s.totalEavesFt),
    rakesFt: sum((s) => s.totalRakesFt),
    ridgesFt: sum((s) => s.totalRidgesFt),
    hipsFt: sum((s) => s.totalHipsFt),
    valleysFt: sum((s) => s.totalValleysFt),
    stepFt: sum((s) => s.totalStepFlashingFt),
    facets: sum((s) => s.totalRoofFacets),
    pitch: largest.predominantPitch,
  };
}

const toBase64 = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });

/** "City, ST 12345" from the end of an address, so the street is never sent out. */
const townOf = (address: string) => {
  const m = address.match(/([^,\d]+),\s*((?:[A-Z]{2}|[A-Z][a-z]+(?: [A-Z][a-z]+)?)(?:\s+\d{5})?)\s*$/);
  return m ? `${m[1].trim()}, ${m[2]}` : null;
};

type FoundPrices = { index: number; price: number; url: string }[];

const field = "w-full rounded-lg border border-gray-300 px-2 py-1.5 text-sm";

/** Groq counts by the minute and says how long until there is room again. Null when waiting will not help soon. */
const retryAfter = (message: string): number | null => {
  const m = message.match(/try again in (?:(\d+)m(?!s))?([\d.]+)(ms|s)/i);
  if (!m) return null;
  const seconds = Number(m[1] ?? 0) * 60 + Number(m[2]) / (m[3] === "ms" ? 1000 : 1);
  return seconds <= 90 ? seconds : null;
};

export default function ScopeBuilderDialog({
  companyId,
  contactId,
  onDocumentSaved,
  onClaimFilled,
  customerName,
  customerAddress,
  wallReport,
  editing,
  onClose,
}: Props) {
  const { profile } = useAuth();
  // Reopening a saved estimate: its snapshot seeds every field below, so the sheet comes
  // back as it was saved and can be edited straight away. An estimate saved before
  // snapshots were kept brings back only its line items.
  const seed: ScopeSnapshot | null = !editing
    ? null
    : (editing.snapshot ??
      (editing.lines?.length
        ? snapshotFromLines(editing.lines, { insured: customerName, address: customerAddress })
        : null));
  const [saving, setSaving] = useState(false);
  const [carrier, setCarrier] = useState<CarrierScope | null>(null);
  const [report, setReport] = useState<RoofrParsedReport | null>(null);
  const [picked, setPicked] = useState<number[]>([]);
  const [wallArea, setWallArea] = useState(0);
  const [wallDetails, setWallDetails] = useState<WallDetails | null>(null);
  const [trades, setTrades] = useState<Trade[]>(seed?.trades ?? ["roof"]);
  // Set while asking which trades to estimate, before building from a scope and a report.
  const [asked, setAsked] = useState<Trade[] | null>(null);
  const [insured, setInsured] = useState(seed?.insured || customerName);
  const [address, setAddress] = useState(seed?.address || customerAddress);
  const [claim, setClaim] = useState(seed?.claim ?? "");
  const [waste, setWaste] = useState(seed?.waste ?? 10);
  const [sidingWaste, setSidingWaste] = useState(seed?.sidingWaste ?? 10);
  const [overhang, setOverhang] = useState(seed?.overhang ?? 12);
  const [overhead, setOverhead] = useState(seed?.overhead ?? 0);
  const [profit, setProfit] = useState(seed?.profit ?? 0);
  const [dualCodes, setDualCodes] = useState(seed?.dualCodes ?? false);
  const [deductible, setDeductible] = useState(seed?.deductible ?? 0);
  // Whether the estimate says which prices are estimates; the choice is kept on this device.
  const noteKey = `scope-price-note:${companyId}`;
  const [priceNote, setPriceNote] = useState(() => localStorage.getItem(noteKey) !== "off");
  const [visits, setVisits] = useState<ReportVisit[]>(seed?.visits ?? []);
  const [built, setBuilt] = useState<BuiltData | null>(seed?.built ?? null);
  // What the person wants added or changed, in their own words, and what the AI did about it.
  const [notes, setNotes] = useState(seed?.notes ?? "");
  const [applying, setApplying] = useState(false);
  const [applied, setApplied] = useState<{ changes: string[]; cannot: string[] } | null>(null);
  const [company, setCompany] = useState<{ name?: string; phone?: string } | null>(null);
  useEffect(() => {
    void db.getCompany(companyId).then(setCompany).catch(console.error);
  }, [companyId]);
  const [priceList, setPriceList] = useState<
    { item_name: string; unit: string; good_price: number }[]
  >([]);
  const [reading, setReading] = useState(false);
  // The scope already on the customer is read on opening; building waits for it.
  const [loadingCarrier, setLoadingCarrier] = useState(true);
  const [carrierOnFile, setCarrierOnFile] = useState(false);
  const carrierPicked = useRef(false);
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    void supabase
      .from("company_pricing")
      .select("item_name, unit, good_price")
      .eq("company_id", companyId)
      .eq("list_enabled", true)
      .order("item_name")
      .then(({ data }) => setPriceList(data ?? []));
  }, [companyId]);

  const fillClaim = async (found: ScopeExtract | null) => {
    try {
      const { claimNumber, filled } = await fillClaimFromScope(supabase, contactId, found);
      setClaim((c) => c || claimNumber);
      if (Object.keys(filled).length) {
        onClaimFilled?.(filled);
        toast.success("Claim details from the carrier scope added to the customer.");
      }
    } catch (e) {
      console.error(e);
      toast.error("Could not copy the claim number to the customer.");
    }
  };

  // On opening: the carrier scope already uploaded for this customer, and the claim details on it.
  useEffect(() => {
    // A reopened estimate already carries the carrier's figures on its own lines, so there
    // is nothing to look up and no reason to have the AI read the carrier PDF again.
    if (editing) {
      setLoadingCarrier(false);
      return;
    }
    void (async () => {
      try {
        const { data, error } = await supabase
          .from("insurance_scopes")
          .select("id, extracted, file_path, file_name, file_type, status")
          .eq("customer_id", contactId)
          .order("created_at", { ascending: false });
        if (error) throw error;
        const found = (data ?? []).map((s) => s.extracted as ScopeExtract | null).find((x) => x?.claim_number);
        await fillClaim(found ?? null);
        const { data: customer } = await supabase.from("customers").select("deductible").eq("id", contactId).single();
        const onScope = (data ?? []).map((s) => Number((s.extracted as ScopeExtract | null)?.deductible)).find((n) => n > 0);
        const amount = Number(customer?.deductible) || onScope || 0;
        setDeductible((current) => current || amount);
        const latest = (data ?? []).find(
          (s) => s.status === "read" || s.status === "applied" || !!(s.extracted as { carrier_scope?: unknown } | null)?.carrier_scope
        );
        if (!latest) return;
        // Lines read before are kept with the scope, so a scan is only read by the AI once.
        const kept = (latest.extracted as { carrier_scope?: CarrierScope } | null)?.carrier_scope;
        if (kept) {
          if (carrierPicked.current) return;
          setCarrier(kept);
          setCarrierOnFile(true);
          if (kept.claimNumber) setClaim((c) => c || kept.claimNumber);
          return;
        }
        if (latest.file_type !== "application/pdf") {
          toast.info("The scope on file is a photo. Upload the carrier's PDF here to include its items.");
          return;
        }
        const file = await supabase.storage.from("documents").download(latest.file_path);
        if (file.error) throw file.error;
        const scope = await readCarrier(new File([file.data], latest.file_name, { type: latest.file_type }), true);
        if (!scope) return;
        const { error: keepError } = await supabase
          .from("insurance_scopes")
          .update({ extracted: { ...(latest.extracted as object | null), carrier_scope: scope } })
          .eq("id", latest.id);
        if (keepError) console.error(keepError);
      } catch (e) {
        console.error(e);
        toast.error("Could not load the carrier scope on file. Upload it here to include its items.");
      } finally {
        setLoadingCarrier(false);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [contactId]);

  const read = async <T,>(what: string, work: () => Promise<T>): Promise<T | undefined> => {
    setReading(true);
    try {
      const result = await work();
      setBuilt(null);
      setAsked(null);
      return result;
    } catch (e) {
      console.error(e);
      toast.error(`Could not read the ${what}. ${e instanceof Error ? e.message : ""}`);
    } finally {
      setReading(false);
    }
  };

  /** A scope picked here is kept on the customer like one uploaded in the insurance panel. */
  const keepScope = async (file: File, scope: CarrierScope) => {
    try {
      const have = await supabase
        .from("insurance_scopes")
        .select("id")
        .eq("customer_id", contactId)
        .eq("file_name", file.name)
        .eq("file_size", file.size)
        .limit(1);
      if (have.error) throw have.error;
      if (have.data.length) return;
      const path = `${contactId}/insurance-scope/${Date.now()}-${file.name.replace(/[^A-Za-z0-9._-]+/g, "_")}`;
      const stored = await supabase.storage.from("documents").upload(path, file, { contentType: "application/pdf" });
      if (stored.error) throw stored.error;
      const { error } = await supabase.from("insurance_scopes").insert({
        company_id: companyId,
        customer_id: contactId,
        file_path: path,
        file_name: file.name,
        file_type: "application/pdf",
        file_size: file.size,
        uploaded_by: profile?.id ?? null,
        extracted: { carrier_scope: scope },
      });
      if (error) throw error;
      window.dispatchEvent(new Event(ESTIMATE_SAVED));
    } catch (e) {
      console.error(e);
      toast.error("The scope was read but not saved to the customer. Upload it in the insurance panel to keep it.");
    }
  };

  /** A measurement report picked here is kept in the customer's documents. */
  const keepReport = async (file: File, category: "roof" | "walls") => {
    try {
      const name = file.name.replace(/\.pdf$/i, "");
      const have = await supabase.from("documents").select("id").eq("contact_id", contactId).eq("name", name).limit(1);
      if (have.error) throw have.error;
      if (have.data.length) return;
      const upload = await secureUpload("documents", contactId, file, `measurement-${Date.now()}.pdf`, "application/pdf");
      const created = await db.createDocument({
        company_id: companyId,
        contact_id: contactId,
        name,
        type: "measurement",
        category,
        url: buildStoredDocumentUrl(upload.publicUrl, "documents", upload.path),
        size: formatFileSize(file.size),
      });
      if (created)
        onDocumentSaved?.({
          id: created.id,
          contactId,
          name,
          type: "measurement",
          category,
          url: created.url,
          uploadedAt: created.created_at,
          uploadedBy: "Team member",
          size: formatFileSize(file.size),
        });
    } catch (e) {
      console.error(e);
      toast.error("The report was read but not saved to the customer. Upload it on the Documents tab to keep it.");
    }
  };

  const readCarrier = (file: File, onFile = false) => {
    if (!onFile) carrierPicked.current = true;
    return read("insurance scope", async () => {
      let scope = parseCarrierRows(await readPdfRows(file));
      if (!scope.lines.length) {
        // A scan, or a layout the built-in reader does not know: the company's AI key reads it.
        toast.info("Reading this scope with your AI key. This can take a minute or two.");
        const { data, error } = await supabase.functions.invoke("read-insurance-scope", {
          body: { company_id: companyId, lines_pdf: await toBase64(file) },
        });
        if (error) throw error;
        const result = data as { ok?: boolean; error?: string; scope?: CarrierScope };
        if (!result?.ok || !result.scope)
          throw new Error(result?.error ?? "No line items were found.");
        scope = result.scope;
      }
      // A file the person picked wins over the one loaded on opening.
      if (onFile && carrierPicked.current) return;
      setCarrier(scope);
      setCarrierOnFile(onFile);
      if (scope.insured && !customerName) setInsured(scope.insured);
      if (scope.address && !customerAddress) setAddress(scope.address);
      setClaim((c) => scope.claimNumber || c);
      if (!onFile) await keepScope(file, scope);
      if (scope.claimNumber)
        await fillClaim({
          claim_number: scope.claimNumber,
          carrier: scope.carrierName === "Carrier" ? null : scope.carrierName,
        });
      return scope;
    });
  };

  const applyWalls = (walls: Awaited<ReturnType<typeof parseEagleViewWallsReportFromFile>>) => {
    setWallArea(walls.totalSidingAreaSqft || walls.totalWallAreaSqft);
    setWallDetails({
      source: walls.vendor ?? "EagleView",
      baseFt: walls.wallPerimeterFt,
      topFt: walls.eaveLinearFt,
      outsideCornerFt: walls.outsideCornerFt ?? 0,
      insideCornerFt: walls.insideCornerFt ?? 0,
      maxHeightFt: walls.maxWallHeightFt ?? 0,
      caulkTubes: walls.caulkTubes ?? 0,
    });
    setBuilt(null);
    if (walls.address && !address) setAddress(walls.address);
  };

  const readMeasurements = (file: File) =>
    read("measurement report", async () => {
      let parsed: Awaited<ReturnType<typeof parseRoofrPdfReport>> | null = null;
      let failure: unknown;
      try {
        parsed = await parseRoofrPdfReport(file);
      } catch (e) {
        failure = e;
      }
      if (!parsed || (!parsed.totalRoofAreaSqft && !parsed.structures.length)) {
        // A wall report has no roof measurements: read it as siding instead.
        const walls = await parseEagleViewWallsReportFromFile(file).catch(() => null);
        if (walls) {
          setTrades((t) => (!report ? ["siding"] : t.includes("siding") ? t : [...t, "siding"]));
          applyWalls(walls);
          toast.success("That is a wall report, so it was read for siding.");
          await keepReport(file, "walls");
          return;
        }
        if (!parsed) throw failure;
      }
      setReport(parsed);
      setPicked(
        (parsed.structures.length ? parsed.structures : [parsed.reportSummary]).flatMap((s) =>
          s ? [s.structureNumber] : []
        )
      );
      if (parsed.suggestedWastePercent) setWaste(parsed.suggestedWastePercent);
      if (parsed.address && !address) setAddress(parsed.address);
      await keepReport(file, "roof");
    });

  const readWalls = (file: File) =>
    read("wall report", async () => {
      applyWalls(await parseEagleViewWallsReportFromFile(file));
      return true;
    });

  useEffect(() => {
    if (!wallReport) return;
    setTrades(["siding"]);
    void readWalls(wallReport);
    // Once, for the report the dialog was opened with.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wallReport]);

  const toggleTrade = (id: Trade) => {
    const next = trades.includes(id) ? trades.filter((t) => t !== id) : [...trades, id];
    setTrades(next);
    setOverhead(defaultOp(next));
    setProfit(defaultOp(next));
    setBuilt(null);
    setAsked(null);
  };

  const carrierSections = (carrier?.lines ?? []).map((l) => sectionOf(l));
  const onCarrier = (id: Trade) => carrierSections.filter((s) => s === SECTION[id]).length;
  const otherSections = [...new Set(carrierSections)].filter((s) => !Object.values(SECTION).includes(s));

  /** A scope and a report can cover different trades, so ask before building; nothing gets left out unseen. */
  const askOrBuild = () => {
    if (!carrier || built || !(report || wallArea)) return build(trades);
    setAsked(
      TRADES.map((t) => t.id).filter(
        (id) => trades.includes(id) || onCarrier(id) > 0 || (id === "roof" && !!report) || (id === "siding" && !!wallArea)
      )
    );
  };

  const build = (chosen: Trade[]) => {
    // A changed choice of trades brings its usual overhead and profit, as ticking the boxes does.
    const changed = chosen.length !== trades.length || chosen.some((id) => !trades.includes(id));
    const overheadPct = changed ? defaultOp(chosen) : overhead;
    const profitPct = changed ? defaultOp(chosen) : profit;
    setTrades(chosen);
    setOverhead(overheadPct);
    setProfit(profitPct);
    setAsked(null);
    const measurements = report ? combine(report, picked) : null;
    if (!measurements && !carrier && !(wallArea && chosen.includes("siding"))) {
      toast.error("Upload a measurement report or an insurance scope first.");
      return;
    }
    const contacts = [
      [profile?.first_name, profile?.last_name].filter(Boolean).join(" "),
      company?.phone || profile?.companies?.phone,
    ].filter((v): v is string => !!v);
    const next = buildScope({
        company: { name: company?.name || profile?.companies?.name || "", contactLines: contacts },
        insured,
        address,
        claimNumber: claim,
        trades: TRADES.map((t) => t.id).filter((id) => chosen.includes(id)),
        measurements,
        wallAreaSqft: wallArea,
        walls: wallDetails,
        carrier,
        wastePct: waste,
        sidingWastePct: sidingWaste,
        overhangIn: overhang,
        overheadPct,
        profitPct,
        remembered: loadPrices(companyId),
      });
    setBuilt(next);
    setApplied(null);
    if (notes.trim()) void applyNotes(next);
    else void fillAiPrices(next.lines);
  };

  const applyNotes = async (base: BuiltData) => {
    setApplying(true);
    let lines = base.lines;
    try {
      const result = await applyInstructions({
        companyId,
        customerId: contactId,
        data: base,
        instructions: notes,
        wastePct: waste,
        remembered: loadPrices(companyId),
      });
      lines = result.data.lines;
      // Not if the estimate was cleared while the AI was working.
      setBuilt((b) => b && result.data);
      setApplied({ changes: result.changes, cannot: result.cannot });
    } catch (e) {
      console.error(e);
      toast.error(e instanceof Error ? e.message : "Your notes could not be applied.");
    } finally {
      setApplying(false);
    }
    void fillAiPrices(lines);
  };

  const edit = (index: number, change: Partial<BuiltLine>) =>
    setBuilt(
      (b) =>
        b && {
          ...b,
          lines: b.lines.map((l, i) => {
            if (i !== index) return l;
            const next = { ...l, ...change };
            // A new price or quantity is taxed at the carrier's rate; a line the carrier left untaxed stays so.
            const untaxed = l.priceFrom === "carrier" && !l.tax && l.qty > 0;
            if (b.taxRate && !untaxed && ("qty" in change || "price" in change))
              next.tax = lineTax(next.key, next.qty, next.price, b.taxRate);
            return next;
          }),
        }
    );

  /** Asks for prices and puts them on the matching lines that `open` still allows. */
  const askPrices = async (
    mode: "benchmark" | "search",
    batch: BuiltLine[],
    place: string
  ): Promise<number> => {
    const { data, error } = await supabase.functions.invoke("find-market-prices", {
      body: {
        company_id: companyId,
        place,
        mode,
        lines: batch.map((l) => ({ description: l.description, unit: l.unit })),
      },
    });
    if (error) throw error;
    const result = data as { ok?: boolean; error?: string; prices?: FoundPrices };
    if (!result?.ok) throw new Error(result?.error ?? "Pricing failed.");
    const found = result.prices ?? [];
    setBuilt(
      (b) =>
        b && {
          ...b,
          lines: b.lines.map((l) => {
            const hit = found.find(
              (f) =>
                batch[f.index]?.description === l.description && batch[f.index]?.unit === l.unit
            );
            const open = l.price === null || (mode === "search" && l.priceFrom === "ai");
            if (!hit || !open) return l;
            const tax = b.taxRate ? lineTax(l.key, l.qty, hit.price, b.taxRate) : l.tax;
            return mode === "search"
              ? { ...l, tax, price: hit.price, priceFrom: "online" as const, source: hit.url }
              : { ...l, tax, price: hit.price, priceFrom: "ai" as const };
          }),
        }
    );
    return found.length;
  };

  const priceLines = async (mode: "benchmark" | "search", lines: BuiltLine[]) => {
    const wanted = lines.filter(
      (l) =>
        l.description.trim() &&
        (l.price === null || (mode === "search" && l.priceFrom === "ai")) &&
        // A permit fee is set by the town, so the AI is never asked to guess it.
        !(mode === "benchmark" && l.key.startsWith("permit:"))
    );
    if (!wanted.length) return;
    const place = townOf(address);
    if (!place) {
      toast.error("Add the city and state to the property address first, like Columbus, OH 43215.");
      return;
    }
    setSearching(true);
    // A search takes a few lines at a time, to stay inside the plan's per-minute limit.
    const size = mode === "search" ? 4 : 60;
    let count = 0;
    try {
      for (let start = 0; start < wanted.length; start += size) {
        const batch = wanted.slice(start, start + size);
        for (let tries = 0; ; tries++) {
          try {
            count += await askPrices(mode, batch, place);
            break;
          } catch (e) {
            const wait = tries < 5 && e instanceof Error ? retryAfter(e.message) : null;
            if (wait === null) throw e;
            toast.info(`The search plan's limit was reached. Carrying on in ${Math.ceil(wait + 1)} seconds.`);
            await new Promise((resolve) => setTimeout(resolve, (wait + 1) * 1000));
          }
        }
      }
      toast.success(`Priced ${count} of ${wanted.length} lines. Check them before sending.`);
    } catch (e) {
      console.error(e);
      toast.error(e instanceof Error ? e.message : "Pricing failed.");
    } finally {
      setSearching(false);
    }
  };

  const fillAiPrices = (lines: BuiltLine[]) => priceLines("benchmark", lines);

  const addLine = () =>
    setBuilt(
      (b) =>
        b && {
          ...b,
          lines: [
            ...b.lines,
            {
              key: "",
              code: "—",
              description: "",
              tag: "",
              qty: 1,
              unit: "EA",
              price: null,
              tax: 0,
              carrierRcv: 0,
              priceFrom: "none",
            },
          ],
        }
    );

  const editVisit = (index: number, change: Partial<ReportVisit>) =>
    setVisits((v) => v.map((visit, i) => (i === index ? { ...visit, ...change } : visit)));

  const addPhotos = async (index: number, files: File[]) => {
    try {
      const photos = await Promise.all(files.map(toPrintPhoto));
      setVisits((v) =>
        v.map((visit, i) =>
          i === index ? { ...visit, photos: [...visit.photos, ...photos] } : visit
        )
      );
    } catch {
      toast.error("A photo could not be read. Try a JPEG or PNG copy of it.");
    }
  };

  /** The report as it stands, for printing or saving. */
  const reportData = () => {
    if (!built) return null;
    const today = new Date();
    const date = [today.getMonth() + 1, today.getDate(), today.getFullYear()]
      .map((n) => String(n).padStart(2, "0"))
      .join("-");
    const data = {
      ...built,
      fileName: `${(insured || customerName).trim()} - ${date} - INS scope`,
      // These three follow the fields at the top of the dialog. Without them a reopened
      // estimate would print the details it was built with, ignoring any correction.
      insured: insured.trim() || built.insured,
      address: address.trim() || built.address,
      claimNumber: claim.trim() || built.claimNumber,
      overheadPct: overhead,
      profitPct: profit,
      dualCodes,
      deductible,
      lines: bySection(built.lines.filter((l) => l.description.trim())).map((l) =>
        priceNote && (l.priceFrom === "online" || l.priceFrom === "ai") ? { ...l, highlight: true } : l
      ),
      visits: visits.filter((v) => v.finding.trim() || v.photos.length),
    };

    const sources = data.lines.flatMap((l, i) =>
      l.priceFrom === "online" ? [`line ${i + 1}: ${l.source}`] : []
    );
    const aiLines = data.lines.flatMap((l, i) => (l.priceFrom === "ai" ? [i + 1] : []));
    if (priceNote && aiLines.length)
      data.notes = [
        ...data.notes,
        `Line(s) ${aiLines.join(", ")} (shaded) are priced with representative market estimates from AI, not from a published, Xactimate or Symbility price list. Verify before relying on them.`,
      ];
    if (priceNote && sources.length)
      data.notes = [
        ...data.notes,
        `Shaded lines listed here are priced from an online search, not from Xactimate or Symbility, and are estimates to be verified. Sources — ${sources.join("; ")}`,
      ];

    // Keep the prices for next time, so a measurements-only scope starts filled in.
    const prices = loadPrices(companyId);
    data.lines.forEach((l) => {
      const key = l.key || l.description.trim().toLowerCase();
      if (l.price !== null && l.qty)
        prices[key] = {
          price: l.price,
          taxPerUnit: l.tax / l.qty,
          source: l.priceFrom === "online" ? l.source : undefined,
          ai: l.priceFrom === "ai" || undefined,
        };
    });
    localStorage.setItem(storageKey(companyId), JSON.stringify(prices));
    return data;
  };

  const save = async () => {
    const data = reportData();
    if (!data) return;
    setSaving(true);
    try {
      const blob = await reportPdf(renderReportHtml(data));
      const name = `${data.fileName}.pdf`;
      // The stored file has the same name, so a download keeps it; storage only takes plain characters.
      // The folder keeps every saved version, even two on one day.
      const stored = name
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/[^A-Za-z0-9 ()'&,._-]+/g, "");
      const upload = await secureUpload("documents", contactId, blob, `scope-${Date.now()}/${stored}`, "application/pdf");
      const created = await db.createDocument({
        company_id: companyId,
        contact_id: contactId,
        name,
        type: "estimate",
        url: buildStoredDocumentUrl(upload.publicUrl, "documents", upload.path),
        size: formatFileSize(blob.size),
        uploaded_by: profile?.id,
      });
      if (!created) throw new Error("The file uploaded but its record was not saved");
      // The totals are kept beside the PDF, so they show on the customer.
      const totals = computeTotals(data);
      // Saved whole, so the estimate can be reopened and edited rather than rebuilt.
      const snapshot: ScopeSnapshot = {
        version: 1,
        built,
        visits,
        notes,
        insured,
        address,
        claim,
        dualCodes,
        deductible,
        overhead,
        profit,
        trades,
        waste,
        sidingWaste,
        overhang,
      };
      const fields = {
        document_id: created.id,
        title: data.title ?? "Full Roof Replacement Estimate",
        total: totals.grand,
        carrier_total: data.carrierName ? totals.carrierGrand : null,
        unpriced_lines: totals.unpriced,
        lines: data.lines
          .filter((l) => l.qty > 0)
          .map((l) => ({
            description: l.description, qty: l.qty, unit: l.unit, section: sectionOf(l), price: l.price, tax: l.tax,
          })),
        built: snapshot,
      };
      // Editing rewrites the estimate in place; the older PDF stays in Documents, the way
      // every saved version is kept already.
      const { error: totalsError } = editing
        ? await supabase
            .from("scope_estimates")
            .update({ ...fields, updated_at: new Date().toISOString() })
            .eq("id", editing.id)
        : await supabase.from("scope_estimates").insert({
            company_id: companyId,
            customer_id: contactId,
            ...fields,
          });
      window.dispatchEvent(new Event(ESTIMATE_SAVED));
      onDocumentSaved?.({
        id: created.id,
        contactId,
        name,
        type: "estimate",
        url: created.url,
        uploadedAt: created.created_at,
        uploadedBy: created.uploaded_by || "Team member",
        size: created.size || formatFileSize(blob.size),
        category: null,
      });
      if (totalsError) toast.error(`The PDF is in Documents, but its totals were not saved: ${totalsError.message}`);
      else
        toast.success(
          editing
            ? "The estimate was updated, with a fresh PDF in Documents"
            : "Saved to the customer's Documents and Financial tab"
        );
    } catch (error) {
      toast.error(`Could not save the estimate: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setSaving(false);
    }
  };

  const print = () => {
    const data = reportData();
    if (!data) return;

    // Safari prints a tiny or off-screen iframe blank, so keep it page-sized and invisible.
    const frame = document.createElement("iframe");
    frame.style.cssText =
      "position:fixed;left:0;top:0;width:816px;height:1056px;border:0;opacity:0;pointer-events:none;z-index:-1;";
    frame.addEventListener("load", () =>
      setTimeout(() => {
        frame.contentWindow?.focus();
        // Some browsers name a "Save as PDF" after this page rather than the frame.
        const title = document.title;
        document.title = data.fileName;
        frame.contentWindow?.addEventListener("afterprint", () => (document.title = title), { once: true });
        frame.contentWindow?.print();
        setTimeout(() => {
          document.title = title;
          frame.remove();
        }, 60000);
      }, 400)
    );
    frame.srcdoc = renderReportHtml(data);
    document.body.appendChild(frame);
  };

  const totals = built
    ? computeTotals({ ...built, overheadPct: overhead, profitPct: profit })
    : null;
  const structures = report?.structures ?? [];

  const upload = (label: string, onFile: (f: File) => void, status: string) => (
    <label className="block rounded-lg border border-dashed border-gray-300 p-3 text-sm">
      <span className="font-medium text-gray-800">{label}</span>
      <input
        type="file"
        accept="application/pdf"
        className="mt-1 block w-full text-xs"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) onFile(f);
        }}
      />
      <span className="text-xs text-gray-500">{status}</span>
    </label>
  );

  const number = (label: string, value: number, set: (n: number) => void) => (
    <label className="text-xs text-gray-600">
      {label}
      <input
        type="number"
        min={0}
        value={value}
        onChange={(e) => set(Number(e.target.value) || 0)}
        className={field}
      />
    </label>
  );

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-3">
      <div className="max-h-[92vh] w-full max-w-4xl overflow-y-auto rounded-2xl bg-white p-5">
        <div className="flex items-center justify-between">
          <h3 className="text-lg font-semibold text-gray-900">
            {editing ? `Edit ${editing.title}` : "Build Scope Estimate"}
          </h3>
          <button
            onClick={onClose}
            aria-label="Close"
            className="rounded-lg p-1 text-gray-500 hover:bg-gray-100"
          >
            <X size={20} />
          </button>
        </div>

        <div className="mt-3 flex flex-wrap gap-4">
          {TRADES.map((t) => (
            <label key={t.id} className="inline-flex items-center gap-2 text-sm text-gray-800">
              <input
                type="checkbox"
                checked={trades.includes(t.id)}
                onChange={() => toggleTrade(t.id)}
              />
              {t.label}
            </label>
          ))}
          <label className="ml-auto inline-flex items-center gap-2 text-sm text-gray-800">
            <input type="checkbox" checked={dualCodes} onChange={() => setDualCodes((v) => !v)} />
            Xactimate / Symbility format
          </label>
          <label className="inline-flex items-center gap-2 text-sm text-gray-800">
            <input
              type="checkbox"
              checked={priceNote}
              onChange={() => {
                localStorage.setItem(noteKey, priceNote ? "off" : "on");
                setPriceNote(!priceNote);
              }}
            />
            Show estimated-price note
          </label>
        </div>

        <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
          {upload(
            "Measurement report (Roofr or EagleView)",
            (f) => void readMeasurements(f),
            report ? `Read: ${report.totalRoofAreaSqft} SF` : "PDF"
          )}
          {upload(
            "Insurance scope (leave empty if there is none)",
            (f) => void readCarrier(f),
            carrier
              ? `Read: ${carrier.lines.length} lines from ${carrier.carrierName}${carrierOnFile ? " (the scope on this customer)" : ""}`
              : loadingCarrier
                ? "Loading the scope on this customer…"
                : "The PDF the carrier sent"
          )}
          {(trades.includes("siding") || asked?.includes("siding")) &&
            upload(
              "Wall report, EagleView or AerialReports (for siding)",
              (f) => void readWalls(f).then((ok) => (ok ? keepReport(f, "walls") : undefined)),
              wallArea ? `Read: ${wallArea} SF of siding` : "PDF"
            )}
        </div>

        {structures.length > 1 && (
          <div className="mt-3 flex flex-wrap gap-4 text-sm text-gray-800">
            {structures.map((s) => (
              <label key={s.structureNumber} className="inline-flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={picked.includes(s.structureNumber)}
                  onChange={() => {
                    setPicked((p) =>
                      p.includes(s.structureNumber)
                        ? p.filter((n) => n !== s.structureNumber)
                        : [...p, s.structureNumber]
                    );
                    setBuilt(null);
                  }}
                />
                Structure #{s.structureNumber} ({s.totalRoofAreaSqft} SF)
              </label>
            ))}
          </div>
        )}

        <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-3">
          <label className="text-xs text-gray-600">
            Insured
            <input value={insured} onChange={(e) => setInsured(e.target.value)} className={field} />
          </label>
          <label className="text-xs text-gray-600">
            Property address
            <input value={address} onChange={(e) => setAddress(e.target.value)} className={field} />
          </label>
          <label className="text-xs text-gray-600">
            Claim number
            <input value={claim} onChange={(e) => setClaim(e.target.value)} className={field} />
          </label>
        </div>
        <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
          {trades.includes("roof") && number("Shingle waste %", waste, setWaste)}
          {trades.includes("siding") && number("Siding waste %", sidingWaste, setSidingWaste)}
          {number("Eave overhang (inches)", overhang, setOverhang)}
          {number("Overhead %", overhead, setOverhead)}
          {number("Profit %", profit, setProfit)}
          {number("Deductible ($)", deductible, setDeductible)}
        </div>

        <div className="mt-4">
          <p className="text-sm font-medium text-gray-800">
            Site visits and tests (brittle test, matching check)
          </p>
          {visits.map((visit, i) => (
            <div
              key={i}
              className="mt-2 grid grid-cols-1 gap-2 rounded-lg border border-gray-200 p-2 sm:grid-cols-4"
            >
              <input
                type="date"
                aria-label="Visit date"
                value={visit.date}
                onChange={(e) => editVisit(i, { date: e.target.value })}
                className={field}
              />
              <input
                aria-label="Test or check"
                placeholder="Brittle test, matching check…"
                value={visit.title}
                onChange={(e) => editVisit(i, { title: e.target.value })}
                className={`${field} sm:col-span-3`}
              />
              <textarea
                aria-label="What you found"
                placeholder="What you found"
                value={visit.finding}
                onChange={(e) => editVisit(i, { finding: e.target.value })}
                className={`${field} sm:col-span-4`}
              />
              <div className="flex flex-wrap items-center gap-2 text-xs text-gray-600 sm:col-span-4">
                <input
                  type="file"
                  accept="image/*"
                  multiple
                  aria-label="Photos"
                  onChange={(e) => {
                    void addPhotos(i, [...(e.target.files ?? [])]);
                    e.target.value = "";
                  }}
                />
                <span>{visit.photos.length} photo(s)</span>
                <button
                  onClick={() => setVisits((v) => v.filter((_, n) => n !== i))}
                  className="ml-auto text-red-600"
                >
                  Remove
                </button>
              </div>
            </div>
          ))}
          <button
            onClick={() =>
              setVisits((v) => [...v, { date: "", title: "", finding: "", photos: [] }])
            }
            className="mt-2 inline-flex items-center gap-1 text-sm font-medium text-blue-700"
          >
            <Plus size={14} /> Add visit
          </button>
        </div>

        {asked && (
          <div className="mt-4 rounded-lg border border-blue-200 bg-blue-50 p-3">
            <p className="text-sm font-medium text-gray-900">Which trades need to be estimated?</p>
            {TRADES.map((t) => (
              <label key={t.id} className="mt-2 flex items-start gap-2 text-sm text-gray-800">
                <input
                  type="checkbox"
                  className="mt-1"
                  checked={asked.includes(t.id)}
                  onChange={() =>
                    setAsked(asked.includes(t.id) ? asked.filter((id) => id !== t.id) : [...asked, t.id])
                  }
                />
                <span>
                  {t.label}
                  <span className="block text-xs text-gray-600">
                    {onCarrier(t.id)
                      ? `${onCarrier(t.id)} item(s) on the carrier's scope`
                      : "Not on the carrier's scope"}
                    {t.id === "roof" && (report ? " · roof report loaded" : " · no roof report yet, so no new roof lines")}
                    {t.id === "siding" && (wallArea ? " · wall report loaded" : " · no wall report yet, so no new siding lines")}
                  </span>
                </span>
              </label>
            ))}
            {otherSections.length > 0 && (
              <p className="mt-2 text-xs text-gray-600">
                Also on the carrier's scope and kept as written: {otherSections.join(", ")}.
              </p>
            )}
            {asked.length >= 3 && (
              <p className="mt-1 text-xs text-gray-600">
                With three or more trades, 10% overhead and profit is filled in. You can change it above.
              </p>
            )}
            <div className="mt-3 flex gap-2">
              <button
                onClick={() => build(asked)}
                disabled={!asked.length}
                className="rounded-lg bg-blue-600 px-3 py-2 text-sm font-medium text-white disabled:opacity-50"
              >
                Build with these trades
              </button>
              <button onClick={() => setAsked(null)} className="rounded-lg px-3 py-2 text-sm text-gray-600">
                Cancel
              </button>
            </div>
          </div>
        )}
        <label className="mt-4 block text-sm font-medium text-gray-800">
          Anything to add or change? Your AI applies it when you build.
          <textarea
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            rows={3}
            placeholder="Example: Roof4 shingle is discontinued, so replace that whole roof instead of repairing it."
            className="mt-1 w-full rounded-lg border border-gray-300 p-2 text-sm font-normal"
          />
        </label>
        <button
          onClick={askOrBuild}
          disabled={reading || searching || applying || loadingCarrier}
          className="mt-3 flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50"
        >
          {(reading || loadingCarrier) && <Loader2 size={16} className="animate-spin" />}
          {built ? "Rebuild" : "Build line items"}
        </button>

        {applying && (
          <p className="mt-2 flex items-center gap-2 text-sm text-gray-600">
            <Loader2 size={16} className="animate-spin" /> Applying your notes. This can take a minute.
          </p>
        )}
        {built && applied && (
          <div className="mt-3 rounded-lg border border-blue-200 bg-blue-50 p-3 text-sm text-gray-800">
            <p className="font-medium">
              {applied.changes.length ? "Changed from your notes. Check each line." : "Your notes changed nothing."}
            </p>
            {[...applied.changes, ...applied.cannot.map((c) => `Not done: ${c}`)].map((c, i) => (
              <p key={i} className="mt-1">
                {c}
              </p>
            ))}
          </div>
        )}

        {built && totals && (
          <div className="mt-4">
            {built.warnings.map((w) => (
              <p key={w} className="mb-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">
                {w}
              </p>
            ))}
            {[...new Set(priceList.map((p) => p.unit.toUpperCase()))].map((unit) => (
              <datalist key={unit} id={`prices-${unit}`}>
                {priceList
                  .filter((p) => p.unit.toUpperCase() === unit)
                  .map((p) => (
                    <option key={p.item_name} value={p.good_price}>
                      {p.item_name}
                    </option>
                  ))}
              </datalist>
            ))}
            <div className="overflow-x-auto">
              <table className="w-full min-w-[640px] text-sm">
                <thead>
                  <tr className="text-left text-xs text-gray-500">
                    <th className="py-1">Description</th>
                    <th className="w-20">Qty</th>
                    <th className="w-16">Unit</th>
                    <th className="w-24">Unit price</th>
                    <th className="w-20">Tax</th>
                    <th className="w-8" />
                  </tr>
                </thead>
                <tbody>
                  {built.lines.map((l, i) => (
                    <tr key={i} className="border-t border-gray-100 align-top">
                      <td className="py-1 pr-2">
                        <input
                          value={l.description}
                          onChange={(e) => edit(i, { description: e.target.value })}
                          className={field}
                        />
                        <span
                          className={`text-xs ${l.price === null ? "text-amber-700" : "text-gray-400"}`}
                        >
                          {l.price === null
                            ? "Price needed"
                            : l.priceFrom === "carrier"
                              ? "Carrier's price"
                              : l.priceFrom === "saved"
                                ? "Price you used before"
                                : l.priceFrom === "online"
                                  ? "Online estimate, check it: "
                                  : l.priceFrom === "ai"
                                    ? "AI estimate, check it"
                                  : "Entered"}
                          {l.priceFrom === "online" && l.source && (
                            <a href={l.source} target="_blank" rel="noreferrer" className="underline">
                              source
                            </a>
                          )}
                        </span>
                      </td>
                      <td className="pr-2">
                        <input
                          type="number"
                          value={l.qty}
                          onChange={(e) => edit(i, { qty: Number(e.target.value) || 0 })}
                          className={field}
                        />
                      </td>
                      <td className="pr-2">
                        <input
                          value={l.unit}
                          onChange={(e) => edit(i, { unit: e.target.value.toUpperCase() })}
                          className={field}
                        />
                      </td>
                      <td className="pr-2">
                        <input
                          type="number"
                          step="0.01"
                          list={`prices-${l.unit}`}
                          value={l.price ?? ""}
                          onChange={(e) =>
                            edit(i, {
                              price: e.target.value === "" ? null : Number(e.target.value),
                              priceFrom: "none",
                              source: undefined,
                            })
                          }
                          className={field}
                        />
                      </td>
                      <td className="pr-2">
                        <input
                          type="number"
                          step="0.01"
                          value={l.tax}
                          onChange={(e) => edit(i, { tax: Number(e.target.value) || 0 })}
                          className={field}
                        />
                      </td>
                      <td>
                        <button
                          onClick={() =>
                            setBuilt({ ...built, lines: built.lines.filter((_, n) => n !== i) })
                          }
                          aria-label="Remove line"
                          className="rounded p-1 text-gray-400 hover:bg-red-50 hover:text-red-600"
                        >
                          <X size={16} />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <button
              onClick={addLine}
              className="mt-2 inline-flex items-center gap-1 text-sm font-medium text-blue-700"
            >
              <Plus size={14} /> Add line
            </button>
            {built.lines.some((l) => l.price === null || l.priceFrom === "ai") && (
              <button
                onClick={() => void priceLines("search", built.lines)}
                disabled={searching || applying}
                className="ml-4 mt-2 inline-flex items-center gap-1 text-sm font-medium text-blue-700 disabled:opacity-50"
              >
                {searching && <Loader2 size={14} className="animate-spin" />}
                {searching ? "Getting prices…" : "Find prices online"}
              </button>
            )}
            <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-lg bg-gray-50 p-3">
              <p className="text-sm text-gray-700">
                Total <strong>{formatCurrency(totals.grand)}</strong>
                {built.carrierName && <> · Carrier {formatCurrency(totals.carrierGrand)}</>}
                {totals.unpriced > 0 && (
                  <span className="text-amber-700"> · {totals.unpriced} line(s) not priced</span>
                )}
              </p>
              <div className="flex flex-wrap gap-2">
                <button
                  onClick={save}
                  disabled={searching || saving || applying}
                  className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
                >
                  {saving ? <Loader2 size={16} className="animate-spin" /> : <Save size={16} />}
                  {saving ? "Saving…" : editing ? "Save changes" : "Save"}
                </button>
                <button
                  onClick={print}
                  disabled={searching || applying}
                  className="inline-flex items-center gap-2 rounded-lg bg-gray-900 px-4 py-2 text-sm font-medium text-white"
                >
                  <Printer size={16} /> Print / Save PDF
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
