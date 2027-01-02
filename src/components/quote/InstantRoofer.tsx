import { useCallback, useEffect, useState } from 'react';
import { MapContainer, TileLayer, CircleMarker, useMapEvents } from 'react-leaflet';
import 'leaflet/dist/leaflet.css';
import { toast } from 'sonner';
import { supabase } from '@/lib/supabase';
import { geocodeAddress } from '@/lib/geocode';

interface Status {
  configured: boolean;
  keyLast4: string | null;
  canManage: boolean;
  webhook: { url: string; token: string } | null;
}

export interface InstantRooferValues {
  squares: number;
  waste: number | null;
  eaves: number | null;
  rakes: number | null;
  ridge: number | null;
  hips: number | null;
  valleys: number | null;
}

const call = async (body: Record<string, unknown>): Promise<any> => {
  const { data, error } = await supabase.functions.invoke('instant-roofer', { body });
  if (!error) return data;
  // The function's own message is in the response body, not on the error.
  const detail = await (error as any).context?.json?.().catch(() => null);
  throw new Error(detail?.error || 'Instant Roofer is not available yet.');
};

const useStatus = (companyId: string) => {
  const [status, setStatus] = useState<Status | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!companyId) return;
    call({ action: 'status', companyId }).then(setStatus).catch((e) => setError(e.message));
  }, [companyId]);
  return { status, setStatus, error };
};

