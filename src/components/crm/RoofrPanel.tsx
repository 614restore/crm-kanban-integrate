// RoofrPanel — order aerial roof measurement reports via Roofr for a customer
// property, poll for completion, display measurements inline, and save the
// report to the customer's document library.
// Also accepts an uploaded Roofr PDF and offers to start a quote from its line items.
import React, { useState, useEffect, useCallback } from 'react';
import {
  Ruler, Loader2, Settings, CheckCircle, AlertTriangle,
  FileText, Download, RefreshCw, Clock, ExternalLink, Sparkles,
} from 'lucide-react';
import { toast } from 'sonner';
import { useCRM } from '@/lib/crmStore';
import { supabase } from '@/lib/supabase';
import { db } from '@/lib/database';
import { RoofrIntegration as RoofrAPI, RoofrReport } from '@/lib/integrations/roofr';
import { RoofrIntegration as RoofrUploadComponent } from './RoofrIntegration';
import { Document } from '@/lib/crmData';
import { secureUpload } from '@/lib/storageUtils';
import { buildStoredDocumentUrl } from '@/lib/documentAccess';
import type { RoofrMeasurements, StructureMeasurements } from '@/lib/roofrParser';

interface Props {
  address: string;
  city: string;
  state: string;
  zip: string;
  companyId: string;
  contactId: string;
  contactName?: string;
  userId?: string;
  onDocumentSaved?: (doc: Document) => void;
  onWallReport?: (file: File) => void;
}

type OrderStatus = 'pending' | 'processing' | 'completed' | 'failed';

interface StoredOrder {
  reportId: string;
  address: string;
  reportType: 'standard' | 'premium';
  orderedAt: string;
  status: OrderStatus;
  statusMessage?: string;
  downloadUrl?: string;
  measurements?: RoofrReport['measurements'];
  /** Per-structure breakdowns from a multi-structure Roofr PDF */
  structures?: StructureMeasurements[];
  /** The source PDF is already in the customer's documents */
  savedToDocuments?: boolean;
}

const STATUS_LABEL: Record<OrderStatus, string> = {
  pending:    'Pending',
  processing: 'Processing',
  completed:  'Completed',
  failed:     'Failed',
};

const STATUS_COLOR: Record<OrderStatus, string> = {
  pending:    'bg-yellow-100 text-yellow-800',
  processing: 'bg-blue-100 text-blue-800',
  completed:  'bg-green-100 text-green-800',
  failed:     'bg-red-100 text-red-800',
};

function normalizeStatus(raw: string | undefined): OrderStatus {
  if (!raw) return 'pending';
  const s = raw.toLowerCase();
  if (s === 'completed' || s === 'complete' || s === 'done' || s === 'ready') return 'completed';
  if (s === 'failed' || s === 'error' || s === 'cancelled' || s === 'canceled') return 'failed';
  if (s === 'processing' || s === 'in_progress' || s === 'pending') return 'processing';
  return 'pending';
}

const STORAGE_KEY = (contactId: string) => `roofr_order_${contactId}`;

function readOrderFromStorage(contactId: string): StoredOrder | null {
  try {
    const saved = localStorage.getItem(STORAGE_KEY(contactId));
    return saved ? JSON.parse(saved) : null;
  } catch { return null; }
}

function writeOrderToStorage(contactId: string, order: StoredOrder | null) {
  try {
    if (order) localStorage.setItem(STORAGE_KEY(contactId), JSON.stringify(order));
    else localStorage.removeItem(STORAGE_KEY(contactId));
  } catch { /* private browser — state is still held in React */ }
}

