// Copied from QuoteMGR (quotes-customize-manage/src/components/WorkOrderPanel.tsx)
// so a signed quote becomes a work order the same way in both apps.
import React, { useState, useEffect } from 'react';
import { X, ClipboardList, Building2, Check } from 'lucide-react';
import { supabase } from '@/lib/supabase';
import { toast } from 'sonner';
import jsPDF from 'jspdf';
import { foldDocumentText } from '@/lib/pdfGenerator';
import autoTable from 'jspdf-autotable';
import type { RoofrStructureSummary } from '@/lib/roofrReport';
import { isMaterial, type ScopeLine } from '@/lib/scopeBuilder/saved';
import { db } from '@/lib/database';
import { buildStoredDocumentUrl } from '@/lib/documentAccess';
import { formatFileSize } from '@/lib/storage';
import { secureUpload } from '@/lib/storageUtils';

interface Props {
    /** A work order is made from a signed quote, or from a saved scope. */
    quoteId?: string;
    quoteNumber?: string;
    scope?: { title: string; total: number; lines: ScopeLine[] };
    companyId: string;
    customerId?: string;
    customerName: string;
    customerAddress: string;
    projectDescription: string;
    signedTier?: 'good' | 'better' | 'best';
    company: {
        name: string;
        phone?: string;
        email?: string;
        license_number?: string;
    };
    onClose: () => void;
    onSaved: () => void;
}