/** Settings → Integrations: the company's own Instant Roofer key. */
export function InstantRooferKeyCard({ companyId }: { companyId: string }) {
  const { status, setStatus, error } = useStatus(companyId);
  const [apiKey, setApiKey] = useState('');
  const [busy, setBusy] = useState(false);

  const change = async (action: 'save_key' | 'remove_key') => {
    if (action === 'remove_key' && !window.confirm('Remove the Instant Roofer key for your company?')) return;
    setBusy(true);
    try {
      setStatus(await call({ action, companyId, apiKey }));
      setApiKey('');
      toast.success(action === 'save_key' ? 'Instant Roofer key saved' : 'Instant Roofer key removed');
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="bg-white rounded-xl border border-gray-200 p-6 space-y-3">
      <div>
        <h4 className="text-lg font-semibold text-gray-900">Instant Roofer</h4>
        <p className="text-sm text-gray-500">
          Roof measurements from the quote builder. Your company uses its own API key, and Instant Roofer bills
          your company directly: $1.50 per instant report, $10 per certified report.{' '}
          <a href="https://api-dashboard.instantroofer.com/signup" target="_blank" rel="noreferrer" className="text-blue-600 underline">Get a key</a>
        </p>
      </div>
      {error && <p className="text-sm text-red-600">{error}</p>}
      {status && !status.canManage && (
        <p className="text-sm text-gray-600">{status.configured ? 'A key is set up.' : 'An owner or admin needs to add the key.'}</p>
      )}
      {status?.canManage && (
        <>
          {status.configured && <p className="text-sm text-green-700">Key saved, ending in {status.keyLast4}.</p>}
          <div className="flex flex-wrap gap-2">
            <input
              type="password"
              autoComplete="off"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder={status.configured ? 'Paste a new key to replace it' : 'Paste your API key'}
              className="flex-1 min-w-[220px] border border-gray-300 rounded-lg px-3 py-2 text-sm"
            />
            <button type="button" disabled={busy || !apiKey.trim()} onClick={() => change('save_key')} className="px-4 py-2 rounded-lg bg-blue-600 text-white text-sm font-medium disabled:opacity-50">Save</button>
            {status.configured && (
              <button type="button" disabled={busy} onClick={() => change('remove_key')} className="px-4 py-2 rounded-lg border border-gray-300 text-sm">Remove</button>
            )}
          </div>
          {status.webhook && (
            <div className="rounded-lg bg-gray-50 border border-gray-200 p-3 text-xs text-gray-600 space-y-1">
              <p className="font-semibold text-gray-700">For certified reports, add this webhook (PDF format) in your Instant Roofer dashboard:</p>
              <p className="break-all">URL: <code>{status.webhook.url}</code></p>
              <p className="break-all">Authorization bearer token: <code>{status.webhook.token}</code></p>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function PinPicker({ position, onPick }: { position: [number, number]; onPick: (p: [number, number]) => void }) {
  useMapEvents({ click: (e) => onPick([e.latlng.lat, e.latlng.lng]) });
  return <CircleMarker center={position} radius={8} pathOptions={{ color: '#fff', weight: 3, fillColor: '#ef4444', fillOpacity: 1 }} />;
}

interface PanelProps {
  companyId: string;
  quoteId: string | null;
  customerId: string | null;
  customerName: string;
  companyName: string;
  address: string;
  onApply: (values: InstantRooferValues) => void;
}

/** Quote builder: pick the roof on a satellite map, then pull an instant or certified report. */
export function InstantRooferPanel({ companyId, quoteId, customerId, customerName, companyName, address, onApply }: PanelProps) {
  const { status, error } = useStatus(companyId);
  const [position, setPosition] = useState<[number, number] | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ measurements: any; confidence: string | null } | null>(null);
  const [reports, setReports] = useState<any[]>([]);

  const loadReports = useCallback(async () => {
    if (!customerId) return;
    const { data } = await supabase
      .from('roof_measurement_reports')
      .select('id, report_type, status, report_url, measurements, failure_reason, created_at')
      .eq('customer_id', customerId)
      .order('created_at', { ascending: false })
      .limit(5);
    setReports(data ?? []);
  }, [customerId]);
  useEffect(() => { if (status?.configured) void loadReports(); }, [status?.configured, loadReports]);

  if (error || !status) return null;
  if (!status.configured) {
    return (
      <div className="border-t border-gray-100 px-3 py-2 text-xs text-gray-500">
        Instant Roofer measurements: {status.canManage ? 'add your company API key' : 'ask an owner or admin to add the company API key'} under Settings → Integrations.
      </div>
    );
  }

  const locate = async () => {
    if (!address.trim()) { toast.error('Add the property address to the customer first.'); return; }
    setBusy(true);
    const found = await geocodeAddress(address);
    setBusy(false);
    if (!found) { toast.error('Could not find that address on the map.'); return; }
    setResult(null);
    setPosition([found.lat, found.lon]);
  };

  const pull = async (reportType: 'instant' | 'human') => {
    if (!position) return;
    const price = reportType === 'instant' ? '$1.50' : '$10';
    if (!window.confirm(`Order a ${reportType === 'instant' ? 'instant' : 'certified'} report for the roof under the red pin? Instant Roofer will bill your company ${price}.`)) return;
    setBusy(true);
    try {
      const data = await call({
        action: 'measure', companyId, quoteId, customerId, customerName, contractorName: companyName,
        address, reportType, latitude: position[0], longitude: position[1],
      });
      if (reportType === 'instant') setResult(data);
      else toast.success('Certified report ordered. It usually takes a few hours and will appear here.');
      void loadReports();
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setBusy(false);
    }
  };

  const apply = (m: any) => {
    const squares = m?.sqft?.measured ? m.sqft.measured / 100 : Number(m?.squares ?? 0);
    const edge = (name: string) => (m?.edges?.[name]?.lengthFt != null ? Math.round(m.edges[name].lengthFt) : null);
    onApply({
      squares: Math.round(squares * 10) / 10,
      waste: m?.wasteCalculation?.recommendedPercent ?? m?.wastePercent ?? null,
      eaves: edge('eaves'), rakes: edge('rakes'), ridge: edge('ridges'), hips: edge('hips'), valleys: edge('valleys'),
    });
  };

  return (
    <div className="border-t border-gray-100 px-3 py-3 space-y-2">
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm font-semibold text-gray-900">Instant Roofer</p>
        <button type="button" onClick={locate} disabled={busy} className="px-3 py-1.5 rounded-lg border border-gray-300 text-xs font-medium disabled:opacity-50">
          {position ? 'Re-center on address' : 'Find roof on map'}
        </button>
      </div>
      {position && (
        <>
          <p className="text-xs text-gray-500">Click the middle of the roof to move the pin, then order the report.</p>
          <MapContainer key={address} center={position} zoom={19} maxZoom={21} style={{ height: 280 }} className="rounded-lg z-0">
            <TileLayer
              url="https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"
              attribution="Imagery © Esri"
              maxNativeZoom={19}
              maxZoom={21}
            />
            <PinPicker position={position} onPick={setPosition} />
          </MapContainer>
          <div className="flex gap-2">
            <button type="button" disabled={busy} onClick={() => pull('instant')} className="flex-1 px-3 py-2 rounded-lg bg-blue-600 text-white text-xs font-semibold disabled:opacity-50">
              {busy ? 'Working…' : 'Instant report — $1.50'}
            </button>
            <button type="button" disabled={busy} onClick={() => pull('human')} className="flex-1 px-3 py-2 rounded-lg border border-blue-600 text-blue-700 text-xs font-semibold disabled:opacity-50">
              Certified report — $10
            </button>
          </div>
        </>
      )}
      {result?.measurements && (
        <div className="rounded-lg bg-blue-50 border border-blue-200 p-3 text-xs text-gray-700 space-y-2">
          <p>
            <strong>{result.measurements.squares} squares</strong> · pitch {result.measurements.pitch ?? 'n/a'} · {result.measurements.facets ?? 'n/a'} facets
            {result.confidence ? ` · ${result.confidence} confidence` : ''}
          </p>
          <button type="button" onClick={() => apply(result.measurements)} className="px-3 py-1.5 rounded-lg bg-blue-600 text-white font-semibold">Use these measurements</button>
        </div>
      )}
      {reports.length > 0 && (
        <ul className="text-xs text-gray-600 space-y-1">
          {reports.map((r) => (
            <li key={r.id} className="flex flex-wrap items-center gap-2">
              <span>{new Date(r.created_at).toLocaleDateString()} · {r.report_type === 'human' ? 'Certified' : 'Instant'} · {r.status}</span>
              {r.measurements && <button type="button" onClick={() => apply(r.measurements)} className="text-blue-600 underline">Use</button>}
              {r.report_url && <a href={r.report_url} target="_blank" rel="noreferrer" className="text-blue-600 underline">Open report</a>}
              {r.failure_reason && <span className="text-red-600">{r.failure_reason}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
