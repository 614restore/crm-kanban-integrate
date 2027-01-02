import SavedEstimates from '@/components/crm/SavedEstimates';
import { fillClaimFromScope, type ClaimFields } from '@/lib/scopeCustomer';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { FileText, Upload, Loader2, X, ChevronRight } from 'lucide-react';
import { toast } from 'sonner';
import { supabase } from '@/lib/supabase';
import { useAuth } from '@/lib/authContext';
import { formatCurrency, type Document } from '@/lib/crmData';
import { compressForUpload } from '@/lib/imageUtils';
import ScopeBuilderDialog from './ScopeBuilderDialog';
import type { EstimateEdit } from '@/lib/scopeBuilder/saved';

/**
 * Upload the carrier's insurance scope of work, let the AI read it, then review the figures and apply
 * one as the customer's Project Value. The reading is done by the `read-insurance-scope` function, the
 * same one the mobile app calls, so a scope reads identically on both. Nothing is applied until a person
 * clicks Apply: the AI can misread a page, so the figures and where they were found are shown first.
 */

interface Evidence {
  label: string;
  amount: number;
  where: string;
}

interface CoverageRow {
  label: string;
  name: string;
  areas: string;
  line_items: number;
  overhead_and_profit: number;
  sales_tax: number;
  rcv: number;
  recoverable_depreciation: number;
  non_recoverable_depreciation: number;
  acv: number;
  deductible: number;
  upfront: number;
  max_claim: number;
  highlights: string;
}

/** Worked out by the read-insurance-scope function (breakdown.ts) from the estimate's per-coverage figures. */
interface Breakdown {
  coverages: CoverageRow[];
  totals: Omit<CoverageRow, 'label' | 'name' | 'areas' | 'highlights'>;
  deductible_total: number;
  tax_rate: number | null;
  checks: string[];
}

interface Extracted {
  carrier?: string | null;
  claim_number?: string | null;
  policy_number?: string | null;
  estimate_id?: string | null;
  price_list?: string | null;
  insured_name?: string | null;
  property_address?: string | null;
  loss_date?: string | null;
  date_completed?: string | null;
  type_of_loss?: string | null;
  breakdown?: Breakdown | null;
  breakdown_document_id?: string | null;
  line_item_subtotal?: number | null;
  overhead_and_profit?: number | null;
  sales_tax?: number | null;
  replacement_cost_value?: number | null;
  derived_replacement_cost_value?: number | null;
  recoverable_depreciation?: number | null;
  non_recoverable_depreciation?: number | null;
  actual_cash_value?: number | null;
  deductible?: number | null;
  net_claim_payment?: number | null;
  evidence?: Evidence[];
  confidence?: 'high' | 'medium' | 'low';
  notes?: string;
}

interface Scope {
  id: string;
  file_name: string;
  status: 'uploaded' | 'read' | 'failed' | 'applied';
  extracted: Extracted | null;
  total_rcv: number | null;
  error: string | null;
  applied_total: number | null;
  applied_label: string | null;
  created_at: string;
}

interface Props {
  customerName: string;
  customerAddress: string;
  contactId: string;
  companyId: string;
  /** Claim details were copied from a scope into the customer. */
  onClaimFilled?: (fields: ClaimFields) => void;
  /** The customer's Project Value now, so replacing a different one can be confirmed. */
  currentProjectValue?: number | null;
  /** Called after a figure is applied, so the page can show the new Project Value. */
  onApplied: (amount: number) => void;
  /** Called when the scope builder saves an estimate into the customer's documents. */
  onDocumentSaved?: (doc: Document) => void;
}

const COLUMNS = 'id, file_name, status, extracted, total_rcv, error, applied_total, applied_label, created_at';

/** The figures a person can apply, in the order they are offered. RCV is the usual project total. */
const optionsFor = (x: Extracted) => {
  const out: { key: string; label: string; hint: string; amount: number }[] = [];
  const add = (key: string, label: string, hint: string, v?: number | null) => {
    if (typeof v === 'number' && v > 0) out.push({ key, label, hint, amount: v });
  };
  add('rcv', 'Replacement cost (RCV)', 'The full scope before depreciation and deductible', x.replacement_cost_value);
  add('derived', 'Line items + overhead & profit + tax', 'Added up from the parts, as the total was not printed', x.derived_replacement_cost_value);
  add('acv', 'Actual cash value (ACV)', 'RCV less depreciation', x.actual_cash_value);
  add('net', 'Net claim payment', 'What the carrier pays after depreciation and the deductible', x.net_claim_payment);
  return out;
};