const WorkOrderPanel: React.FC<Props> = ({
    quoteId, quoteNumber, companyId, customerId,
    customerName, customerAddress, projectDescription,
    signedTier, company, onClose, onSaved, scope,
}) => {
    const [selectedTier, setSelectedTier] = useState<'good' | 'better' | 'best'>(signedTier ?? 'good');
    const [scheduledDate, setScheduledDate] = useState('');
    const [crewNotes, setCrewNotes] = useState('');
    const [workOrderNumber, setWorkOrderNumber] = useState('');
    const [lineItems, setLineItems] = useState<any[]>([]);
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [makeMaterials, setMakeMaterials] = useState(true);
    const [makeProject, setMakeProject] = useState(true);
    const [leftOff, setLeftOff] = useState<string[]>([]);
    const [quoteTotals, setQuoteTotals] = useState<any>(null);
    const [removed, setRemoved] = useState<string[]>([]);
    const [added, setAdded] = useState<any[]>([]);
    const [newLine, setNewLine] = useState({ item_name: '', quantity: '1', unit: 'EA', unit_price: '' });
    const [structures, setStructures] = useState<RoofrStructureSummary[]>([]);
    const [selectedStructureIdx, setSelectedStructureIdx] = useState<number | null>(null); // null = all

    useEffect(() => {
        loadData();
    }, []);

    const loadData = async () => {
        setLoading(true);
        const [{ data: items }, { data: num }, { data: quoteRow }] = await Promise.all([
            scope
                ? Promise.resolve({
                    data: scope.lines.map((l, i) => ({
                        id: String(i), item_name: l.description, category: l.section, quantity: l.qty, unit: l.unit,
                        unit_price: l.price ?? 0, tax: l.tax ?? 0,
                    })),
                })
                : supabase.from('quote_line_items').select('*').eq('quote_id', quoteId).order('sort_order'),
            supabase.rpc('get_next_work_order_number', { p_company_id: companyId }),
            scope
                ? Promise.resolve({ data: null })
                : supabase.from('quotes').select('measurement_data, measurement_provider, good_total, better_total, best_total, use_manual_totals, manual_good_total, manual_better_total, manual_best_total').eq('id', quoteId).single(),
        ]);
        if (items) setLineItems(items);
        if (num) {
            setWorkOrderNumber(num);
        } else {
            // The shared backend has no get_next_work_order_number(), so the RPC
            // returns nothing. Number it the way quotes are numbered instead.
            const { count } = await supabase
                .from('work_orders')
                .select('id', { count: 'exact', head: true })
                .eq('company_id', companyId);
            setWorkOrderNumber(`WO-${new Date().getFullYear()}-${String((count || 0) + 1).padStart(3, '0')}`);
        }
        setQuoteTotals(quoteRow);
        if (quoteRow?.measurement_data) {
            const data = quoteRow.measurement_data as any;
            const structureList: RoofrStructureSummary[] = Array.isArray(data.structures)
                ? data.structures.filter((s: any) => s.totalRoofAreaSqft > 0)
                : [];
            setStructures(structureList);
            if (structureList.length > 1) setSelectedStructureIdx(0);
        }
        setLoading(false);
    };

    const tierLabel = { good: 'Good', better: 'Better', best: 'Best' };

    const isDividerItem = (item: any) =>
        item.quantity === 0 && item.unit === '' && item.description === '';

    const visibleItems = (() => {
        if (selectedStructureIdx === null || structures.length <= 1) return lineItems;

        const targetLabel = `Structure ${structures[selectedStructureIdx].structureNumber}`;
        const hasDividers = lineItems.some(isDividerItem);
        if (!hasDividers) return lineItems;

        const startIdx = lineItems.findIndex(
            (item) => isDividerItem(item) && item.item_name === targetLabel,
        );
        if (startIdx === -1) return lineItems;

        const endIdx = lineItems.findIndex(
            (item, i) => i > startIdx && isDividerItem(item),
        );
        return lineItems.slice(startIdx + 1, endIdx === -1 ? undefined : endIdx);
    })();

    const selectedStructure = selectedStructureIdx !== null ? structures[selectedStructureIdx] : null;

    // What goes on the documents: the source's lines, less those removed, plus those added.
    const jobItems = [...visibleItems.filter((item) => !isDividerItem(item)), ...added].filter(
        (item) => !removed.includes(String(item.id)),
    );

    const addLine = () => {
        const item_name = newLine.item_name.trim();
        const quantity = Number(newLine.quantity);
        if (!item_name || !(quantity > 0)) return toast.error('Give the line a description and a quantity.');
        const unit_price = Number(newLine.unit_price) || 0;
        setAdded((items) => [...items, { id: `added-${Date.now()}`, item_name, quantity, unit: newLine.unit.trim(), unit_price }]);
        setNewLine({ item_name: '', quantity: '1', unit: 'EA', unit_price: '' });
    };

    const buildPDF = () => {
        const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'letter' });
        foldDocumentText(doc);
        const pageW = doc.internal.pageSize.getWidth();

        // Header bar
        doc.setFillColor(30, 58, 95);
        doc.rect(0, 0, pageW, 32, 'F');
        doc.setTextColor(255, 255, 255);
        doc.setFontSize(18);
        doc.setFont('helvetica', 'bold');
        doc.text('WORK ORDER', pageW - 15, 14, { align: 'right' });
        doc.setFontSize(9);
        doc.setFont('helvetica', 'normal');
        doc.text(company.name, 15, 12);
        if (company.phone) doc.text(company.phone, 15, 18);
        if (company.license_number) doc.text('Lic: ' + company.license_number, 15, 24);

        // Meta
        doc.setTextColor(30, 58, 95);
        doc.setFontSize(9);
        let y = 42;
        const leftX = 15;
        const rightX = pageW / 2 + 5;

        // Left column
        doc.setFont('helvetica', 'bold'); doc.text('Work Order #', leftX, y); doc.setFont('helvetica', 'normal'); doc.text(workOrderNumber, leftX + 28, y);
        if (!scope) {
            y += 6; doc.setFont('helvetica', 'bold'); doc.text('Quote Ref', leftX, y); doc.setFont('helvetica', 'normal'); doc.text(quoteNumber ?? '', leftX + 28, y);
            y += 6; doc.setFont('helvetica', 'bold'); doc.text('Tier', leftX, y); doc.setFont('helvetica', 'normal'); doc.text(tierLabel[selectedTier], leftX + 28, y);
        }

        // Right column
        y = 42;
        doc.setFont('helvetica', 'bold'); doc.text('Scheduled', rightX, y); doc.setFont('helvetica', 'normal'); doc.text(scheduledDate || 'TBD', rightX + 28, y);
        y += 6; doc.setFont('helvetica', 'bold'); doc.text('Customer', rightX, y); doc.setFont('helvetica', 'normal'); doc.text(customerName, rightX + 28, y);
        y += 6; doc.setFont('helvetica', 'bold'); doc.text('Address', rightX, y); doc.setFont('helvetica', 'normal'); doc.text(customerAddress || 'See quote', rightX + 28, y);
        if (selectedStructure) {
            y += 6;
            const buildingLabel = `Structure ${selectedStructure.structureNumber} — ${selectedStructure.totalRoofAreaSqft.toLocaleString()} sqft`;
            doc.setFont('helvetica', 'bold'); doc.text('Building', rightX, y); doc.setFont('helvetica', 'normal'); doc.text(buildingLabel, rightX + 28, y);
        }

        // Project description
        y = 72;
        if (projectDescription) {
            doc.setFontSize(8);
            const descLines = doc.splitTextToSize(projectDescription, pageW - 40);
            const boxH = 10 + descLines.length * 4.8 + 4;
            doc.setFillColor(248, 250, 252);
            doc.roundedRect(15, y, pageW - 30, boxH, 2, 2, 'F');
            doc.setFont('helvetica', 'bold');
            doc.setTextColor(30, 58, 95);
            doc.text('Project Scope:', 18, y + 6);
            doc.setFont('helvetica', 'normal');
            doc.setTextColor(60, 60, 60);
            doc.text(descLines, 18, y + 12);
            y += boxH + 4;
        }

        // Materials / scope table (NO prices shown)
        autoTable(doc, {
            startY: y + 4,
            head: [['#', 'Item / Material', 'Category', 'Qty', 'Unit', 'Done']],
            body: jobItems.map((item, i) => [
                (i + 1).toString(),
                item.item_name + (item.description ? `\n${item.description}` : ''),
                item.category || '',
                item.quantity?.toString() || '1',
                item.unit || '',
                '',
            ]),
            headStyles: { fillColor: [30, 58, 95], textColor: 255, fontStyle: 'bold', fontSize: 8 },
            bodyStyles: { fontSize: 8 },
            columnStyles: {
                0: { cellWidth: 8, halign: 'center' },
                1: { cellWidth: 'auto' },
                2: { cellWidth: 30 },
                3: { cellWidth: 14, halign: 'center' },
                4: { cellWidth: 14, halign: 'center' },
                5: { cellWidth: 12, halign: 'center' },
            },
            theme: 'striped',
            alternateRowStyles: { fillColor: [248, 250, 252] },
        });

        const finalY = (doc as any).lastAutoTable.finalY + 8;

        // Crew notes
        if (crewNotes) {
            doc.setFillColor(255, 251, 235);
            doc.rect(15, finalY, pageW - 30, 20, 'F');
            doc.setFont('helvetica', 'bold');
            doc.setFontSize(8);
            doc.setTextColor(30, 58, 95);
            doc.text('Crew Notes:', 18, finalY + 5);
            doc.setFont('helvetica', 'normal');
            doc.setTextColor(60, 60, 60);
            doc.text(crewNotes, 18, finalY + 10, { maxWidth: pageW - 36 });
        }

        // Signature lines at bottom
        const sigY = doc.internal.pageSize.getHeight() - 30;
        doc.setDrawColor(200, 200, 200);
        doc.line(15, sigY, 80, sigY);
        doc.line(pageW / 2 + 10, sigY, pageW - 15, sigY);
        doc.setFontSize(7);
        doc.setTextColor(120, 120, 120);
        doc.text('Crew Lead Signature / Date', 15, sigY + 4);
        doc.text('Customer Signature / Date', pageW / 2 + 10, sigY + 4);

        return doc;
    };

    // jsPDF types output('bloburl') as URL here; String() handles that and a plain string alike.
    const previewPDF = () => {
        const doc = buildPDF();
        const fileName = `WorkOrder-${workOrderNumber}-${customerName.replace(/\s+/g, '-')}.pdf`;
        const isMobile = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent) || ('ontouchstart' in window && navigator.maxTouchPoints > 0);
        if (isMobile) { doc.save(fileName); } else { window.open(String(doc.output('bloburl')), '_blank'); }
    };

    const downloadPDF = () => {
        buildPDF().save(`WorkOrder-${workOrderNumber}-${customerName.replace(/\s+/g, '-')}.pdf`);
    };

    // The wall and its waste are ordered as one quantity of siding, in squares.
    const sidingInSquares = (items: any[]) => {
        const siding = items.filter((i) => i.unit === 'SF' && /^(Remove and replace siding|Siding, install)/.test(i.item_name || ''));
        if (!siding.length) return items;
        const squares = siding.reduce((sum, i) => sum + Number(i.quantity ?? 0), 0) / 100;
        const value = siding.reduce((sum, i) => sum + Number(i.quantity ?? 0) * Number(i.unit_price ?? 0), 0);
        const one = {
            ...siding[0], item_name: 'Siding, including waste', quantity: Math.round(squares * 100) / 100, unit: 'SQ',
            unit_price: squares ? value / squares : 0,
            tax: siding.reduce((sum, i) => sum + Number(i.tax ?? 0), 0),
        };
        return items.filter((i) => i === siding[0] || !siding.includes(i)).map((i) => (i === siding[0] ? one : i));
    };
    const materialItems = sidingInSquares(jobItems.filter(
        (item) => !item.is_labor && item.quantity !== 0 && isMaterial(item.item_name || ''),
    ));
    const orderItems = materialItems.filter((item) => !leftOff.includes(String(item.id)));

    // The material order is priced from the estimate's own lines.
    const round2 = (n: number) => Math.round(n * 100) / 100;
    const money = (n: number) => n.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
    const lineTotal = (item: any) => round2(Number(item.quantity ?? 1) * Number(item.unit_price ?? 0));
    const orderSubtotal = round2(orderItems.reduce((sum, item) => sum + lineTotal(item), 0));
    const orderTax = round2(orderItems.reduce((sum, item) => sum + Number(item.tax ?? 0), 0));

    const jobTotal = () => {
        if (scope) return scope.total;
        const manual = quoteTotals?.use_manual_totals ? quoteTotals[`manual_${selectedTier}_total`] : null;
        return Number(manual ?? quoteTotals?.[`${selectedTier}_total`] ?? 0);
    };

    const buildMaterialPDF = () => {
        const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'letter' });
        foldDocumentText(doc);
        doc.setFontSize(16);
        doc.text('MATERIAL ORDER', 15, 18);
        doc.setFontSize(9);
        doc.text([company.name, company.phone || ''], 15, 26);
        doc.text([`Job: ${customerName}`, `Deliver to: ${customerAddress}`, `Reference: ${workOrderNumber}`, 'Supplier:'], 15, 40);
        autoTable(doc, {
            startY: 60,
            head: [['#', 'Material', 'Qty', 'Unit', ...(orderSubtotal ? ['Scope price', 'Total'] : [])]],
            body: orderItems.map((item, i) => [
                String(i + 1), item.item_name, String(item.quantity ?? 1), item.unit || '',
                ...(orderSubtotal ? (item.unit_price ? [money(Number(item.unit_price)), money(lineTotal(item))] : ['', '']) : []),
            ]),
            foot: orderSubtotal
                ? [['', 'Subtotal', '', '', '', money(orderSubtotal)], ['', 'Tax', '', '', '', money(orderTax)], ['', 'Total', '', '', '', money(round2(orderSubtotal + orderTax))]]
                : undefined,
            showFoot: 'lastPage',
            headStyles: { fillColor: [30, 58, 95], textColor: 255, fontSize: 8 },
            bodyStyles: { fontSize: 8 },
        });
        return doc;
    };

    // Returns the project's id. Updates the one already made for this job rather than adding another.
    const saveProject = async () => {
        const name = `${customerName} - ${scope ? scope.title : `Quote ${quoteNumber}`}`;
        const { data: existing, error: findError } = await supabase
            .from('projects')
            .select('id, name, status, auto_from_scope')
            .eq('company_id', companyId)
            .or(`contact_id.eq.${customerId},customer_id.eq.${customerId}`);
        if (findError) throw findError;
        const match = existing?.find((p) => p.name === name) ?? existing?.find((p) => p.auto_from_scope && p.status === 'planning');
        const fields = {
            name,
            value: jobTotal(),
            estimated_budget: jobTotal(),
            description: jobItems.map((i) => `${i.quantity ?? 1} ${i.unit || ''}  ${i.item_name}`).join('\n'),
            // The chosen estimate now sets these, not the claim totals.
            auto_from_scope: false,
        };
        const { data, error } = match
            ? await supabase.from('projects').update(fields).eq('id', match.id).select('id').single()
            : await supabase.from('projects').insert({
                ...fields,
                company_id: companyId,
                customer_id: customerId!,
                contact_id: customerId!,
                status: 'planning',
                project_number: `PRJ-${Date.now()}`,
                address: customerAddress,
            }).select('id').single();
        if (error) throw error;
        return data.id as string;
    };

    // Work orders and material orders are kept in the customer's Documents.
    const saveToDocuments = async (pdf: jsPDF, label: string) => {
        try {
            const blob = pdf.output('blob');
            const name = `${label} - ${customerName}.pdf`;
            const upload = await secureUpload('documents', customerId!, blob, `order-${Date.now()}.pdf`, 'application/pdf');
            const created = await db.createDocument({
                company_id: companyId,
                contact_id: customerId!,
                name,
                type: 'other',
                url: buildStoredDocumentUrl(upload.publicUrl, 'documents', upload.path),
                size: formatFileSize(blob.size),
            });
            if (!created) throw new Error('its record was not saved');
        } catch (err: any) {
            toast.error(`${label} could not be saved to Documents: ${err.message}`);
        }
    };

    // Listed on the Material Orders page, where a supplier and prices are added.
    const saveMaterialOrder = async (projectId: string | null) => {
        const { error } = await supabase.from('material_orders').insert({
            company_id: companyId,
            contact_id: customerId,
            job_id: projectId,
            quote_id: quoteId ?? null,
            order_number: `MO-${workOrderNumber.replace(/^WO-/, '')}`,
            status: 'pending',
            order_date: new Date().toLocaleDateString('en-CA'),
            items: orderItems.map((item) => ({
                id: String(item.id), description: item.item_name, quantity: Number(item.quantity ?? 1),
                unit: item.unit || '', unitPrice: Number(item.unit_price ?? 0), total: lineTotal(item),
            })),
            subtotal: orderSubtotal,
            tax: orderTax,
            total: round2(orderSubtotal + orderTax),
        });
        if (error) toast.error(`The material order was not added to Material Orders: ${error.message}`);
    };

    const saveWorkOrder = async () => {
        if (!jobItems.length) return toast.error('Keep or add at least one line item.');
        setSaving(true);
        try {
            const projectId = makeProject && customerId ? await saveProject() : null;
            const { error } = await supabase.from('work_orders').insert({
                project_id: projectId,
                company_id: companyId,
                quote_id: quoteId ?? null,
                customer_id: customerId || null,
                contact_id: customerId || null,
                work_order_number: workOrderNumber,
                status: 'scheduled',
                selected_tier: scope ? null : selectedTier,
                // So the items also show on the Work Orders page.
                ...(scope && {
                    title: scope.title,
                    description: jobItems.map((i) => `${i.quantity ?? 1} ${i.unit || ''}  ${i.item_name}`).join('\n'),
                }),
                scheduled_date: scheduledDate || null,
                crew_notes: crewNotes,
            });
            if (error) throw error;
            if (makeMaterials && customerId && orderItems.length) await saveMaterialOrder(projectId);
            toast.success(`Work Order ${workOrderNumber} created!`);
            downloadPDF();
            if (customerId) {
                await saveToDocuments(buildPDF(), `Work order ${workOrderNumber}`);
                if (makeMaterials && orderItems.length) await saveToDocuments(buildMaterialPDF(), `Material order ${workOrderNumber}`);
            }
            onSaved();
        } catch (err: any) {
            toast.error('Failed to create work order: ' + err.message);
        } finally {
            setSaving(false);
        }
    };

    return (
        <div className="fixed inset-0 bg-black/50 z-40 flex items-center justify-center p-4">
            <div className="bg-white rounded-2xl shadow-2xl w-full max-w-lg">
                {/* Header */}
                <div className="flex items-center justify-between px-6 py-4 border-b border-gray-100">
                    <div className="flex items-center gap-3">
                        <div className="w-10 h-10 bg-[#1e3a5f] rounded-xl flex items-center justify-center">
                            <ClipboardList className="w-5 h-5 text-white" />
                        </div>
                        <div>
                            <h2 className="text-lg font-bold text-gray-900">Create job documents</h2>
                            <p className="text-sm text-gray-500">{scope ? scope.title : `Quote ${quoteNumber}`} · {customerName}</p>
                        </div>
                    </div>
                    <button onClick={onClose} className="p-2 text-gray-400 hover:text-gray-600 rounded-lg">
                        <X className="w-5 h-5" />
                    </button>
                </div>

                <div className="p-6 space-y-5 max-h-[70vh] overflow-y-auto">
                    {/* Work order number */}
                    <div>
                        <label className="block text-xs font-medium text-gray-500 mb-1">Work Order #</label>
                        <input value={workOrderNumber} onChange={e => setWorkOrderNumber(e.target.value)}
                            className="w-full px-3 py-2.5 border border-gray-200 rounded-xl text-sm focus:ring-2 focus:ring-[#1e3a5f] outline-none" />
                    </div>

                    {/* Tier selector */}
                    {!scope && <div>
                        <div className="flex items-center justify-between mb-2">
                            <label className="block text-xs font-medium text-gray-500">Tier (line items to include)</label>
                            {signedTier && (
                                <span className="text-[10px] font-semibold text-green-700 bg-green-50 px-2 py-0.5 rounded-full">
                                    Customer selected: {tierLabel[signedTier]}
                                </span>
                            )}
                        </div>
                        <div className="flex gap-2">
                            {(['good', 'better', 'best'] as const).map(t => (
                                <button key={t} onClick={() => setSelectedTier(t)}
                                    className={`flex-1 py-2.5 rounded-xl text-sm font-medium border transition-colors ${selectedTier === t
                                            ? 'bg-[#1e3a5f] text-white border-[#1e3a5f]'
                                            : 'bg-white text-gray-600 border-gray-200 hover:border-[#1e3a5f]/40'
                                        }`}>
                                    {tierLabel[t]}
                                </button>
                            ))}
                        </div>
                    </div>}

                    {/* Building picker — only shown when measurement report has multiple structures */}
                    {structures.length > 1 && (
                        <div>
                            <div className="flex items-center gap-2 mb-2">
                                <Building2 className="w-3.5 h-3.5 text-blue-600" />
                                <label className="block text-xs font-medium text-gray-500">Building Coverage</label>
                                <span className="text-[10px] text-blue-600 bg-blue-50 px-2 py-0.5 rounded-full font-medium">
                                    {structures.length} buildings on report
                                </span>
                            </div>
                            <div className="flex flex-col gap-1.5">
                                {structures.map((s, i) => (
                                    <button key={s.structureNumber} onClick={() => setSelectedStructureIdx(i)}
                                        className={`flex items-center gap-3 px-3 py-2.5 rounded-xl border text-sm text-left transition-colors ${selectedStructureIdx === i
                                            ? 'bg-blue-600 text-white border-blue-600'
                                            : 'bg-white text-gray-700 border-gray-200 hover:border-blue-400'
                                        }`}>
                                        <Building2 className="w-4 h-4 shrink-0" />
                                        <div className="flex-1">
                                            <span className="font-medium">Structure {s.structureNumber}</span>
                                            <span className={`ml-2 text-xs ${selectedStructureIdx === i ? 'text-blue-100' : 'text-gray-400'}`}>
                                                {s.totalRoofAreaSqft.toLocaleString()} sqft · {s.predominantPitch || 'N/A'} pitch
                                            </span>
                                        </div>
                                        {selectedStructureIdx === i && <Check className="w-4 h-4 shrink-0" />}
                                    </button>
                                ))}
                            </div>
                            <p className="text-[10px] text-gray-400 mt-1.5">
                                Line items and PDF will reflect only the selected building.
                            </p>
                        </div>
                    )}

                    {/* Scheduled date */}
                    <div>
                        <label className="block text-xs font-medium text-gray-500 mb-1">Scheduled Date</label>
                        <input type="date" value={scheduledDate} onChange={e => setScheduledDate(e.target.value)}
                            className="w-full px-3 py-2.5 border border-gray-200 rounded-xl text-sm focus:ring-2 focus:ring-[#1e3a5f] outline-none" />
                    </div>

                    {/* Line items: remove or add before anything is created */}
                    {!loading && (
                        <div className="bg-gray-50 rounded-xl p-3">
                            <div className="flex justify-between gap-2 mb-2 text-xs font-medium text-gray-500">
                                <p>
                                    {jobItems.length} line items will be included (prices hidden)
                                    {selectedStructure && (
                                        <span className="ml-1 text-blue-600">· Structure {selectedStructure.structureNumber}</span>
                                    )}
                                </p>
                                {removed.length > 0 && (
                                    <button onClick={() => setRemoved([])} className="text-blue-600 hover:underline">
                                        Put back removed
                                    </button>
                                )}
                            </div>
                            <div className="space-y-1 max-h-40 overflow-y-auto">
                                {jobItems.map((item) => (
                                    <div key={item.id} className="flex items-center gap-2 text-xs text-gray-700">
                                        <span className="flex-1">{item.item_name}</span>
                                        <span className="text-gray-400">{item.quantity ?? 1} {item.unit}</span>
                                        <button
                                            onClick={() => setRemoved((ids) => [...ids, String(item.id)])}
                                            aria-label={`Remove ${item.item_name}`}
                                            className="p-1 text-gray-400 hover:text-red-600"
                                        >
                                            <X className="w-3.5 h-3.5" />
                                        </button>
                                    </div>
                                ))}
                            </div>
                            <div className="flex gap-1.5 mt-2">
                                <input value={newLine.item_name} onChange={(e) => setNewLine({ ...newLine, item_name: e.target.value })}
                                    placeholder="Add a line item" aria-label="New line description"
                                    className="flex-1 min-w-0 px-2 py-1.5 border border-gray-200 rounded-lg text-xs" />
                                <input value={newLine.quantity} onChange={(e) => setNewLine({ ...newLine, quantity: e.target.value })}
                                    type="number" min="0" step="any" aria-label="Quantity"
                                    className="w-16 px-2 py-1.5 border border-gray-200 rounded-lg text-xs" />
                                <input value={newLine.unit} onChange={(e) => setNewLine({ ...newLine, unit: e.target.value })}
                                    aria-label="Unit" className="w-14 px-2 py-1.5 border border-gray-200 rounded-lg text-xs" />
                                <input value={newLine.unit_price} onChange={(e) => setNewLine({ ...newLine, unit_price: e.target.value })}
                                    type="number" min="0" step="any" placeholder="Price" aria-label="Unit price"
                                    className="w-20 px-2 py-1.5 border border-gray-200 rounded-lg text-xs" />
                                <button onClick={addLine} className="px-3 py-1.5 rounded-lg bg-[#1e3a5f] text-white text-xs font-medium">
                                    Add
                                </button>
                            </div>
                        </div>
                    )}

                    {customerId && (
                        <div className="space-y-2 text-sm text-gray-700">
                            <p className="text-xs font-medium text-gray-500">Also create from this {scope ? 'estimate' : 'quote'}</p>
                            <label className="flex items-center gap-2">
                                <input type="checkbox" checked={makeProject} onChange={(e) => setMakeProject(e.target.checked)} />
                                Project
                            </label>
                            <label className="flex items-center gap-2">
                                <input type="checkbox" checked={makeMaterials} onChange={(e) => setMakeMaterials(e.target.checked)} />
                                Material order
                            </label>
                            {makeMaterials && (
                                <div className="max-h-32 overflow-y-auto pl-6 space-y-1 text-xs">
                                    {materialItems.map((item) => (
                                        <label key={item.id} className="flex items-center gap-2">
                                            <input
                                                type="checkbox"
                                                checked={!leftOff.includes(String(item.id))}
                                                onChange={(e) => setLeftOff((ids) => e.target.checked ? ids.filter((id) => id !== String(item.id)) : [...ids, String(item.id)])}
                                            />
                                            <span className="flex-1">{item.item_name}</span>
                                            <span className="text-gray-400">{item.quantity ?? 1} {item.unit}</span>
                                            <span className="w-20 text-right">{item.unit_price ? money(lineTotal(item)) : '—'}</span>
                                        </label>
                                    ))}
                                    {orderSubtotal > 0 && (
                                        <p className="pt-1 text-right font-medium">
                                            {money(round2(orderSubtotal + orderTax))} with {money(orderTax)} tax
                                        </p>
                                    )}
                                </div>
                            )}
                        </div>
                    )}

                    {/* Crew notes */}
                    <div>
                        <label className="block text-xs font-medium text-gray-500 mb-1">Crew Notes</label>
                        <textarea value={crewNotes} onChange={e => setCrewNotes(e.target.value)}
                            rows={3} placeholder="Special instructions, access info, materials to bring…"
                            className="w-full px-3 py-2.5 border border-gray-200 rounded-xl text-sm focus:ring-2 focus:ring-[#1e3a5f] outline-none resize-none" />
                    </div>
                </div>

                {/* Footer */}
                <div className="flex gap-3 px-6 py-4 border-t border-gray-100">
                    <button onClick={onClose} className="px-4 py-2.5 text-sm text-gray-600 hover:bg-gray-50 rounded-xl border border-gray-200">
                        Cancel
                    </button>
                    <button onClick={previewPDF}
                        className="flex items-center gap-2 px-4 py-2.5 border border-gray-200 rounded-xl text-sm font-medium text-gray-700 hover:bg-gray-50 transition-colors">
                        <ClipboardList className="w-4 h-4" /> Preview
                    </button>
                    <button onClick={saveWorkOrder} disabled={saving}
                        className="flex-1 flex items-center justify-center gap-2 px-4 py-2.5 bg-[#1e3a5f] hover:bg-[#152d4a] text-white rounded-xl text-sm font-semibold transition-colors disabled:opacity-50">
                        <Check className="w-4 h-4" /> {saving ? 'Saving…' : 'Create'}
                    </button>
                </div>
            </div>
        </div>
    );
};

export default WorkOrderPanel;
