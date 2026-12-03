import React, { useEffect, useRef, useState } from 'react';
import { FileText, Loader2, Upload, X, AlertTriangle } from 'lucide-react';
import { toast } from 'sonner';
import { supabase } from '@/lib/supabase';
import { db } from '@/lib/database';
import { useAuth } from '@/lib/authContext';
import { useCRM } from '@/lib/crmStore';
import { compressForUpload } from '@/lib/imageUtils';
import { formatPhoneNumber } from '@/lib/utils';
import { defaultLeadSources, formatCurrency, type Contact } from '@/lib/crmData';
import { PROJECT_TYPE_GROUPS } from '@/lib/projectTypes';
import { fireAutomationEvent } from '@/lib/automationEngine';
import {
  formFromScope,
  normalizeDate,
  totalOptions,
  validateScopeForm,
  type ScopeCustomerForm,
  type ScopeExtract,
} from '@/lib/scopeCustomer';

/*
 * New customer from an insurance scope: a salesperson who already has the
 * carrier's estimate uploads it, the scope reader (read-insurance-scope) pulls
 * out the insured, address, claim and totals, and after a review the customer
 * is created with all of it filled in and the scope kept on their profile.
 *
 * Scope files live under the customer's folder and every scope row belongs to a
 * customer, so the customer is created first as a hidden (archived) draft.
 * Saving shows it; cancelling deletes the draft and its file.
 */

interface Props {
  open: boolean;
  onClose: () => void;
}

type Step = 'pick' | 'working' | 'review';

const DRAFT_FIRST = 'Scope upload';
const DRAFT_LAST = '(not saved)';

const EMPTY_FORM: ScopeCustomerForm = formFromScope({});

