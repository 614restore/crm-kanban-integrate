// Estimates built in the scope builder and saved, with what insurance has approved and what is still pending.
import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { supabase } from '@/lib/supabase';
import { formatCurrency } from '@/lib/crmData';
import { buildDocumentDisplayUrl } from '@/lib/documentAccess';
import WorkOrderPanel from '@/components/crm/WorkOrderPanel';
import {
  ESTIMATE_SAVED,
  summarizeEstimates,
  type EstimateEdit,
  type SavedEstimate,
  type ScopeLine,
  type ScopeSnapshot,
} from '@/lib/scopeBuilder/saved';

interface ScopeFile {
  id: string;
  file_name: string;
  file_path: string;
  created_at: string;
}

/**
 * `showOriginals` also lists the carrier's scopes as they were uploaded.
 * `onEdit` reopens an estimate in the scope builder; without it no Edit button is shown.
 */
export default function SavedEstimates({
  contactId,
  showOriginals,
  onEdit,
}: {
  contactId: string;
  showOriginals?: boolean;
  onEdit?: (estimate: EstimateEdit) => void;
}) {
  const [originals, setOriginals] = useState<ScopeFile[]>([]);
  const [rows, setRows] = useState<SavedEstimate[]>([]);
  const [carrierRcv, setCarrierRcv] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  const [workOrder, setWorkOrder] = useState<Omit<React.ComponentProps<typeof WorkOrderPanel>, 'onClose' | 'onSaved'> | null>(null);

  const load = useCallback(async () => {
    const [saved, scopes] = await Promise.all([
      supabase
        .from('scope_estimates')
        .select('id, title, total, carrier_total, unpriced_lines, status, created_at, updated_at, lines, documents(url)')
        .eq('customer_id', contactId)
        .order('created_at', { ascending: false }),
      supabase
        .from('insurance_scopes')
        .select('total_rcv')
        .eq('customer_id', contactId)
        .not('total_rcv', 'is', null)
        .order('created_at', { ascending: false })
        .limit(1),
    ]);
    if (showOriginals) {
      const files = await supabase
        .from('insurance_scopes')
        .select('id, file_name, file_path, created_at')
        .eq('customer_id', contactId)
        .order('created_at', { ascending: false });
      if (files.error) console.error(files.error);
      setOriginals(files.data ?? []);
    }
    setFailed(!!saved.error);
    if (saved.error) return console.error(saved.error);
    setCarrierRcv(scopes.data?.[0] ? Number(scopes.data[0].total_rcv) : null);
    setRows(
      await Promise.all(
        (saved.data ?? []).map(async (r) => {
          const doc = r.documents as unknown as { url: string } | null;
          return { ...r, url: doc ? await buildDocumentDisplayUrl(doc.url) : '' } as SavedEstimate;
        })
      )
    );
  }, [contactId, showOriginals]);

  // Signed when clicked, so the link never goes stale.
  const openOriginal = async (path: string) => {
    const tab = window.open('', '_blank');
    const { data, error } = await supabase.storage.from('documents').createSignedUrl(path, 3600);
    if (error || !data) {
      tab?.close();
      toast.error('Could not open that scope.');
    } else if (tab) tab.location.href = data.signedUrl;
    else window.location.href = data.signedUrl;
  };

  useEffect(() => {
    void load();
    window.addEventListener(ESTIMATE_SAVED, load);
    return () => window.removeEventListener(ESTIMATE_SAVED, load);
  }, [load]);

  // The whole sheet is only fetched when one is actually opened: it carries the visit
  // photos, so keeping it out of the list above leaves the customer page light.
  const [opening, setOpening] = useState<string | null>(null);
  const openForEdit = async (row: SavedEstimate) => {
    setOpening(row.id);
    const { data, error } = await supabase
      .from('scope_estimates')
      .select('built, lines')
      .eq('id', row.id)
      .single();
    setOpening(null);
    if (error) return toast.error(`Could not open that estimate: ${error.message}`);
    const saved = (data?.built ?? null) as ScopeSnapshot | null;
    const lines = (data?.lines ?? null) as ScopeLine[] | null;
    if (!saved && !lines?.length)
      return toast.error('This estimate was saved before its items were kept, so there is nothing to edit yet.');
    onEdit?.({
      id: row.id,
      title: row.title,
      // An unfamiliar version is ignored rather than half-read; the line items still open.
      snapshot: saved?.version === 1 ? saved : null,
      lines,
    });
  };

  const setStatus = async (id: string, status: SavedEstimate['status']) => {
    const { error } = await supabase.from('scope_estimates').update({ status }).eq('id', id);
    if (error) toast.error(`Could not update the estimate: ${error.message}`);
    await load();
  };

  const startWorkOrder = async (row: SavedEstimate) => {
    if (!row.lines?.length)
      return toast.error('This estimate was saved before work orders could use it. Build and save it again.');
    const customer = await supabase
      .from('customers')
      .select('company_id, first_name, last_name, address, city, state, zip')
      .eq('id', contactId)
      .single();
    if (customer.error) return toast.error('Could not load the customer.');
    const c = customer.data;
    const company = await supabase.from('companies').select('name, phone, email, license_number').eq('id', c.company_id).single();
    if (company.error) return toast.error('Could not load your company details.');
    setWorkOrder({
      scope: { title: row.title, total: Number(row.total), lines: row.lines },
      companyId: c.company_id,
      customerId: contactId,
      customerName: [c.first_name, c.last_name].filter(Boolean).join(' '),
      customerAddress: [c.address, c.city, [c.state, c.zip].filter(Boolean).join(' ')].filter(Boolean).join(', '),
      projectDescription: row.title,
      company: company.data,
    });
  };

  if (failed) return <p className="mt-4 text-sm text-red-700">Could not load the saved estimates.</p>;
  const originalList = originals.length > 0 && (
    <div className="mt-4 border-t border-gray-100 pt-4">
      <h4 className="text-sm font-semibold text-gray-900">Original insurance scope</h4>
      <ul className="mt-2 divide-y divide-gray-100">
        {originals.map((o) => (
          <li key={o.id} className="flex items-center justify-between gap-2 py-2">
            <div className="min-w-0">
              <p className="wrap-anywhere text-sm font-medium text-gray-900">{o.file_name}</p>
              <p className="text-xs text-gray-500">Uploaded {new Date(o.created_at).toLocaleDateString('en-US')}</p>
            </div>
            <button onClick={() => openOriginal(o.file_path)} className="text-sm font-medium text-blue-600 hover:underline">
              Open
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
  if (!rows.length)
    return showOriginals ? (originalList || <p className="mt-2 text-sm text-gray-400">No scope or estimate yet.</p>) : null;
  const { approved, pending } = summarizeEstimates(rows, carrierRcv);

  return (
    <>
    {originalList}
    <div className="mt-4 border-t border-gray-100 pt-4">
      <h4 className="text-sm font-semibold text-gray-900">Saved estimates</h4>
      <div className="mt-2 grid grid-cols-2 gap-3">
        <div className="rounded-lg bg-green-50 px-3 py-2">
          <p className="text-xs font-medium text-green-800">Approved</p>
          <p className="text-lg font-bold text-green-900">{approved === null ? '—' : formatCurrency(approved)}</p>
        </div>
        <div className="rounded-lg bg-amber-50 px-3 py-2">
          <p className="text-xs font-medium text-amber-800">Pending approval</p>
          <p className="text-lg font-bold text-amber-900">{formatCurrency(pending)}</p>
        </div>
      </div>
      <ul className="mt-2 divide-y divide-gray-100">
        {rows.map((r) => (
          <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
            <div className="min-w-0">
              <p className="wrap-anywhere text-sm font-medium text-gray-900">
                {r.title} · {formatCurrency(Number(r.total))}
              </p>
              <p className="text-xs text-gray-500">
                {new Date(r.created_at).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' })}
                {r.updated_at &&
                  ` · edited ${new Date(r.updated_at).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' })}`}
                {r.carrier_total !== null &&
                  ` · carrier ${formatCurrency(Number(r.carrier_total))} · difference ${formatCurrency(Number(r.total) - Number(r.carrier_total))}`}
              </p>
              {r.unpriced_lines > 0 && (
                <p className="text-xs text-red-700">
                  {r.unpriced_lines} line{r.unpriced_lines === 1 ? '' : 's'} had no price, so the total is low.
                </p>
              )}
            </div>
            <div className="flex items-center gap-3 text-sm">
              {onEdit && (
                <button
                  onClick={() => void openForEdit(r)}
                  disabled={opening === r.id}
                  className="font-medium text-blue-600 hover:underline disabled:opacity-50"
                >
                  {opening === r.id ? 'Opening…' : 'Edit'}
                </button>
              )}
              {r.url && (
                <a href={r.url} target="_blank" rel="noopener noreferrer" className="font-medium text-blue-600 hover:underline">
                  Open PDF
                </a>
              )}
              <button onClick={() => startWorkOrder(r)} className="font-medium text-blue-600 hover:underline">
                Convert to job
              </button>
              <button
                onClick={() => setStatus(r.id, r.status === 'approved' ? 'pending' : 'approved')}
                className="font-medium text-gray-600 hover:text-gray-900"
              >
                {r.status === 'approved' ? 'Approved ✓ (undo)' : 'Mark approved'}
              </button>
            </div>
          </li>
        ))}
      </ul>
      <p className="mt-1 text-xs text-gray-500">
        Pending is what the newest estimate adds over the approved amount. Project Value is not changed. To remove an
        estimate, delete its PDF in Documents.
        {onEdit && ' Edit reopens an estimate so rows can be added, removed or retyped; saving it writes a fresh PDF and keeps the old one.'}
      </p>
      {workOrder && <WorkOrderPanel {...workOrder} onClose={() => setWorkOrder(null)} onSaved={() => setWorkOrder(null)} />}
    </div>
    </>
  );
}