/** The policy deductible from the scope: as printed, else what the breakdown applied across coverages. */
const scopeDeductible = (x: Extracted | null | undefined): number | null => {
  if (!x) return null;
  if (typeof x.deductible === 'number' && x.deductible > 0) return x.deductible;
  const t = x.breakdown?.deductible_total;
  return typeof t === 'number' && t > 0 ? t : null;
};

/** Dollars and cents, with deductions in brackets the way estimates print them. */
const usd = (n: number, deduct = false) => {
  const s = `$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return deduct ? `(${s})` : s;
};

/**
 * The main claim numbers, large, at the bottom of the review. The deductible always has a line: filled
 * in from the estimate when it prints one, otherwise typed here (it is saved to the customer on apply).
 */
function KeyNumbers({ x, dedInput, setDedInput }: { x: Extracted; dedInput: string; setDedInput: (v: string) => void }) {
  const rcv = x.replacement_cost_value ?? x.derived_replacement_cost_value ?? x.breakdown?.totals.rcv ?? null;
  const acv = x.actual_cash_value ?? x.breakdown?.totals.acv ?? null;
  const typed = parseFloat(dedInput);
  const ded = Number.isFinite(typed) && typed > 0 ? typed : null;
  const found = scopeDeductible(x);
  // Net claim: what the estimate prints, unless a deductible was typed that the estimate didn't apply.
  const net =
    ded !== null && acv !== null && (found === null || Math.abs(found - ded) > 0.005)
      ? Math.max(0, acv - ded)
      : x.net_claim_payment ?? (acv !== null ? Math.max(0, acv - (ded ?? 0)) : null);
  const tile = (label: string, value: number | null, tone = 'text-gray-900') => (
    <div className="rounded-xl border border-gray-200 bg-white p-3">
      <p className="text-xs font-medium uppercase tracking-wide text-gray-500">{label}</p>
      <p className={`mt-1 text-2xl font-bold ${tone}`}>{value !== null ? formatCurrency(value) : '—'}</p>
    </div>
  );
  return (
    <div className="rounded-2xl border border-gray-200 bg-gray-50 p-3">
      <p className="mb-2 text-sm font-semibold text-gray-700">Claim numbers</p>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {tile('Replacement Cost Value (RCV)', rcv)}
        {tile('Actual Cash Value (ACV)', acv)}
        <div className="rounded-xl border border-amber-300 bg-amber-50 p-3">
          <p className="text-xs font-medium uppercase tracking-wide text-amber-800">Deductible</p>
          {found !== null ? (
            <p className="mt-1 text-2xl font-bold text-gray-900">{formatCurrency(found)}</p>
          ) : (
            <>
              <input
                type="number"
                inputMode="decimal"
                value={dedInput}
                onChange={(e) => setDedInput(e.target.value)}
                placeholder="Type the amount"
                className="mt-1 w-full rounded-lg border border-amber-300 bg-white px-3 py-1.5 text-xl font-bold text-gray-900 outline-none focus:ring-2 focus:ring-amber-400/40"
              />
              <p className="mt-1 text-xs text-amber-800">Not printed on this estimate. Check the policy or the carrier's letter.</p>
            </>
          )}
        </div>
        {tile('Net Claim Payment', net, 'text-green-700')}
      </div>
      {(() => {
        // The homeowner's two checks: ACV less the deductible now, recoverable depreciation once the work is done.
        const rec = x.recoverable_depreciation ?? x.breakdown?.totals.recoverable_depreciation ?? null;
        if (net === null && rec === null) return null;
        const total = (net ?? 0) + (rec ?? 0);
        return (
          <>
            <p className="mt-3 mb-2 text-sm font-semibold text-gray-700">Homeowner checks</p>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <div className="rounded-xl border border-blue-200 bg-blue-50 p-3">
                <p className="text-xs font-medium uppercase tracking-wide text-blue-800">First check</p>
                <p className="mt-1 text-2xl font-bold text-gray-900">{net !== null ? formatCurrency(net) : '—'}</p>
                <p className="mt-1 text-xs text-gray-600">ACV less the deductible, paid now.</p>
              </div>
              <div className="rounded-xl border border-blue-200 bg-blue-50 p-3">
                <p className="text-xs font-medium uppercase tracking-wide text-blue-800">Final check</p>
                <p className="mt-1 text-2xl font-bold text-gray-900">{rec !== null ? formatCurrency(rec) : '—'}</p>
                <p className="mt-1 text-xs text-gray-600">Recoverable depreciation, paid when the work is complete.</p>
              </div>
              <div className="rounded-xl border border-green-200 bg-green-50 p-3">
                <p className="text-xs font-medium uppercase tracking-wide text-green-800">Total to homeowner</p>
                <p className="mt-1 text-2xl font-bold text-green-700">{formatCurrency(total)}</p>
                <p className="mt-1 text-xs text-gray-600">Both checks together.</p>
              </div>
            </div>
          </>
        );
      })()}
      <p className="mt-2 text-xs text-gray-500">The deductible is saved to the customer when you apply.</p>
    </div>
  );
}

/** The estimate broken down by building / coverage, laid out like a claim summary sheet. */
function ScopeBreakdown({ x }: { x: Extracted }) {
  const b = x.breakdown!;
  const cols = [...b.coverages.map((c) => ({ key: c.label, title: `${c.name} (${c.label.replace('Building ', 'Bldg ')})`, v: c as CoverageCols })), { key: 'total', title: 'Total Scope', v: b.totals as CoverageCols }];
  const hasOp = b.totals.overhead_and_profit > 0;
  const hasNonRec = b.totals.non_recoverable_depreciation > 0;
  const taxLabel = `Sales Tax${b.tax_rate ? ` (${b.tax_rate}%)` : ''}`;
  const info = (
    [
      ['Insured', x.insured_name],
      ['Claim Number', x.claim_number],
      ['Property', x.property_address],
      ['Policy Number', x.policy_number],
      ['Estimate ID', [x.estimate_id, x.price_list ? `(Price List: ${x.price_list})` : ''].filter(Boolean).join(' ')],
      ['Date of Loss', [x.loss_date, x.date_completed ? `(Completed: ${x.date_completed})` : ''].filter(Boolean).join(' ')],
    ] as [string, string | null | undefined][]
  ).filter(([, v]) => v);
  const rows: { label: string; get: (c: CoverageCols) => number; deduct?: boolean; strong?: boolean; show?: boolean }[] = [
    { label: 'Line Item Total (Materials & Labor)', get: (c) => c.line_items },
    { label: 'Overhead & Profit', get: (c) => c.overhead_and_profit, show: hasOp },
    { label: taxLabel, get: (c) => c.sales_tax },
    { label: 'Replacement Cost Value (RCV)', get: (c) => c.rcv, strong: true },
    { label: 'Less Recoverable Depreciation', get: (c) => c.recoverable_depreciation, deduct: true },
    { label: 'Less Non-Recoverable Depreciation', get: (c) => c.non_recoverable_depreciation, deduct: true, show: hasNonRec },
    { label: 'Actual Cash Value (ACV)', get: (c) => c.acv, strong: true },
    { label: `Less Policy Deductible Applied (${usd(b.deductible_total)} Total)`, get: (c) => c.deductible, deduct: true },
    { label: 'Upfront Net Claim Payment (ACV Less Deductible)', get: (c) => c.upfront },
    { label: 'Plus Recoverable Depreciation (Upon Completion)', get: (c) => c.recoverable_depreciation },
    { label: 'Maximum Net Claim (If Depreciation Recovered)', get: (c) => c.max_claim, strong: true },
  ];

  return (
    <div className="space-y-5">
      {x.carrier && (
        <p className="text-sm text-gray-600">
          {x.carrier}
          {x.type_of_loss ? ` — ${x.type_of_loss}` : ''}
        </p>
      )}
      {info.length > 0 && (
        <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-2 rounded-lg border border-gray-200 p-3 text-sm">
          {info.map(([k, v]) => (
            <div key={k} className="flex gap-2">
              <dt className="w-28 shrink-0 font-medium text-gray-500">{k}</dt>
              <dd className="min-w-0 wrap-anywhere text-gray-900">{v}</dd>
            </div>
          ))}
        </dl>
      )}

      {b.checks.length > 0 && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
          <p className="font-semibold">Check these against the estimate</p>
          <ul className="mt-1 list-disc pl-5 space-y-1">
            {b.checks.map((c) => <li key={c}>{c}</li>)}
          </ul>
        </div>
      )}

      <section>
        <h4 className="text-sm font-semibold text-gray-900 mb-2">1. Breakdown by Building</h4>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {b.coverages.map((c) => (
            <div key={c.label} className="rounded-lg border border-gray-200 p-3 text-sm">
              <p className="font-semibold text-gray-900">{c.label} — {c.name}</p>
              {c.areas && <p className="text-xs text-gray-500 wrap-anywhere">{c.areas}</p>}
              <dl className="mt-2 space-y-1">
                {(
                  [
                    ['Line Items', usd(c.line_items)],
                    ...(c.overhead_and_profit ? [['Overhead & Profit', usd(c.overhead_and_profit)]] : []),
                    [taxLabel, usd(c.sales_tax)],
                    ['RCV', usd(c.rcv)],
                    ['Depreciation', usd(c.recoverable_depreciation + c.non_recoverable_depreciation, true)],
                    ['ACV', usd(c.acv)],
                  ] as [string, string][]
                ).map(([k, v]) => (
                  <div key={k} className="flex justify-between gap-3">
                    <dt className="text-gray-500">{k}</dt>
                    <dd className="font-medium text-gray-900 tabular-nums">{v}</dd>
                  </div>
                ))}
              </dl>
            </div>
          ))}
        </div>
        {b.coverages.length > 1 && (
          <div className="mt-2 flex justify-between rounded-lg bg-blue-50 px-3 py-2 text-sm font-semibold text-gray-900">
            <span>Combined RCV / ACV</span>
            <span className="tabular-nums">{usd(b.totals.rcv)} / {usd(b.totals.acv)}</span>
          </div>
        )}
      </section>

      <section>
        <h4 className="text-sm font-semibold text-gray-900 mb-2">2. Overall Scope Financial Summary</h4>
        {/* Phones: each line with its amount per building and the total, stacked. */}
        <div className="sm:hidden space-y-2">
          {rows.filter((r) => r.show !== false).map((r) => (
            <div key={r.label} className={`rounded-lg border border-gray-200 p-3 text-sm ${r.strong ? 'bg-gray-50' : ''}`}>
              <p className={`text-gray-900 ${r.strong ? 'font-semibold' : 'font-medium'}`}>{r.label}</p>
              <dl className="mt-1 space-y-0.5">
                {cols.map((c) => (
                  <div key={c.key} className={`flex justify-between gap-3 ${c.key === 'total' ? 'font-semibold text-gray-900' : 'text-gray-600'}`}>
                    <dt className="min-w-0">{c.title}</dt>
                    <dd className="tabular-nums whitespace-nowrap">{usd(r.get(c.v), r.deduct)}</dd>
                  </div>
                ))}
              </dl>
            </div>
          ))}
        </div>
        <div className="hidden sm:block overflow-x-auto rounded-lg border border-gray-200">
          <table className="w-full text-xs sm:text-sm">
            <thead className="bg-slate-800 text-white">
              <tr>
                <th className="px-2 py-2 text-left font-medium">Component</th>
                {cols.map((c) => <th key={c.key} className="px-2 py-2 text-right font-medium">{c.title}</th>)}
              </tr>
            </thead>
            <tbody>
              {rows.filter((r) => r.show !== false).map((r) => (
                <tr key={r.label} className={`border-t border-gray-100 ${r.strong ? 'bg-gray-50 font-semibold' : ''}`}>
                  <td className="px-2 py-2 text-gray-700">{r.label}</td>
                  {cols.map((c) => (
                    <td key={c.key} className="px-2 py-2 text-right tabular-nums text-gray-900 whitespace-nowrap">{usd(r.get(c.v), r.deduct)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {b.coverages.some((c) => c.highlights) && (
        <section>
          <h4 className="text-sm font-semibold text-gray-900 mb-2">3. Scope Highlights by Building</h4>
          <ul className="list-disc pl-5 space-y-2 text-sm text-gray-700">
            {b.coverages.filter((c) => c.highlights).map((c) => (
              <li key={c.label}>
                <span className="font-semibold text-gray-900">{c.label} — {c.name} ({usd(c.line_items)} pre-tax):</span> {c.highlights}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

type CoverageCols = Omit<CoverageRow, 'label' | 'name' | 'areas' | 'highlights'>;

export default function InsuranceScopePanel({ contactId, companyId, customerName, customerAddress, currentProjectValue, onApplied, onDocumentSaved, onClaimFilled }: Props) {
  const { profile } = useAuth();
  // `true` builds a new estimate; an EstimateEdit reopens a saved one to be changed.
  const [building, setBuilding] = useState<boolean | EstimateEdit>(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const [scopes, setScopes] = useState<Scope[]>([]);
  const [loading, setLoading] = useState(true);
  const [working, setWorking] = useState<string | null>(null);
  const [review, setReview] = useState<Scope | null>(null);
  const [choice, setChoice] = useState('rcv');
  const [custom, setCustom] = useState('');
  const [dedInput, setDedInput] = useState('');
  const [applying, setApplying] = useState(false);

  const load = useCallback(async () => {
    const { data, error } = await supabase
      .from('insurance_scopes')
      .select(COLUMNS)
      .eq('customer_id', contactId)
      .order('created_at', { ascending: false });
    if (!error) setScopes((data ?? []) as Scope[]);
    setLoading(false);
  }, [contactId]);

  useEffect(() => {
    load();
  }, [load]);

  const openReview = (scope: Scope) => {
    const opts = scope.extracted ? optionsFor(scope.extracted) : [];
    setChoice(opts[0]?.key ?? 'custom');
    setCustom('');
    const d = scopeDeductible(scope.extracted);
    setDedInput(d !== null ? String(d) : '');
    setReview(scope);
  };

  const readScope = async (scopeId: string) => {
    setWorking('Reading the scope… this can take up to a minute.');
    try {
      const { data, error } = await supabase.functions.invoke('read-insurance-scope', { body: { scope_id: scopeId } });
      if (error) throw error;
      const result = data as { ok?: boolean; error?: string };
      await load();
      if (!result?.ok) {
        toast.error(result?.error ?? 'Could not read the scope. Try again.');
        return;
      }
      const { data: row } = await supabase.from('insurance_scopes').select(COLUMNS).eq('id', scopeId).single();
      if (row) openReview(row as Scope);
      try {
        const { filled } = await fillClaimFromScope(supabase, contactId, (row as Scope | null)?.extracted ?? null);
        if (Object.keys(filled).length) {
          onClaimFilled?.(filled);
          toast.success('Claim details from the scope added to the customer.');
        }
      } catch (e) {
        console.error(e);
        toast.error('Could not copy the claim number to the customer.');
      }
    } catch (err: any) {
      await load();
      toast.error(err?.message ?? 'Could not read the scope. Try again.');
    } finally {
      setWorking(null);
    }
  };

  const handleFile = async (file: File) => {
    const isPdf = file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
    if (!isPdf && !file.type.startsWith('image/')) {
      toast.error('Upload a PDF or a photo of the scope.');
      return;
    }
    setWorking('Uploading…');
    try {
      // A photo of the scope paperwork goes through the same size cap as other
      // photos, but at a larger size than a damage photo: it is dense small
      // print that has to stay readable for the scope reader. PDFs are left alone.
      const toUpload = isPdf ? file : await compressForUpload(file, { maxSide: 2000, targetBytes: 700_000 });
      const baseName = toUpload.type === 'image/jpeg' && !isPdf
        ? file.name.replace(/\.[^.]+$/, '') + '.jpg'
        : file.name;
      const safeName = baseName.replace(/[^A-Za-z0-9._-]+/g, '_');
      const path = `${contactId}/insurance-scope/${Date.now()}-${safeName}`;
      const mime = toUpload.type || (isPdf ? 'application/pdf' : 'image/jpeg');
      const { error: upErr } = await supabase.storage.from('documents').upload(path, toUpload, { contentType: mime, upsert: false });
      if (upErr) throw upErr;

      const { data: row, error: insErr } = await supabase
        .from('insurance_scopes')
        .insert({
          company_id: companyId,
          customer_id: contactId,
          file_path: path,
          file_name: file.name,
          file_type: mime,
          file_size: toUpload.size,
          uploaded_by: profile?.id ?? null,
          uploaded_by_name: [profile?.first_name, profile?.last_name].filter(Boolean).join(' ') || profile?.email || null,
        })
        .select('id')
        .single();
      if (insErr || !row) throw insErr ?? new Error('Could not save the upload.');
      await load();
      await readScope((row as { id: string }).id);
    } catch (err: any) {
      setWorking(null);
      toast.error(err?.message ?? 'Could not upload the scope.');
    }
  };

  const chosen = (): { amount: number; label: string } | null => {
    if (!review?.extracted) return null;
    if (choice === 'custom') {
      const n = parseFloat(custom);
      return Number.isFinite(n) && n > 0 ? { amount: n, label: 'Typed amount' } : null;
    }
    const opt = optionsFor(review.extracted).find((o) => o.key === choice);
    return opt ? { amount: opt.amount, label: opt.label } : null;
  };

  const apply = async () => {
    const picked = chosen();
    if (!review || !picked) {
      toast.error('Pick one of the figures, or type the amount.');
      return;
    }
    if (
      currentProjectValue &&
      Math.abs(currentProjectValue - picked.amount) > 0.005 &&
      !window.confirm(`Project Value is ${formatCurrency(currentProjectValue)} now. Replace it with ${formatCurrency(picked.amount)}?`)
    ) {
      return;
    }
    setApplying(true);
    try {
      // The deductible from the scope goes on the customer too, so it shows with their insurance details.
      const typed = parseFloat(dedInput);
      const ded = Number.isFinite(typed) && typed > 0 ? Math.round(typed * 100) / 100 : null;
      const { error: custErr } = await supabase
        .from('customers')
        .update({ project_value: picked.amount, ...(ded !== null ? { deductible: ded } : {}) })
        .eq('id', contactId);
      if (custErr) throw custErr;
      await supabase
        .from('insurance_scopes')
        .update({
          status: 'applied',
          applied_total: picked.amount,
          applied_label: picked.label,
          applied_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .eq('id', review.id);
      setReview(null);
      await load();
      onApplied(picked.amount);
      toast.success(`Project Value set to ${formatCurrency(picked.amount)}`);
    } catch (err: any) {
      toast.error(err?.message ?? 'Could not apply.');
    } finally {
      setApplying(false);
    }
  };

  const x = review?.extracted ?? null;
  const opts = x ? optionsFor(x) : [];
  const conf = x?.confidence ?? 'low';

  return (
    <div className="bg-white rounded-xl border border-gray-200 p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="text-lg font-semibold text-gray-900">Insurance Scope of Work</h3>
        <button
          onClick={() => setBuilding(true)}
          className="ml-auto whitespace-nowrap px-3 py-1.5 text-sm font-medium text-gray-700 bg-gray-100 rounded-lg hover:bg-gray-200"
        >
          Build Scope Estimate
        </button>
        <button
          onClick={() => fileRef.current?.click()}
          disabled={!!working}
          className="whitespace-nowrap inline-flex items-center gap-2 px-3 py-1.5 text-sm font-medium text-blue-700 bg-blue-50 rounded-lg hover:bg-blue-100 disabled:opacity-50"
        >
          <Upload size={16} /> Upload Scope
        </button>
        <input
          ref={fileRef}
          type="file"
          accept="application/pdf,image/*"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = '';
            if (f) void handleFile(f);
          }}
        />
      </div>
      {building && (
        <ScopeBuilderDialog
          companyId={companyId}
          contactId={contactId}
          onDocumentSaved={onDocumentSaved}
          onClaimFilled={onClaimFilled}
          customerName={customerName}
          customerAddress={customerAddress}
          editing={typeof building === 'object' ? building : undefined}
          onClose={() => setBuilding(false)}
        />
      )}
      <p className="text-sm text-gray-500 mt-1">
        Upload the carrier&apos;s scope or estimate (PDF or photo). The AI reads it and finds the claim total for you to review.
      </p>

      {working && (
        <div className="mt-3 flex items-center gap-2 rounded-lg bg-blue-50 px-3 py-2 text-sm text-blue-800">
          <Loader2 size={16} className="animate-spin" /> {working}
        </div>
      )}

      <div className="mt-3">
        {loading ? (
          <p className="text-sm text-gray-400">Loading…</p>
        ) : scopes.length === 0 ? (
          <p className="text-sm text-gray-400">No scope uploaded yet</p>
        ) : (
          scopes.map((s) => (
            <button
              key={s.id}
              onClick={() => (s.status === 'read' || s.status === 'applied' ? openReview(s) : void readScope(s.id))}
              disabled={!!working}
              className="w-full flex items-center gap-3 py-3 border-t border-gray-100 text-left hover:bg-gray-50 disabled:opacity-60"
            >
              <FileText size={18} className="text-gray-400 flex-shrink-0" />
              <div className="flex-1 min-w-0">
                <p className="text-sm font-medium text-gray-900 truncate">{s.file_name}</p>
                <p className="text-xs text-gray-500">
                  {new Date(s.created_at).toLocaleDateString()} ·{' '}
                  {s.status === 'applied'
                    ? `Applied ${formatCurrency(Number(s.applied_total ?? 0))}`
                    : s.status === 'read'
                    ? s.total_rcv
                      ? `Read: ${formatCurrency(Number(s.total_rcv))}`
                      : 'Read'
                    : s.status === 'failed'
                    ? 'Could not read, click to try again'
                    : 'Uploaded, click to read'}
                </p>
              </div>
              <ChevronRight size={16} className="text-gray-400" />
            </button>
          ))
        )}
      </div>

      {review && x && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div className={`bg-white rounded-2xl w-full ${x.breakdown ? 'max-w-3xl' : 'max-w-xl'} max-h-[90vh] overflow-hidden flex flex-col`}>
            <div className="p-5 border-b border-gray-200 flex items-start justify-between">
              <div className="min-w-0">
                <h3 className="text-lg font-semibold text-gray-900">{x.breakdown ? 'Claim Estimate Breakdown' : 'Review the scope'}</h3>
                <p className="text-sm text-gray-500 truncate">{review.file_name}</p>
              </div>
              <button onClick={() => setReview(null)} className="text-gray-400 hover:text-gray-600">
                <X size={22} />
              </button>
            </div>

            <div className="p-5 overflow-y-auto space-y-4">
              <div
                className={`rounded-lg border p-3 text-sm ${
                  conf === 'high'
                    ? 'bg-green-50 border-green-200'
                    : conf === 'medium'
                    ? 'bg-amber-50 border-amber-200'
                    : 'bg-red-50 border-red-200'
                }`}
              >
                <p className="font-semibold text-gray-900">
                  {conf === 'high'
                    ? 'The AI is confident in these figures.'
                    : conf === 'medium'
                    ? 'The AI is fairly sure. Check the figures against the document.'
                    : 'The AI is not sure. Check every figure against the document before applying.'}
                </p>
                {x.notes && <p className="mt-1 text-gray-600">{x.notes}</p>}
              </div>

              {x.breakdown ? (
                <>
                  <ScopeBreakdown x={x} />
                  {x.breakdown_document_id && (
                    <p className="rounded-lg border border-green-200 bg-green-50 px-3 py-2 text-sm text-green-800">
                      This breakdown was saved as a PDF in the customer's Documents (Insurance).
                    </p>
                  )}
                </>
              ) : (
                <>
                  {(x.carrier || x.claim_number) && (
                    <p className="text-sm text-gray-500">
                      {[x.carrier, x.claim_number ? `Claim ${x.claim_number}` : ''].filter(Boolean).join(' · ')}
                    </p>
                  )}
                  <button
                    onClick={() => {
                      const id = review.id;
                      setReview(null);
                      void readScope(id);
                    }}
                    className="w-full rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-sm font-medium text-blue-700 hover:bg-blue-100"
                  >
                    Read again for the breakdown by building
                  </button>
                </>
              )}

              <div>
                <p className="text-sm font-semibold text-gray-700 mb-2">Use as Project Value</p>
                <div className="space-y-2">
                  {opts.map((o) => (
                    <label
                      key={o.key}
                      className={`flex items-center gap-3 rounded-xl border p-3 cursor-pointer ${
                        choice === o.key ? 'border-blue-500 bg-blue-50' : 'border-gray-200'
                      }`}
                    >
                      <input type="radio" name="scope-choice" checked={choice === o.key} onChange={() => setChoice(o.key)} />
                      <div className="flex-1">
                        <p className="text-sm font-medium text-gray-900">{o.label}</p>
                        <p className="text-xs text-gray-500">{o.hint}</p>
                      </div>
                      <span className="text-sm font-bold text-gray-900">{formatCurrency(o.amount)}</span>
                    </label>
                  ))}
                  <label
                    className={`flex items-center gap-3 rounded-xl border p-3 cursor-pointer ${
                      choice === 'custom' ? 'border-blue-500 bg-blue-50' : 'border-gray-200'
                    }`}
                  >
                    <input type="radio" name="scope-choice" checked={choice === 'custom'} onChange={() => setChoice('custom')} />
                    <div className="flex-1">
                      <p className="text-sm font-medium text-gray-900">A different amount</p>
                      {choice === 'custom' && (
                        <input
                          type="number"
                          autoFocus
                          value={custom}
                          onChange={(e) => setCustom(e.target.value)}
                          placeholder="0.00"
                          className="mt-2 w-full px-3 py-2 border border-gray-200 rounded-lg outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500"
                        />
                      )}
                    </div>
                  </label>
                </div>
                <div className="mt-2 flex items-center gap-3 rounded-xl border border-amber-300 bg-amber-50 p-3">
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-semibold text-gray-900">Deductible</p>
                    <p className="text-xs text-gray-600">
                      {scopeDeductible(x) !== null
                        ? 'What the homeowner pays. Saved to the customer when you apply.'
                        : 'Not on this estimate. Type it in the Claim numbers below.'}
                    </p>
                  </div>
                  <span className="text-sm font-bold text-gray-900">
                    {(() => {
                      const d = parseFloat(dedInput);
                      return Number.isFinite(d) && d > 0 ? formatCurrency(d) : '—';
                    })()}
                  </span>
                </div>
              </div>

              <div>
                <p className="text-sm font-semibold text-gray-700 mb-2">Other figures found</p>
                <div className="space-y-1 text-sm">
                  {(
                    [
                      ['Line items', x.line_item_subtotal],
                      ['Overhead & profit', x.overhead_and_profit],
                      ['Sales tax', x.sales_tax],
                      ['Recoverable depreciation', x.recoverable_depreciation],
                      ['Non-recoverable depreciation', x.non_recoverable_depreciation],
                    ] as [string, number | null | undefined][]
                  )
                    .filter(([, v]) => typeof v === 'number')
                    .map(([label, v]) => (
                      <div key={label} className="flex justify-between">
                        <span className="text-gray-500">{label}</span>
                        <span className="font-medium text-gray-900">{formatCurrency(v as number)}</span>
                      </div>
                    ))}
                </div>
              </div>

              {!!x.evidence?.length && (
                <div>
                  <p className="text-sm font-semibold text-gray-700 mb-2">Where the AI found them</p>
                  <ul className="space-y-1 text-xs text-gray-500">
                    {x.evidence.map((e, i) => (
                      <li key={i}>
                        {e.label}: {formatCurrency(Number(e.amount))} ({e.where})
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              <KeyNumbers x={x} dedInput={dedInput} setDedInput={setDedInput} />
            </div>

            <div className="p-4 border-t border-gray-200 flex justify-end gap-2">
              <button onClick={() => setReview(null)} disabled={applying} className="px-4 py-2 rounded-lg text-gray-700 hover:bg-gray-100 font-medium">
                Close
              </button>
              <button
                onClick={apply}
                disabled={applying}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-blue-600 text-white font-medium hover:bg-blue-700 disabled:opacity-60"
              >
                {applying && <Loader2 size={16} className="animate-spin" />} Apply as Project Value
              </button>
            </div>
          </div>
        </div>
      )}
      <SavedEstimates contactId={contactId} onEdit={setBuilding} />
    </div>
  );
}