export default function NewCustomerFromScopeModal({ open, onClose }: Props) {
  const { profile, user } = useAuth();
  const { state, dispatch } = useCRM();
  const fileRef = useRef<HTMLInputElement>(null);

  const [step, setStep] = useState<Step>('pick');
  const [status, setStatus] = useState('');
  const [draft, setDraft] = useState<{ customerId: string; scopeId: string; filePath: string; fileName: string } | null>(null);
  const [extract, setExtract] = useState<ScopeExtract | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [form, setForm] = useState<ScopeCustomerForm>(EMPTY_FORM);
  const [leadSource, setLeadSource] = useState('Storm Damage');
  const [choice, setChoice] = useState<string>('custom');
  const [custom, setCustom] = useState('');
  const [saving, setSaving] = useState(false);
  // The draft to remove if the window closes without saving, readable from cleanup.
  const draftRef = useRef(draft);
  draftRef.current = draft;

  const companyId = profile?.company_id || state.companyId || null;
  const options = extract ? totalOptions(extract) : [];

  const reset = () => {
    setStep('pick');
    setStatus('');
    setDraft(null);
    setExtract(null);
    setReadError(null);
    setForm(EMPTY_FORM);
    setLeadSource('Storm Damage');
    setChoice('custom');
    setCustom('');
    setSaving(false);
  };

  /** Removes an unsaved draft customer and its uploaded file. */
  const discardDraft = async (d = draftRef.current) => {
    if (!d) return;
    draftRef.current = null;
    await supabase.storage.from('documents').remove([d.filePath]).catch(() => undefined);
    const { error } = await supabase.from('customers').delete().eq('id', d.customerId).eq('is_archived', true);
    if (error) console.error('Could not remove the unsaved scope draft:', error);
  };

  // Closing the browser tab mid-way leaves a hidden draft; closing the window removes it.
  useEffect(() => {
    if (!open) return;
    reset();
    return () => {
      void discardDraft();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const close = async () => {
    if (saving) return;
    await discardDraft();
    reset();
    onClose();
  };

  const set = <K extends keyof ScopeCustomerForm>(key: K, value: ScopeCustomerForm[K]) => setForm((f) => ({ ...f, [key]: value }));

  const handleFile = async (file: File) => {
    const isPdf = file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
    if (!isPdf && !file.type.startsWith('image/')) {
      toast.error('Upload a PDF or a photo of the insurance estimate.');
      return;
    }
    if (!companyId) {
      toast.error('Your account is still loading. Try again in a moment.');
      return;
    }
    setStep('working');
    setStatus('Uploading…');
    let created: { customerId: string; scopeId: string; filePath: string; fileName: string } | null = null;
    try {
      // 1. The hidden draft customer the scope is filed under.
      const { data: cust, error: custErr } = await supabase
        .from('customers')
        .insert({
          company_id: companyId,
          first_name: DRAFT_FIRST,
          last_name: DRAFT_LAST,
          status: 'lead',
          assigned_to: state.currentUser?.id || profile?.id || user?.id || null,
          added_by: profile?.id || user?.id || null,
          is_archived: true,
          archived_at: new Date().toISOString(),
        })
        .select('id')
        .single();
      if (custErr || !cust) throw custErr ?? new Error('Could not start the new customer.');
      const customerId = (cust as { id: string }).id;

      // 2. The file, sized the way the scope panel sizes photos of paperwork.
      const toUpload = isPdf ? file : await compressForUpload(file, { maxSide: 2000, targetBytes: 700_000 });
      const baseName = !isPdf && toUpload.type === 'image/jpeg' ? file.name.replace(/\.[^.]+$/, '') + '.jpg' : file.name;
      const filePath = `${customerId}/insurance-scope/${Date.now()}-${baseName.replace(/[^A-Za-z0-9._-]+/g, '_')}`;
      created = { customerId, scopeId: '', filePath, fileName: file.name };
      setDraft(created);
      draftRef.current = created;
      const mime = toUpload.type || (isPdf ? 'application/pdf' : 'image/jpeg');
      const { error: upErr } = await supabase.storage.from('documents').upload(filePath, toUpload, { contentType: mime, upsert: false });
      if (upErr) throw upErr;

      // 3. The scope row, then the reader.
      const { data: row, error: insErr } = await supabase
        .from('insurance_scopes')
        .insert({
          company_id: companyId,
          customer_id: customerId,
          file_path: filePath,
          file_name: file.name,
          file_type: mime,
          file_size: toUpload.size,
          uploaded_by: profile?.id ?? null,
          uploaded_by_name: [profile?.first_name, profile?.last_name].filter(Boolean).join(' ') || profile?.email || null,
        })
        .select('id')
        .single();
      if (insErr || !row) throw insErr ?? new Error('Could not save the upload.');
      created = { ...created, scopeId: (row as { id: string }).id };
      setDraft(created);
      draftRef.current = created;

      setStatus('Reading the estimate… this can take up to a minute.');
      const { data, error } = await supabase.functions.invoke('read-insurance-scope', { body: { scope_id: created.scopeId } });
      const result = data as { ok?: boolean; error?: string } | null;
      if (error || !result?.ok) {
        // Keep the upload: the details can still be typed in by hand.
        setReadError(result?.error ?? error?.message ?? 'The estimate could not be read.');
        setStep('review');
        return;
      }
      const { data: scope } = await supabase.from('insurance_scopes').select('extracted').eq('id', created.scopeId).single();
      const x = ((scope as { extracted?: ScopeExtract } | null)?.extracted ?? {}) as ScopeExtract;
      setExtract(x);
      setForm(formFromScope(x));
      setChoice(totalOptions(x)[0]?.key ?? 'custom');
      setStep('review');
    } catch (err: any) {
      await discardDraft(created ?? draftRef.current);
      setDraft(null);
      setStep('pick');
      toast.error(err?.message ?? 'Could not upload the estimate.');
    }
  };

  const pickedTotal = (): { amount: number; label: string } | null => {
    if (choice === 'custom') {
      const n = parseFloat(custom.replace(/[$,\s]/g, ''));
      return Number.isFinite(n) && n > 0 ? { amount: n, label: 'Typed amount' } : null;
    }
    const opt = options.find((o) => o.key === choice);
    return opt ? { amount: opt.amount, label: opt.label } : null;
  };

  const save = async () => {
    const d = draftRef.current;
    if (!d || !companyId) return;
    const total = pickedTotal();
    const problem = validateScopeForm(form, total?.amount ?? null);
    if (problem || !total) {
      toast.error(problem ?? 'Pick the project total, or type the amount.');
      return;
    }
    setSaving(true);
    try {
      const first = form.firstName.trim();
      const last = form.lastName.trim();
      const dupes = await db.findDuplicateContacts(companyId, first, last, form.email.trim(), form.phone.trim()).catch(() => []);
      if (
        dupes.length > 0 &&
        !window.confirm(
          `${dupes.map((c) => `${c.first_name} ${c.last_name}`.trim()).slice(0, 3).join(', ')} already ${dupes.length === 1 ? 'is a customer' : 'are customers'} with this name, phone or email. Create a new customer anyway?`,
        )
      ) {
        setSaving(false);
        return;
      }

      const now = new Date().toISOString();
      const phone = form.phone.trim() || null;
      const typeOfLoss = form.typeOfLoss.trim();
      const update = {
        first_name: first,
        last_name: last,
        second_first_name: form.secondFirstName.trim() || null,
        second_last_name: form.secondLastName.trim() || null,
        email: form.email.trim() || null,
        phone,
        phone1: phone,
        address: form.address.trim(),
        city: form.city.trim() || null,
        state: form.state.trim().toUpperCase() || null,
        zip: form.zip.trim() || null,
        lead_source: leadSource,
        project_type: form.projectType || null,
        project_value: total.amount,
        is_retail: false,
        insurance_company: form.insuranceCompany.trim() || null,
        claim_number: form.claimNumber.trim() || null,
        policy_number: form.policyNumber.trim() || null,
        date_of_loss: normalizeDate(form.dateOfLoss),
        deductible: form.deductible ? Number(form.deductible) : null,
        notes: typeOfLoss ? `Type of loss: ${typeOfLoss}` : null,
        is_archived: false,
        archived_at: null,
        updated_at: now,
      };
      const { data: saved, error } = await supabase.from('customers').update(update).eq('id', d.customerId).select('*').single();
      if (error || !saved) throw error ?? new Error('The customer was not saved.');
      // Saved: the window must not delete it any more.
      draftRef.current = null;
      setDraft(null);

      if (d.scopeId) {
        await supabase
          .from('insurance_scopes')
          .update({ status: 'applied', applied_total: total.amount, applied_label: total.label, applied_at: now, updated_at: now })
          .eq('id', d.scopeId);
      }

      const row = saved as Record<string, any>;
      const contact: Contact = {
        id: row.id,
        firstName: row.first_name,
        lastName: row.last_name,
        email: row.email || '',
        phone1: row.phone1 || row.phone || '',
        address: row.address || '',
        city: row.city || '',
        state: row.state || '',
        zip: row.zip || '',
        status: row.status || 'lead',
        leadSource: row.lead_source || leadSource,
        assignedTo: row.assigned_to || '',
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        tags: row.tags || [],
        projectType: row.project_type || undefined,
        projectValue: row.project_value != null ? Number(row.project_value) : undefined,
        isRetail: false,
        insuranceCompany: row.insurance_company || undefined,
        policyNumber: row.policy_number || undefined,
        claimNumber: row.claim_number || undefined,
        deductible: row.deductible != null ? Number(row.deductible) : undefined,
        dateOfLoss: row.date_of_loss || undefined,
        notes: row.notes || undefined,
      };
      dispatch({ type: 'ADD_CONTACT', payload: contact });
      fireAutomationEvent('new_contact_created', companyId, {
        contactId: contact.id,
        contactName: `${contact.firstName} ${contact.lastName}`.trim(),
        contactEmail: contact.email,
        assignedTo: contact.assignedTo,
        newStatus: contact.status,
      }).catch(() => {});

      toast.success(`${first} ${last} added with a project value of ${formatCurrency(total.amount)}.`);
      reset();
      onClose();
      dispatch({ type: 'SELECT_CONTACT', payload: contact.id });
    } catch (err: any) {
      toast.error(err?.message ?? 'Could not save the customer.');
    } finally {
      setSaving(false);
    }
  };

  if (!open) return null;

  const input = 'w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-blue-500 focus:border-blue-500';
  const label = 'block text-sm font-medium text-gray-700 mb-1';
  const field = (key: keyof ScopeCustomerForm, text: string, extra: React.InputHTMLAttributes<HTMLInputElement> = {}) => (
    <div>
      <label className={label} htmlFor={`scope-${key}`}>{text}</label>
      <input
        id={`scope-${key}`}
        className={input}
        value={form[key]}
        onChange={(e) => set(key, key === 'phone' ? formatPhoneNumber(e.target.value) : e.target.value)}
        disabled={saving}
        {...extra}
      />
    </div>
  );

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-[60] p-4" role="dialog" aria-modal="true" aria-label="New customer from insurance estimate">
      <div className="bg-white rounded-2xl w-full max-w-2xl max-h-[92vh] flex flex-col overflow-hidden">
        <div className="p-5 border-b border-gray-200 flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-lg font-semibold text-gray-900">New customer from insurance estimate</h2>
            <p className="text-sm text-gray-500 mt-1">
              Upload the carrier’s scope. The customer, claim and project total are filled in for you to check.
            </p>
          </div>
          <button onClick={close} disabled={saving} className="p-2 hover:bg-gray-100 rounded-lg shrink-0" aria-label="Close">
            <X size={20} />
          </button>
        </div>

        <div className="p-5 overflow-y-auto flex-1">
          {step === 'pick' && (
            <button
              type="button"
              onClick={() => fileRef.current?.click()}
              className="w-full border-2 border-dashed border-gray-300 hover:border-blue-500 hover:bg-blue-50 rounded-xl p-8 flex flex-col items-center gap-3 text-center transition-colors"
            >
              <Upload className="text-blue-600" size={32} />
              <span className="font-medium text-gray-900">Choose the insurance estimate</span>
              <span className="text-sm text-gray-500">A PDF, or a clear photo of each page’s summary</span>
            </button>
          )}

          {step === 'working' && (
            <div className="py-12 flex flex-col items-center gap-3 text-center">
              <Loader2 className="animate-spin text-blue-600" size={32} />
              <p className="text-gray-700">{status}</p>
            </div>
          )}

          {step === 'review' && (
            <div className="space-y-5">
              {readError ? (
                <div className="flex gap-2 rounded-lg bg-amber-50 border border-amber-200 p-3 text-sm text-amber-900">
                  <AlertTriangle size={18} className="shrink-0 mt-0.5" />
                  <span>{readError} The estimate is kept on the customer; enter the details below.</span>
                </div>
              ) : (
                <div className="flex gap-2 rounded-lg bg-blue-50 border border-blue-200 p-3 text-sm text-blue-900">
                  <FileText size={18} className="shrink-0 mt-0.5" />
                  <span>
                    Read from <strong className="break-all">{draft?.fileName}</strong>
                    {extract?.confidence && extract.confidence !== 'high' ? ` with ${extract.confidence} confidence` : ''}. Check each field before saving.
                  </span>
                </div>
              )}

              <section>
                <h3 className="font-semibold text-gray-900 mb-2">Customer</h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {field('firstName', 'First name')}
                  {field('lastName', 'Last name')}
                  {field('secondFirstName', 'Co-owner first name')}
                  {field('secondLastName', 'Co-owner last name')}
                  {field('phone', 'Phone', { type: 'tel', placeholder: 'Not on the estimate' })}
                  {field('email', 'Email', { type: 'email', placeholder: 'Not on the estimate' })}
                  <div className="sm:col-span-2">{field('address', 'Property address')}</div>
                  {field('city', 'City')}
                  <div className="grid grid-cols-2 gap-3">
                    {field('state', 'State', { maxLength: 2 })}
                    {field('zip', 'ZIP', { inputMode: 'numeric' })}
                  </div>
                  <div>
                    <label className={label} htmlFor="scope-lead">Lead source</label>
                    <select id="scope-lead" className={input} value={leadSource} onChange={(e) => setLeadSource(e.target.value)} disabled={saving}>
                      {defaultLeadSources.filter((s) => s.isActive).map((s) => (
                        <option key={s.id} value={s.name}>{s.name}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className={label} htmlFor="scope-project">Project type</label>
                    <select id="scope-project" className={input} value={form.projectType} onChange={(e) => set('projectType', e.target.value)} disabled={saving}>
                      <option value="">Choose…</option>
                      {PROJECT_TYPE_GROUPS.map((g) => (
                        <optgroup key={g.label} label={g.label}>
                          {g.types.map((t) => <option key={t} value={t}>{t}</option>)}
                        </optgroup>
                      ))}
                    </select>
                  </div>
                </div>
              </section>

              <section>
                <h3 className="font-semibold text-gray-900 mb-2">Insurance claim</h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {field('insuranceCompany', 'Insurance company')}
                  {field('claimNumber', 'Claim number')}
                  {field('policyNumber', 'Policy number')}
                  {field('dateOfLoss', 'Date of loss', { type: 'date' })}
                  {field('deductible', 'Deductible ($)', { inputMode: 'decimal' })}
                  {field('typeOfLoss', 'Type of loss', { placeholder: 'e.g. Hail, Wind' })}
                </div>
              </section>

              <section>
                <h3 className="font-semibold text-gray-900 mb-1">Project value</h3>
                <p className="text-xs text-gray-500 mb-2">Which figure from the estimate is this job worth? RCV is the usual choice.</p>
                <div className="space-y-2">
                  {options.map((o) => (
                    <label key={o.key} className={`flex items-start gap-3 p-3 rounded-lg border cursor-pointer ${choice === o.key ? 'border-blue-500 bg-blue-50' : 'border-gray-200'}`}>
                      <input type="radio" name="scope-total" className="mt-1" checked={choice === o.key} onChange={() => setChoice(o.key)} disabled={saving} />
                      <span className="flex-1 min-w-0">
                        <span className="flex flex-wrap justify-between gap-x-3">
                          <span className="font-medium text-gray-900">{o.label}</span>
                          <span className="font-semibold text-gray-900">{formatCurrency(o.amount)}</span>
                        </span>
                        <span className="block text-xs text-gray-500">{o.hint}</span>
                      </span>
                    </label>
                  ))}
                  <label className={`flex items-center gap-3 p-3 rounded-lg border cursor-pointer ${choice === 'custom' ? 'border-blue-500 bg-blue-50' : 'border-gray-200'}`}>
                    <input type="radio" name="scope-total" checked={choice === 'custom'} onChange={() => setChoice('custom')} disabled={saving} />
                    <span className="font-medium text-gray-900 shrink-0">Type the amount</span>
                    <input
                      className={`${input} min-w-0`}
                      inputMode="decimal"
                      placeholder="$0.00"
                      value={custom}
                      onFocus={() => setChoice('custom')}
                      onChange={(e) => setCustom(e.target.value)}
                      disabled={saving}
                      aria-label="Project value"
                    />
                  </label>
                </div>
              </section>
            </div>
          )}
        </div>

        <div className="p-4 border-t border-gray-200 flex flex-col-reverse sm:flex-row sm:justify-end gap-2">
          <button onClick={close} disabled={saving} className="px-4 py-2 rounded-lg border border-gray-300 text-gray-700 hover:bg-gray-50">
            Cancel
          </button>
          {step === 'review' && (
            <button onClick={save} disabled={saving} className="px-4 py-2 rounded-lg bg-blue-600 text-white font-medium hover:bg-blue-700 disabled:opacity-60 flex items-center justify-center gap-2">
              {saving && <Loader2 size={16} className="animate-spin" />}
              Create customer
            </button>
          )}
        </div>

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
    </div>
  );
}
