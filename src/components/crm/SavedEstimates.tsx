// Estimates built in the scope builder and saved, with what insurance has approved and what is still pending.
import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { supabase } from '@/lib/supabase';
import { formatCurrency } from '@/lib/crmData';
import { buildDocumentDisplayUrl } from '@/lib/documentAccess';
import { ESTIMATE_SAVED, summarizeEstimates, type SavedEstimate } from '@/lib/scopeBuilder/saved';

export default function SavedEstimates({ contactId }: { contactId: string }) {
  const [rows, setRows] = useState<SavedEstimate[]>([]);
  const [carrierRcv, setCarrierRcv] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    const [saved, scopes] = await Promise.all([
      supabase
        .from('scope_estimates')
        .select('id, title, total, carrier_total, unpriced_lines, status, created_at, documents(url)')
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
  }, [contactId]);

  useEffect(() => {
    void load();
    window.addEventListener(ESTIMATE_SAVED, load);
    return () => window.removeEventListener(ESTIMATE_SAVED, load);
  }, [load]);

  const setStatus = async (id: string, status: SavedEstimate['status']) => {
    const { error } = await supabase.from('scope_estimates').update({ status }).eq('id', id);
    if (error) toast.error(`Could not update the estimate: ${error.message}`);
    await load();
  };

  if (failed) return <p className="mt-4 text-sm text-red-700">Could not load the saved estimates.</p>;
  if (!rows.length) return null;
  const { approved, pending } = summarizeEstimates(rows, carrierRcv);

  return (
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
              {r.url && (
                <a href={r.url} target="_blank" rel="noopener noreferrer" className="font-medium text-blue-600 hover:underline">
                  Open
                </a>
              )}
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
      </p>
    </div>
  );
}