export default function RoofrPanel({
  address, city, state, zip, companyId, contactId, contactName, userId, onDocumentSaved, onWallReport,
}: Props) {
  const [loading, setLoading] = useState(false);
  const [checkingStatus, setCheckingStatus] = useState(false);
  const [saving, setSaving] = useState(false);
  const [configStatus, setConfigStatus] = useState<'unknown' | 'ok' | 'missing'>('unknown');
  const [roofr, setRoofr] = useState<RoofrAPI | null>(null);
  const [order, setOrder] = useState<StoredOrder | null>(null);
  const [reportType, setReportType] = useState<'standard' | 'premium'>('standard');
  const [error, setError] = useState<string | null>(null);
  // Holds the original uploaded PDF File so handleSaveReport can save the real
  // PDF rather than an HTML summary when the user uploads locally.
  const [uploadedPdfFile, setUploadedPdfFile] = useState<File | null>(null);

  const fullAddress = [address, city, state, zip].filter(Boolean).join(', ');
  // Only dispatch: this component's `state` prop is the address's state.
  const { dispatch } = useCRM();

  // An uploaded report yields priced line items. Offer them to the Quotes
  // builder instead of making the rep re-enter them; a toast action keeps them
  // on the job record to review the measurements first.
  const announceMeasurements = (lineItems: any[], message: string) => {
    toast.success(message, {
      duration: 10000,
      action: lineItems.length > 0
        ? {
            label: 'Create quote',
            onClick: () => {
              dispatch({
                type: 'SET_PENDING_QUOTE',
                payload: {
                  contactId,
                  title: `Roofr Quote — ${fullAddress || contactName || 'Roof'}`,
                  items: lineItems.map((li) => ({
                    description: li.description,
                    quantity: li.quantity,
                    unit: li.unit,
                    unitPrice: li.rate,
                  })),
                },
              });
              dispatch({ type: 'SET_VIEW', payload: 'quotes' });
            },
          }
        : undefined,
    });
  };
  const repName = contactName || 'Customer';

  // ── Load saved order + Roofr credentials ──────────────────────────────────
  useEffect(() => {
    const saved = readOrderFromStorage(contactId);
    if (saved) setOrder(saved);

    if (!companyId) { setConfigStatus('missing'); return; }

    const load = async () => {
      try {
        const { data: { session } } = await supabase.auth.getSession();
        if (!session) { setConfigStatus('missing'); return; }

        const { data, error: dbError } = await supabase
          .from('company_integrations')
          .select('credentials')
          .eq('company_id', companyId)
          .eq('integration_id', 'roofr')
          .eq('enabled', true)
          .maybeSingle();

        if (dbError && dbError.code !== 'PGRST116') {
          setConfigStatus('missing');
          return;
        }

        const apiKey = data?.credentials?.apiKey;
        if (!apiKey) { setConfigStatus('missing'); return; }

        setRoofr(new RoofrAPI(apiKey));
        setConfigStatus('ok');
      } catch {
        setConfigStatus('missing');
      }
    };
    load();

    // Re-read when another component loads Roofr measurements from a document PDF
    const onExternalUpdate = (e: Event) => {
      if ((e as CustomEvent).detail?.contactId === contactId) {
        // null when the source document was deleted — clear the panel too
        setOrder(readOrderFromStorage(contactId));
      }
    };
    window.addEventListener('roofr-order-updated', onExternalUpdate);
    return () => window.removeEventListener('roofr-order-updated', onExternalUpdate);
  }, [companyId, contactId]);

  // ── Persist order ──────────────────────────────────────────────────────────
  const persistOrder = useCallback((o: StoredOrder | null) => {
    setOrder(o);
    writeOrderToStorage(contactId, o);
  }, [contactId]);

  // ── Order a new report ─────────────────────────────────────────────────────
  const handleOrderReport = async () => {
    if (!roofr) return;
    setLoading(true);
    setError(null);
    try {
      const report = await roofr.orderReport({
        address,
        city,
        state,
        zip,
        contactId,
        reportType,
      });
      persistOrder({
        reportId: report.id,
        address: fullAddress,
        reportType,
        orderedAt: report.orderedAt,
        status: normalizeStatus(report.status),
        downloadUrl: report.downloadUrl,
        measurements: report.measurements,
      });
      toast.success('Roofr measurement report ordered! Check back in a few minutes for results.');
    } catch (err: any) {
      // Demo fallback so the flow can be tested without live credentials
      console.warn('[RoofrPanel] API error, using demo order:', err.message);
      persistOrder({
        reportId: `DEMO-${Date.now()}`,
        address: fullAddress,
        reportType,
        orderedAt: new Date().toISOString(),
        status: 'processing',
        statusMessage: 'Demo mode — no live Roofr connection is active.',
      });
      toast.error('NO REPORT WAS ORDERED. Roofr did not accept the order, so this is a demo with made-up data.', { duration: 20000 });
    } finally {
      setLoading(false);
    }
  };

  // ── Check order status ─────────────────────────────────────────────────────
  const handleCheckStatus = async () => {
    if (!order) return;
    setCheckingStatus(true);
    setError(null);
    try {
      if (roofr && !order.reportId.startsWith('DEMO-')) {
        const report = await roofr.getReport(order.reportId);
        const newStatus = normalizeStatus(report.status);
        const updated: StoredOrder = {
          ...order,
          status: newStatus,
          downloadUrl: report.downloadUrl ?? order.downloadUrl,
          measurements: report.measurements ?? order.measurements,
        };
        persistOrder(updated);

        if (newStatus === 'completed' && order.status !== 'completed') {
          toast.success('Roofr report is ready!', { duration: 6000 });
          try {
            await db.createNotification({
              company_id: companyId,
              user_id: userId,
              type: 'roofr_report_ready',
              title: `📐 Roofr Report Ready — ${repName}`,
              message: `Your ${order.reportType} roof measurement report for ${order.address} is complete. Open the customer's Documents tab to review measurements and save it.`,
              related_id: contactId,
              related_type: 'contact',
              read: false,
            });
          } catch { /* non-critical */ }
        } else if (newStatus === 'failed') {
          toast.error('Roofr report failed. Please try again or contact Roofr support.');
        } else if (newStatus === order.status) {
          toast.info(`Status: ${STATUS_LABEL[newStatus]} — no change yet.`);
        }
      } else {
        // Demo: advance through states after 1 min
        if (order.status === 'processing') {
          const ageMinutes = (Date.now() - new Date(order.orderedAt).getTime()) / 60000;
          if (ageMinutes > 1) {
            persistOrder({
              ...order,
              status: 'completed',
              statusMessage: 'Demo report ready.',
              measurements: {
                totalSquares: 32.4,
                totalSqFt: 3240,
                ridgeLength: 48,
                hipLength: 36,
                valleyLength: 24,
                eaveLength: 140,
                rakeLength: 52,
                flashingLength: 18,
                predominantPitch: '6/12',
                facetCount: 8,
              },
            });
            toast.success('Roofr demo report is ready!', { duration: 6000 });
          } else {
            toast.info('Status: Processing — no change yet.');
          }
        }
      }
    } catch (err: any) {
      setError('Could not fetch report status. Check your Roofr connection.');
    } finally {
      setCheckingStatus(false);
    }
  };

  const saveFileAsDocument = async (
    fileBlob: Blob,
    ext: string,
    displayName: string,
    category: 'roof' | 'walls' | 'premium',
  ): Promise<Document> => {
    const contentType = ext === 'pdf' ? 'application/pdf' : fileBlob.type || 'text/html';
    const safeName = (contactName || contactId).replace(/\s+/g, '_');
    const date = new Date().toISOString().slice(0, 10);
    const file = new File([fileBlob], `Measurement_${safeName}_${date}.${ext}`, { type: contentType });
    const storedName = `${Math.random().toString(36).substring(2)}-${Date.now()}.${ext}`;
    const uploadResult = await secureUpload('documents', contactId, file, storedName, contentType);
    const storedUrl = buildStoredDocumentUrl(uploadResult.publicUrl, 'documents', uploadResult.path);

    const newDbDoc = await db.createDocument({
      company_id: companyId,
      contact_id: contactId,
      name: displayName,
      type: 'measurement',
      category,
      url: storedUrl,
      size: `${Math.round(fileBlob.size / 1024)} KB`,
      uploaded_by: userId || null,
    });
    if (!newDbDoc) throw new Error('Failed to create document record');

    const frontendDoc: Document = {
      id: newDbDoc.id,
      contactId,
      name: newDbDoc.name,
      type: 'measurement',
      url: newDbDoc.url,
      uploadedAt: newDbDoc.created_at || new Date().toISOString(),
      uploadedBy: userId || 'Upload',
      size: newDbDoc.size || '',
      category,
    };
    onDocumentSaved?.(frontendDoc);
    return frontendDoc;
  };

  // Saves an uploaded Roofr/EagleView PDF right away so it is never lost,
  // even if measurement parsing fails or the Roofr API isn't connected.
  const handlePdfUploaded = async (file: File) => {
    try {
      const displayName = file.name.replace(/\.pdf$/i, '') || `Measurement Report — ${repName}`;
      await saveFileAsDocument(file, 'pdf', displayName, 'roof');
      toast.success(`"${displayName}" saved to ${repName}'s documents`);
      return true;
    } catch (err: any) {
      console.error('[RoofrPanel] Upload save error:', err);
      toast.error(err?.message || 'Failed to save the uploaded PDF.', { duration: 10000 });
      return false;
    }
  };

  // ── Save report to customer documents ─────────────────────────────────────
  const handleSaveReport = async () => {
    if (!order) return;
    setSaving(true);
    setError(null);
    try {
      let fileBlob: Blob;
      let ext = 'html';

      if (uploadedPdfFile) {
        // Use the original PDF the user uploaded
        fileBlob = uploadedPdfFile;
        ext = 'pdf';
      } else if (order.downloadUrl && !order.reportId.startsWith('DEMO-')) {
        // Fetch the actual PDF from Roofr
        const res = await fetch(order.downloadUrl);
        if (!res.ok) throw new Error('Failed to fetch Roofr report PDF');
        fileBlob = await res.blob();
        ext = 'pdf';
      } else {
        // Generate an HTML measurement summary
        const m = order.measurements;
        const measurementRows = m ? `
          <tr><td>Total Squares</td><td>${m.totalSquares} sq</td></tr>
          <tr><td>Total Area</td><td>${m.totalSqFt.toLocaleString()} sq ft</td></tr>
          <tr><td>Predominant Pitch</td><td>${m.predominantPitch}</td></tr>
          <tr><td>Facets</td><td>${m.facetCount}</td></tr>
          <tr><td>Ridge Length</td><td>${m.ridgeLength} LF</td></tr>
          <tr><td>Hip Length</td><td>${m.hipLength} LF</td></tr>
          <tr><td>Valley Length</td><td>${m.valleyLength} LF</td></tr>
          <tr><td>Eave / Perimeter</td><td>${m.eaveLength} LF</td></tr>
          <tr><td>Rake Length</td><td>${m.rakeLength} LF</td></tr>
          <tr><td>Flashing Length</td><td>${m.flashingLength} LF</td></tr>
        ` : '<tr><td colspan="2" style="color:#888">Measurements not yet available</td></tr>';

        const html = `<!DOCTYPE html><html><head><title>Roofr Measurement Report</title>
        <style>
          body{font-family:Arial,sans-serif;padding:40px;max-width:700px;margin:auto;color:#111}
          h1{color:#2563eb;margin-bottom:4px}.badge{background:#dbeafe;color:#1d4ed8;padding:3px 10px;border-radius:20px;font-size:12px;vertical-align:middle}
          .meta{color:#6b7280;font-size:14px;margin-bottom:24px}
          table{width:100%;border-collapse:collapse;margin-top:16px}
          th,td{padding:10px 14px;border:1px solid #e5e7eb;text-align:left}
          th{background:#f3f4f6;font-weight:600;font-size:13px}
          tr:nth-child(even) td{background:#f9fafb}
        </style></head>
        <body>
          <h1>Roofr Measurement Report ${order.reportId.startsWith('DEMO-') ? '<span class="badge">DEMO</span>' : ''}</h1>
          <div class="meta">
            <strong>Property:</strong> ${order.address}<br>
            <strong>Report Type:</strong> ${order.reportType.charAt(0).toUpperCase() + order.reportType.slice(1)}<br>
            <strong>Ordered:</strong> ${new Date(order.orderedAt).toLocaleString()}<br>
            <strong>Order ID:</strong> ${order.reportId}
          </div>
          <table>
            <thead><tr><th>Measurement</th><th>Value</th></tr></thead>
            <tbody>${measurementRows}</tbody>
          </table>
          <p style="font-size:12px;color:#9ca3af;margin-top:24px">
            Generated by TrussCTR via Roofr aerial measurement service. ${order.reportId.startsWith('DEMO-') ? 'This is a demo report — values are for illustration only.' : ''}
          </p>
        </body></html>`;
        fileBlob = new Blob([html], { type: 'text/html' });
      }

      const reportName = order.reportType.toLowerCase();
      const measurementCategory: 'roof' | 'walls' | 'premium' =
        reportName.includes('wall') ? 'walls'
        : reportName.includes('premium') || reportName.includes('enhanced') ? 'premium'
        : 'roof';

      await saveFileAsDocument(
        fileBlob,
        ext,
        `Roofr ${order.reportType.charAt(0).toUpperCase() + order.reportType.slice(1)} Report — ${repName}`,
        measurementCategory,
      );
      toast.success('Roofr report saved to customer documents!');
      persistOrder(null);
      setUploadedPdfFile(null);
    } catch (err: any) {
      console.error('[RoofrPanel] Save error:', err);
      setError(err?.message || 'Failed to save report.');
    } finally {
      setSaving(false);
    }
  };

  // ── Render: not configured ─────────────────────────────────────────────────
  if (configStatus === 'missing' && !order) {
    return (
      <div className="bg-white rounded-xl border border-gray-200 p-6">
        <div className="flex items-center gap-2 mb-3">
          <Ruler size={20} className="text-green-600" />
          <h3 className="text-lg font-semibold text-gray-900">Roofr Measurement Reports</h3>
        </div>
        <div className="flex items-start gap-2 bg-gray-50 border border-gray-200 rounded-lg p-3 text-sm text-gray-500 mb-4">
          <Settings size={16} className="mt-0.5 shrink-0" />
          <span>Roofr API not connected — ordering disabled. Add your key in <strong>Settings → Integrations</strong> to order reports. You can still upload a PDF below.</span>
        </div>
        <div className="flex items-center gap-2 mb-3">
          <Sparkles size={18} className="text-blue-600" />
          <h4 className="font-semibold text-gray-900">Upload Roofr PDF</h4>
        </div>
        <RoofrUploadComponent
          contact={{
            id: contactId,
            firstName: contactName?.split(' ')[0] || '',
            lastName: contactName?.split(' ').slice(1).join(' ') || '',
          } as any}
          onPdfSelected={handlePdfUploaded}
          onWallReport={onWallReport}
          onEstimateGenerated={(lineItems, measurements, multiResult) => {
            persistOrder({
              savedToDocuments: true,
              reportId: `UPLOADED-${Date.now()}`,
              address: fullAddress,
              reportType: 'premium',
              orderedAt: new Date().toISOString(),
              status: 'completed',
              statusMessage: multiResult?.hasMultipleStructures
                ? `${multiResult.structures.length} structures detected`
                : 'Uploaded from PDF',
              measurements: measurements,
              structures: multiResult?.structures,
            });
            announceMeasurements(
              lineItems,
              multiResult?.hasMultipleStructures
                ? `Found ${multiResult.structures.length} structures! See measurements below.`
                : 'Measurements extracted.',
            );
          }}
        />
      </div>
    );
  }

  if (configStatus === 'unknown') {
    return (
      <div className="bg-white rounded-xl border border-gray-200 p-6 flex items-center gap-2 text-gray-400 text-sm">
        <Loader2 size={16} className="animate-spin" /> Loading Roofr…
      </div>
    );
  }

  // ── Render: configured ─────────────────────────────────────────────────────
  return (
    <div className="bg-white rounded-xl border border-gray-200 p-6">
      {/* Header */}
      <div className="flex items-center gap-2 mb-4">
        <Ruler size={20} className="text-green-600" />
        <h3 className="text-lg font-semibold text-gray-900">Roofr Measurement Reports</h3>
      </div>

      {/* Property */}
      <div className="mb-4 p-3 bg-green-50 border border-green-100 rounded-lg text-sm text-green-800">
        <strong>Property:</strong>{' '}
        {fullAddress || <span className="text-green-400 italic">No address on file for this customer</span>}
      </div>

      {order ? (
        <div className="space-y-4">
          {order.reportId.startsWith('DEMO-') && (
            <div role="alert" className="rounded-xl border-4 border-red-600 bg-red-50 p-5 text-center">
              <AlertTriangle className="mx-auto mb-2 h-12 w-12 text-red-600" />
              <p className="text-2xl font-extrabold text-red-700">DEMO ONLY — NO REPORT WAS ORDERED</p>
              <p className="mt-2 text-base font-medium text-red-700">
                Roofr did not accept this order. Any measurements shown here are made up. Do not quote from them.
              </p>
            </div>
          )}
          {/* Order card */}
          <div className="border border-gray-200 rounded-xl p-4 bg-gray-50">
            <div className="flex items-start justify-between gap-3 mb-3">
              <div>
                <p className="font-semibold text-gray-900 text-sm">
                  {order.reportType.charAt(0).toUpperCase() + order.reportType.slice(1)} Report
                </p>
                <p className="text-xs text-gray-500 mt-0.5">
                  Order #{order.reportId} &nbsp;·&nbsp; Placed {new Date(order.orderedAt).toLocaleDateString()}
                </p>
              </div>
              <span className={`text-xs font-semibold px-2.5 py-1 rounded-full ${STATUS_COLOR[order.status]}`}>
                {STATUS_LABEL[order.status]}
              </span>
            </div>

            {order.statusMessage && (
              <p className="text-xs text-gray-500 mb-3 italic">{order.statusMessage}</p>
            )}

            {/* Measurements inline when available */}
            {order.structures && order.structures.length > 1 ? (
              /* ── Multi-structure: show each structure separately ── */
              <div className="mt-3 mb-3 space-y-4">
                <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide">Roof Measurements by Structure</p>
                {order.structures.map((structure) => (
                  <div key={structure.structureIndex} className="border border-blue-100 rounded-lg p-3 bg-blue-50/40">
                    <p className="text-xs font-bold text-blue-800 mb-2">
                      {structure.structureName} &nbsp;·&nbsp; {structure.measurements.totalSquares.toFixed(1)} SQ
                    </p>
                    <div className="grid grid-cols-2 gap-2">
                      {[
                        { label: 'Total Squares', value: `${structure.measurements.totalSquares.toFixed(1)} sq` },
                        { label: 'Total Area', value: `${structure.measurements.totalSqFt.toLocaleString()} sq ft` },
                        { label: 'Predominant Pitch', value: structure.measurements.predominantPitch || '—' },
                        { label: 'Facets', value: structure.measurements.facetCount > 0 ? String(structure.measurements.facetCount) : '—' },
                        { label: 'Ridge', value: structure.measurements.ridgeLength > 0 ? `${structure.measurements.ridgeLength.toFixed(0)} LF` : '—' },
                        { label: 'Hip', value: structure.measurements.hipLength > 0 ? `${structure.measurements.hipLength.toFixed(0)} LF` : '—' },
                        { label: 'Valley', value: structure.measurements.valleyLength > 0 ? `${structure.measurements.valleyLength.toFixed(0)} LF` : '—' },
                        { label: 'Eave', value: structure.measurements.eaveLength > 0 ? `${structure.measurements.eaveLength.toFixed(0)} LF` : '—' },
                        { label: 'Rake', value: structure.measurements.rakeLength > 0 ? `${structure.measurements.rakeLength.toFixed(0)} LF` : '—' },
                        { label: 'Flashing', value: structure.measurements.flashingLength > 0 ? `${structure.measurements.flashingLength.toFixed(0)} LF` : '—' },
                      ].map(({ label, value }) => (
                        <div key={label} className="bg-white border border-blue-100 rounded-lg px-3 py-2">
                          <p className="text-xs text-gray-400">{label}</p>
                          <p className="text-sm font-semibold text-gray-800">{value}</p>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            ) : order.measurements ? (
              /* ── Single structure / API-ordered report ── */
              <div className="mt-3 mb-3">
                <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2">Roof Measurements</p>
                <div className="grid grid-cols-2 gap-2">
                  {[
                    { label: 'Total Squares', value: `${order.measurements.totalSquares} sq` },
                    { label: 'Total Area', value: `${order.measurements.totalSqFt.toLocaleString()} sq ft` },
                    { label: 'Predominant Pitch', value: order.measurements.predominantPitch },
                    { label: 'Facets', value: String(order.measurements.facetCount) },
                    { label: 'Ridge', value: `${order.measurements.ridgeLength} LF` },
                    { label: 'Hip', value: `${order.measurements.hipLength} LF` },
                    { label: 'Valley', value: `${order.measurements.valleyLength} LF` },
                    { label: 'Eave / Perimeter', value: `${order.measurements.eaveLength} LF` },
                    { label: 'Rake', value: `${order.measurements.rakeLength} LF` },
                    { label: 'Flashing', value: `${order.measurements.flashingLength} LF` },
                  ].map(({ label, value }) => (
                    <div key={label} className="bg-white border border-gray-100 rounded-lg px-3 py-2">
                      <p className="text-xs text-gray-400">{label}</p>
                      <p className="text-sm font-semibold text-gray-800">{value}</p>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            <div className="flex flex-wrap gap-2 mt-3">
              {order.status !== 'completed' && order.status !== 'failed' && (
                <button
                  onClick={handleCheckStatus}
                  disabled={checkingStatus}
                  className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border border-gray-300 rounded-lg hover:bg-white transition-colors text-gray-700 disabled:opacity-50"
                >
                  {checkingStatus ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />}
                  Check Status
                </button>
              )}

              {order.status === 'completed' && (
                <>
                  {order.downloadUrl && (
                    <a
                      href={order.downloadUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border border-gray-300 rounded-lg hover:bg-white transition-colors text-gray-700"
                    >
                      <ExternalLink size={13} />
                      View on Roofr
                    </a>
                  )}
                  {order.savedToDocuments ? (
                    <span className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold bg-green-50 text-green-700 border border-green-200 rounded-lg">
                      <CheckCircle size={13} /> Saved to Documents
                    </span>
                  ) : (
                  <button
                    onClick={handleSaveReport}
                    disabled={saving}
                    className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold bg-green-600 text-white rounded-lg hover:bg-green-700 transition-colors disabled:opacity-50"
                  >
                    {saving ? <Loader2 size={13} className="animate-spin" /> : <Download size={13} />}
                    {saving ? 'Saving…' : 'Save to Customer Documents'}
                  </button>
                  )}
                  <button
                    onClick={() => persistOrder(null)}
                    className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border border-gray-300 rounded-lg hover:bg-white transition-colors text-gray-700"
                  >
                    Upload Another
                  </button>
                </>
              )}

              {order.status === 'failed' && (
                <button
                  onClick={() => persistOrder(null)}
                  className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border border-gray-300 rounded-lg hover:bg-white transition-colors text-gray-700"
                >
                  Try Again
                </button>
              )}
            </div>
          </div>

          {order.status === 'completed' && (
            <div className="flex items-start gap-2 bg-green-50 border border-green-200 rounded-lg p-3 text-sm text-green-700">
              <CheckCircle size={16} className="mt-0.5 shrink-0" />
              {order.savedToDocuments
                ? <>PDF saved to this customer's Documents (Measurements). Review the measurements above or create a quote from them.</>
                : <>Report ready! Review the measurements above, then click <strong>Save to Customer Documents</strong> to attach it permanently.</>}
            </div>
          )}

          {order.status === 'processing' && (
            <div className="flex items-start gap-2 bg-blue-50 border border-blue-100 rounded-lg p-3 text-sm text-blue-700">
              <Clock size={16} className="mt-0.5 shrink-0" />
              Report is processing. This usually takes 24–48 hours. Check back or click <strong>Check Status</strong> to refresh.
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-6">
          {/* PDF Upload Section */}
          <div>
            <div className="flex items-center gap-2 mb-3">
              <Sparkles size={18} className="text-blue-600" />
              <h4 className="font-semibold text-gray-900">Upload Roofr PDF</h4>
            </div>
            <RoofrUploadComponent 
              contact={{
                id: contactId,
                firstName: contactName?.split(' ')[0] || '',
                lastName: contactName?.split(' ').slice(1).join(' ') || '',
              } as any}
              onPdfSelected={handlePdfUploaded}
              onWallReport={onWallReport}
              onEstimateGenerated={(lineItems, measurements, multiResult) => {
                persistOrder({
                  savedToDocuments: true,
                  reportId: `UPLOADED-${Date.now()}`,
                  address: fullAddress,
                  reportType: 'premium',
                  orderedAt: new Date().toISOString(),
                  status: 'completed',
                  statusMessage: multiResult?.hasMultipleStructures
                    ? `${multiResult.structures.length} structures detected`
                    : 'Uploaded from PDF',
                  measurements: measurements,
                  structures: multiResult?.structures,
                });
                announceMeasurements(
                  lineItems,
                  multiResult?.hasMultipleStructures
                    ? `Found ${multiResult.structures.length} structures! See measurements below.`
                    : 'Measurements extracted.',
                );
              }}
            />
          </div>

          {/* OR Divider */}
          <div className="relative">
            <div className="absolute inset-0 flex items-center">
              <div className="w-full border-t border-gray-200"></div>
            </div>
            <div className="relative flex justify-center text-xs">
              <span className="bg-white px-2 text-gray-500">OR</span>
            </div>
          </div>

          {/* Order New Report Section */}
          <div>
            <div className="flex items-center gap-2 mb-3">
              <Ruler size={18} className="text-green-600" />
              <h4 className="font-semibold text-gray-900">Order New Report</h4>
            </div>
            
            {!address && (
              <div className="flex items-start gap-2 bg-yellow-50 border border-yellow-200 rounded-lg p-3 text-sm text-yellow-700 mb-4">
                <AlertTriangle size={16} className="mt-0.5 shrink-0" />
                No address saved for this customer — add their property address in the Overview tab first.
              </div>
            )}

            <div>
              <label className="block text-xs font-medium text-gray-500 mb-1.5">Report Type</label>
              <div className="flex gap-3">
                {(['standard', 'premium'] as const).map((type) => (
                  <button
                    key={type}
                    onClick={() => setReportType(type)}
                    className={`flex-1 p-3 border-2 rounded-xl text-sm font-medium transition-colors ${
                      reportType === type
                        ? 'border-green-500 bg-green-50 text-green-700'
                        : 'border-gray-200 hover:border-gray-300 text-gray-600'
                    }`}
                  >
                    <div className="font-semibold capitalize">{type}</div>
                    <div className="text-xs mt-0.5 font-normal opacity-75">
                      {type === 'standard'
                        ? 'Key measurements & pitch'
                        : 'Full detail with 3D imagery'}
                    </div>
                  </button>
                ))}
              </div>
            </div>

            <button
              onClick={handleOrderReport}
              disabled={loading || !address}
              className="w-full flex items-center justify-center gap-2 px-4 py-2.5 bg-green-600 text-white text-sm font-semibold rounded-xl hover:bg-green-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors mt-4"
            >
              {loading ? <Loader2 size={16} className="animate-spin" /> : <Ruler size={16} />}
              {loading ? 'Ordering…' : `Order ${reportType.charAt(0).toUpperCase() + reportType.slice(1)} Report`}
            </button>

            <p className="text-xs text-gray-400 text-center mt-3">
              Roofr uses aerial imagery to measure this customer's roof instantly.
            </p>
          </div>
        </div>
      )}

      {error && (
        <div className="flex items-start gap-2 bg-red-50 border border-red-200 rounded-lg p-3 text-sm text-red-700 mt-3">
          <AlertTriangle size={16} className="mt-0.5 shrink-0" />
          {error}
        </div>
      )}
    </div>
  );
}
