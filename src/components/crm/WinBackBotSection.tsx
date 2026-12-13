import React, { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { HeartHandshake, Loader2, Play, Send, X } from 'lucide-react';
import { supabase } from '@/lib/supabase';
import { formatCurrency } from '@/lib/crmData';

/*
 * Win-Back Bot: customers who never went ahead (lost, declined, retail quotes not signed, denied claims,
 * and, if the company wants, customers who have gone quiet for months) get a follow-up email offering to
 * finish their project, with the win-back discount an owner or manager sets here. The server function
 * `winback` finds them and writes the emails every morning; people read, edit and send them here, unless
 * automatic sending is on. Every email has an unsubscribe link.
 */

interface WinbackSettings {
  winback_enabled: boolean;
  winback_discount_pct: number;
  winback_after_days: number;
  winback_offer_days: number;
  winback_repeat_days: number;
  winback_include_stalled: boolean;
  winback_auto_send: boolean;
  winback_max_per_run: number;
}

const DEFAULTS: WinbackSettings = {
  winback_enabled: false,
  winback_discount_pct: 0,
  winback_after_days: 90,
  winback_offer_days: 30,
  winback_repeat_days: 180,
  winback_include_stalled: true,
  winback_auto_send: false,
  winback_max_per_run: 25,
};

interface Outreach {
  id: string;
  customer_id: string;
  assigned_to: string | null;
  reason: 'lost' | 'declined' | 'claim_denied' | 'no_project' | 'stalled';
  reason_detail: string | null;
  days_quiet: number;
  email_to: string;
  subject: string;
  body: string;
  discount_pct: number;
  offer_expires_at: string | null;
  status: 'draft' | 'sent' | 'skipped' | 'failed' | 'recovered';
  error: string | null;
  created_at: string;
  sent_at: string | null;
  recovered_value: number | null;
  customer: { first_name: string; last_name: string } | null;
}

const REASON: Record<Outreach['reason'], { label: string; tint: string }> = {
  lost: { label: 'Lost lead', tint: 'bg-red-100 text-red-700' },
  declined: { label: 'Retail quote not signed', tint: 'bg-orange-100 text-orange-800' },
  claim_denied: { label: 'Claim denied', tint: 'bg-purple-100 text-purple-800' },
  no_project: { label: 'Quote not signed', tint: 'bg-amber-100 text-amber-800' },
  stalled: { label: 'Gone quiet', tint: 'bg-gray-100 text-gray-700' },
};

const STATUS_TINT: Record<Outreach['status'], string> = {
  draft: 'bg-blue-100 text-blue-800',
  sent: 'bg-gray-100 text-gray-700',
  skipped: 'bg-gray-100 text-gray-500',
  failed: 'bg-red-100 text-red-700',
  recovered: 'bg-green-100 text-green-800',
};

const shortDate = (iso: string) => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

interface Props {
  companyId: string;
  isManager: boolean;
  myMemberId: string | null;
  onOpenCustomer: (id: string) => void;
}

export default function WinBackBotSection({ companyId, isManager, myMemberId, onOpenCustomer }: Props) {
  const qc = useQueryClient();
  const refresh = () => qc.invalidateQueries({ queryKey: ['winback'] });

  const settingsQ = useQuery({
    queryKey: ['winback', 'settings', companyId],
    queryFn: async () => {
      const { data, error } = await supabase
        .from('ai_bot_settings')
        .select('winback_enabled, winback_discount_pct, winback_after_days, winback_offer_days, winback_repeat_days, winback_include_stalled, winback_auto_send, winback_max_per_run')
        .eq('company_id', companyId)
        .maybeSingle();
      if (error) throw error;
      return data ? ({ ...DEFAULTS, ...data, winback_discount_pct: Number(data.winback_discount_pct) || 0 } as WinbackSettings) : DEFAULTS;
    },
  });

  const outreachQ = useQuery({
    queryKey: ['winback', 'outreach', companyId],
    queryFn: async () => {
      const { data, error } = await supabase
        .from('winback_outreach')
        .select('id, customer_id, assigned_to, reason, reason_detail, days_quiet, email_to, subject, body, discount_pct, offer_expires_at, status, error, created_at, sent_at, recovered_value, customer:customers(first_name, last_name)')
        .eq('company_id', companyId)
        .order('created_at', { ascending: false })
        .limit(300);
      if (error) throw error;
      return (data ?? []) as unknown as Outreach[];
    },
  });

  const lastRunQ = useQuery({
    queryKey: ['winback', 'run', companyId],
    queryFn: async () => {
      const { data } = await supabase
        .from('ai_bot_runs')
        .select('checked, created, error, created_at')
        .eq('company_id', companyId)
        .eq('bot', 'winback')
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      return data as { checked: number; created: number; error: string | null; created_at: string } | null;
    },
  });

  const [form, setForm] = useState<WinbackSettings>(DEFAULTS);
  useEffect(() => {
    if (settingsQ.data) setForm(settingsQ.data);
  }, [settingsQ.data]);

  // Draft edits are kept here until sent, so a typo fix is not lost on refresh.
  const [edits, setEdits] = useState<Record<string, { subject: string; body: string }>>({});

  const save = useMutation({
    mutationFn: async () => {
      const pct = Math.min(50, Math.max(0, Number(form.winback_discount_pct) || 0));
      const { error } = await supabase.rpc('update_my_winback_settings', {
        p_company_id: companyId,
        p_enabled: form.winback_enabled,
        p_discount_pct: pct,
        p_after_days: form.winback_after_days,
        p_offer_days: form.winback_offer_days,
        p_repeat_days: form.winback_repeat_days,
        p_include_stalled: form.winback_include_stalled,
        p_auto_send: form.winback_auto_send,
        p_max_per_run: form.winback_max_per_run,
      });
      if (error) throw error;
    },
    onSuccess: () => {
      toast.success('Win-Back Bot settings saved');
      refresh();
    },
    onError: (e: Error) => toast.error(e.message || 'Could not save the settings.'),
  });

  const run = useMutation({
    mutationFn: async () => {
      const { data, error } = await supabase.functions.invoke('winback', { body: { action: 'run', company_id: companyId } });
      if (error) throw error;
      const d = data as { ok?: boolean; error?: string; results?: { drafted?: number; sent?: number; recovered?: number; error?: string }[] };
      if (!d?.ok) throw new Error(d?.error ?? 'The bot could not run.');
      const r = d.results?.[0];
      if (r?.error) throw new Error(r.error);
      return r;
    },
    onSuccess: (r) => {
      const parts = [`${r?.drafted ?? 0} new email${r?.drafted === 1 ? '' : 's'}`];
      if (r?.sent) parts.push(`${r.sent} sent`);
      if (r?.recovered) parts.push(`${r.recovered} recovered`);
      toast.success(`Win-Back Bot ran: ${parts.join(', ')}.`);
      refresh();
    },
    onError: (e: Error) => toast.error(e.message || 'The bot could not run.'),
  });

  const send = useMutation({
    mutationFn: async (ids: string[]) => {
      // Save any edits first, so what is sent is what the person read.
      for (const id of ids) {
        const e = edits[id];
        if (!e) continue;
        const { error } = await supabase.from('winback_outreach').update({ subject: e.subject, body: e.body }).eq('id', id);
        if (error) throw error;
      }
      const { data, error } = await supabase.functions.invoke('winback', { body: { action: 'send', company_id: companyId, ids } });
      if (error) throw error;
      return data as { ok?: boolean; sent?: number; failed?: { id: string; error?: string }[]; error?: string };
    },
    onSuccess: (d) => {
      if (d?.error) toast.error(d.error);
      else if (d?.failed?.length) toast.error(`${d.sent ?? 0} sent. ${d.failed.length} could not be sent: ${d.failed[0].error ?? 'unknown error'}`);
      else toast.success(d?.sent === 1 ? 'Email sent' : `${d?.sent ?? 0} emails sent`);
      setEdits({});
      refresh();
    },
    onError: (e: Error) => toast.error(e.message || 'Could not send.'),
  });

  const skip = useMutation({
    mutationFn: async (id: string) => {
      const { error } = await supabase.from('winback_outreach').update({ status: 'skipped' }).eq('id', id);
      if (error) throw error;
    },
    onSuccess: refresh,
    onError: (e: Error) => toast.error(e.message || 'Could not skip that.'),
  });

  const all = outreachQ.data ?? [];
  // Reps see their own customers and unassigned ones; managers see everyone's.
  const mine = (o: Outreach) => isManager || !o.assigned_to || o.assigned_to === myMemberId;
  const drafts = all.filter((o) => (o.status === 'draft' || o.status === 'failed') && mine(o));
  const history = all.filter((o) => ['sent', 'recovered'].includes(o.status) && mine(o)).slice(0, 25);
  const stats = useMemo(() => {
    const sent = all.filter((o) => o.status === 'sent' || o.status === 'recovered');
    const won = all.filter((o) => o.status === 'recovered');
    return {
      sent: sent.length,
      recovered: won.length,
      value: won.reduce((s, o) => s + (Number(o.recovered_value) || 0), 0),
      rate: sent.length ? Math.round((won.length / sent.length) * 100) : 0,
    };
  }, [all]);

  const card = 'bg-white rounded-xl border border-gray-200 p-5';
  const btn = 'inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-medium border border-gray-300 text-gray-700 hover:bg-gray-50 disabled:opacity-50';
  const primary = `${btn} bg-blue-600 border-blue-600 text-white hover:bg-blue-700`;
  const s = settingsQ.data ?? DEFAULTS;
  const lastRun = lastRunQ.data;

  return (
    <section className={card}>
      <div className="flex flex-wrap items-start justify-between gap-3 mb-2">
        <div className="min-w-0">
          <h2 className="text-lg font-semibold text-gray-900 flex items-center gap-2">
            <HeartHandshake size={18} className="text-rose-600" /> Win-Back Bot
          </h2>
          <p className="text-sm text-gray-600 mt-1">
            Finds customers who never went ahead (lost leads, retail quotes that weren't signed, denied claims
            {s.winback_include_stalled ? ', and customers who went quiet' : ''}) and writes a friendly email offering to finish their project
            {s.winback_discount_pct > 0 ? `, with ${s.winback_discount_pct}% off if they move forward` : ''}. A discounted job beats no job.
          </p>
        </div>
        {isManager && s.winback_enabled && (
          <button className={primary} onClick={() => run.mutate()} disabled={run.isPending}>
            {run.isPending ? <Loader2 size={16} className="animate-spin" /> : <Play size={16} />} Find customers now
          </button>
        )}
      </div>

      {/* Results */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 my-4">
        {[
          { label: 'Waiting to send', value: String(drafts.filter((d) => d.status === 'draft').length) },
          { label: 'Emails sent', value: String(stats.sent) },
          { label: 'Customers won back', value: `${stats.recovered}${stats.sent ? ` (${stats.rate}%)` : ''}` },
          { label: 'Won-back job value', value: formatCurrency(stats.value) },
        ].map((t) => (
          <div key={t.label} className="rounded-lg bg-gray-50 border border-gray-200 p-3 min-w-0">
            <p className="text-xs text-gray-500">{t.label}</p>
            <p className="text-xl font-bold text-gray-900 wrap-anywhere">{t.value}</p>
          </div>
        ))}
      </div>
      {lastRun && (
        <p className="text-xs text-gray-500 mb-3">
          Last run {new Date(lastRun.created_at).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}:{' '}
          {lastRun.error ? <span className="text-red-600">{lastRun.error}</span> : `checked ${lastRun.checked} customers, ${lastRun.created} new emails.`}
        </p>
      )}

      {/* Drafts */}
      {outreachQ.isLoading ? (
        <p className="text-sm text-gray-500">Loading…</p>
      ) : drafts.length === 0 ? (
        <p className="text-sm text-gray-500">
          {s.winback_enabled
            ? s.winback_auto_send
              ? 'Emails are sent automatically each morning. Sent emails are listed below.'
              : 'No emails waiting. The bot checks every morning for customers who are due.'
            : isManager
              ? 'Turn the Win-Back Bot on below to start.'
              : 'An owner, admin or manager turns the Win-Back Bot on.'}
        </p>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
            <p className="text-sm font-medium text-gray-800">Read each email, edit it if you like, then send it.</p>
            {drafts.filter((d) => d.status === 'draft').length > 1 && (
              <button
                className={btn}
                disabled={send.isPending}
                onClick={() => {
                  const ids = drafts.filter((d) => d.status === 'draft').map((d) => d.id);
                  if (window.confirm(`Send all ${ids.length} emails now?`)) send.mutate(ids);
                }}
              >
                <Send size={14} /> Send all
              </button>
            )}
          </div>
          <ul className="space-y-3">
            {drafts.map((o) => {
              const name = o.customer ? `${o.customer.first_name} ${o.customer.last_name}`.trim() : 'Customer';
              const e = edits[o.id] ?? { subject: o.subject, body: o.body };
              const setE = (patch: Partial<typeof e>) => setEdits((prev) => ({ ...prev, [o.id]: { ...e, ...patch } }));
              return (
                <li key={o.id} className="border border-gray-200 rounded-lg p-4">
                  <div className="flex flex-wrap items-center gap-2">
                    <button className="font-semibold text-blue-700 hover:underline" onClick={() => onOpenCustomer(o.customer_id)}>{name}</button>
                    <span className={`text-xs px-2 py-0.5 rounded-full ${REASON[o.reason].tint}`}>{REASON[o.reason].label}</span>
                    <span className="text-xs px-2 py-0.5 rounded-full bg-gray-100 text-gray-700">{Math.round(o.days_quiet / 30)} months quiet</span>
                    {o.discount_pct > 0 && (
                      <span className="text-xs px-2 py-0.5 rounded-full bg-orange-100 text-orange-800">
                        {Number(o.discount_pct)}% off until {o.offer_expires_at ? shortDate(o.offer_expires_at) : '—'}
                      </span>
                    )}
                    {o.status === 'failed' && <span className="text-xs px-2 py-0.5 rounded-full bg-red-100 text-red-700">Not sent: {o.error}</span>}
                  </div>
                  {o.reason_detail && <p className="text-xs text-gray-500 mt-1">{o.reason_detail}</p>}
                  <p className="text-xs text-gray-500 mt-2">To: <span className="wrap-anywhere">{o.email_to}</span></p>
                  <input
                    className="mt-1 w-full border border-gray-300 rounded-lg px-3 py-2 text-sm font-medium"
                    value={e.subject}
                    maxLength={120}
                    onChange={(ev) => setE({ subject: ev.target.value })}
                    aria-label="Subject"
                  />
                  <textarea
                    className="mt-2 w-full border border-gray-300 rounded-lg p-3 text-sm leading-relaxed"
                    rows={8}
                    maxLength={3000}
                    value={e.body}
                    onChange={(ev) => setE({ body: ev.target.value })}
                    aria-label="Email"
                  />
                  {o.discount_pct > 0 && (
                    <p className="text-xs text-gray-500 mt-1">
                      The email also shows a box with "{Number(o.discount_pct)}% off your project", the end date, and an unsubscribe link.
                    </p>
                  )}
                  <div className="flex flex-wrap gap-2 mt-3">
                    <button className={primary} onClick={() => send.mutate([o.id])} disabled={send.isPending || !e.subject.trim() || e.body.trim().length < 20}>
                      {send.isPending ? <Loader2 size={14} className="animate-spin" /> : <Send size={14} />} Send
                    </button>
                    <button className={btn} onClick={() => skip.mutate(o.id)} disabled={skip.isPending}><X size={14} /> Skip</button>
                  </div>
                </li>
              );
            })}
          </ul>
        </>
      )}

      {/* Sent and won back */}
      {history.length > 0 && (
        <details className="mt-5">
          <summary className="cursor-pointer text-sm font-medium text-gray-800">Sent emails ({history.length})</summary>
          <ul className="mt-2 divide-y divide-gray-100">
            {history.map((o) => (
              <li key={o.id} className="py-2 flex flex-wrap items-center gap-2 text-sm">
                <button className="font-medium text-blue-700 hover:underline" onClick={() => onOpenCustomer(o.customer_id)}>
                  {o.customer ? `${o.customer.first_name} ${o.customer.last_name}`.trim() : 'Customer'}
                </button>
                <span className={`text-xs px-2 py-0.5 rounded-full ${STATUS_TINT[o.status]}`}>
                  {o.status === 'recovered' ? `Won back${o.recovered_value ? ` · ${formatCurrency(Number(o.recovered_value))}` : ''}` : 'Sent'}
                </span>
                <span className="text-gray-500 text-xs">{o.sent_at ? shortDate(o.sent_at) : ''}</span>
                <span className="text-gray-600 flex-1 min-w-0 wrap-anywhere">{o.subject}</span>
              </li>
            ))}
          </ul>
        </details>
      )}

      {/* Settings: owners, admins and managers */}
      {isManager && (
        <div className="mt-6 border-t border-gray-100 pt-5">
          <h3 className="text-base font-semibold text-gray-900 mb-3">Win-Back settings</h3>
          <div className="space-y-4">
            <label className="flex items-start gap-3">
              <input type="checkbox" className="mt-1" checked={form.winback_enabled} onChange={(e) => setForm({ ...form, winback_enabled: e.target.checked })} />
              <span>
                <span className="font-medium text-gray-900">Turn on the Win-Back Bot</span>
                <span className="block text-sm text-gray-600">Every morning, find customers who are due and write their follow-up email.</span>
              </span>
            </label>
            {form.winback_enabled && (
              <div className="ml-7 grid gap-4 sm:grid-cols-2">
                <label className="block text-sm text-gray-800">
                  Win-back discount
                  <span className="mt-1 flex items-center gap-2">
                    <input
                      type="number"
                      min={0}
                      max={50}
                      step={0.5}
                      inputMode="decimal"
                      className="w-24 border border-gray-300 rounded-lg px-2 py-1"
                      value={form.winback_discount_pct}
                      onChange={(e) => setForm({ ...form, winback_discount_pct: Number(e.target.value) })}
                    />
                    % off the project
                  </span>
                  <span className="block text-xs text-gray-500 mt-1">0 for no discount. Up to 50%.</span>
                </label>
                <label className="block text-sm text-gray-800">
                  Offer good for
                  <select className="mt-1 block border border-gray-300 rounded-lg px-2 py-1" value={form.winback_offer_days} onChange={(e) => setForm({ ...form, winback_offer_days: Number(e.target.value) })}>
                    {[14, 21, 30, 45, 60, 90].map((d) => <option key={d} value={d}>{d} days after the email</option>)}
                  </select>
                </label>
                <label className="block text-sm text-gray-800">
                  Reach out after
                  <select className="mt-1 block border border-gray-300 rounded-lg px-2 py-1" value={form.winback_after_days} onChange={(e) => setForm({ ...form, winback_after_days: Number(e.target.value) })}>
                    {[[30, '1 month'], [60, '2 months'], [90, '3 months'], [120, '4 months'], [180, '6 months'], [270, '9 months'], [365, '12 months']].map(([d, l]) => (
                      <option key={d} value={d}>{l} with no activity</option>
                    ))}
                  </select>
                </label>
                <label className="block text-sm text-gray-800">
                  Email the same customer again after
                  <select className="mt-1 block border border-gray-300 rounded-lg px-2 py-1" value={form.winback_repeat_days} onChange={(e) => setForm({ ...form, winback_repeat_days: Number(e.target.value) })}>
                    {[[90, '3 months'], [180, '6 months'], [365, '12 months'], [730, '2 years']].map(([d, l]) => <option key={d} value={d}>{l}</option>)}
                  </select>
                </label>
                <label className="block text-sm text-gray-800">
                  Most emails per day
                  <select className="mt-1 block border border-gray-300 rounded-lg px-2 py-1" value={form.winback_max_per_run} onChange={(e) => setForm({ ...form, winback_max_per_run: Number(e.target.value) })}>
                    {[5, 10, 25, 50, 100].map((n) => <option key={n} value={n}>{n}</option>)}
                  </select>
                </label>
                <label className="flex items-start gap-3 text-sm text-gray-800 sm:col-span-2">
                  <input type="checkbox" className="mt-1" checked={form.winback_include_stalled} onChange={(e) => setForm({ ...form, winback_include_stalled: e.target.checked })} />
                  <span>Also include current customers who have gone quiet with no project yet (not only lost and declined ones)</span>
                </label>
                <label className="flex items-start gap-3 text-sm text-gray-800 sm:col-span-2">
                  <input type="checkbox" className="mt-1" checked={form.winback_auto_send} onChange={(e) => setForm({ ...form, winback_auto_send: e.target.checked })} />
                  <span>
                    Send automatically, without review
                    <span className="block text-xs text-gray-500">Off: emails wait here for someone to read and send them (recommended to start). On: they go out each morning at about 10 a.m. Eastern.</span>
                  </span>
                </label>
              </div>
            )}
          </div>
          <p className="text-xs text-gray-500 mt-4">
            Emails come from your company name, replies go to the customer's rep, and each email has an unsubscribe link. Customers who unsubscribe are never emailed by the bot again.
            Customers with a signed project, a live insurance job or an appointment coming up are left out. A change to the discount applies to emails written after you save.
          </p>
          <button className={`${primary} mt-4`} onClick={() => save.mutate()} disabled={save.isPending}>
            {save.isPending && <Loader2 size={14} className="animate-spin" />} Save Win-Back settings
          </button>
        </div>
      )}
    </section>
  );
}
