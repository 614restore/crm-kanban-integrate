import React, { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Bot, Check, Copy, Link2, Loader2, MessageSquare, Mail, Play, RefreshCw, TrendingUp, X } from 'lucide-react';
import { supabase } from '@/lib/supabase';
import { useAuth } from '@/lib/authContext';
import { useCRM } from '@/lib/crmStore';
import WinBackBotSection from './WinBackBotSection';

/*
 * AI Bots: the Pipeline Watchdog (customers whose job has gone quiet, with a suggested next step and a
 * drafted follow-up) and the lead-content drafter (posts and review requests to approve and post), plus
 * the secret link that web forms and ad lead-forms post new leads to.
 *
 * The bots never message a customer, move a customer or post anything themselves: this page is where a
 * person reads, copies and decides. They run once a day on the server (the ai-bots Edge Function).
 */

interface Settings {
  pipeline_bot_enabled: boolean;
  draft_followups: boolean;
  pipeline_stale_days: number | null;
  lead_bot_enabled: boolean;
  lead_posts_per_week: number;
  service_notes: string | null;
}

const DEFAULTS: Settings = {
  pipeline_bot_enabled: false,
  draft_followups: true,
  pipeline_stale_days: null,
  lead_bot_enabled: false,
  lead_posts_per_week: 3,
  service_notes: null,
};

interface Nudge {
  id: string;
  customer_id: string;
  assigned_to: string | null;
  stage: string | null;
  days_idle: number;
  reason: string;
  suggested_action: string | null;
  drafted_message: string | null;
  draft_channel: 'sms' | 'email' | null;
  customer: { id: string; first_name: string; last_name: string; phone: string | null; email: string | null } | null;
}

interface Draft {
  id: string;
  channel: string;
  kind: string;
  title: string;
  body: string;
  status: 'draft' | 'approved' | 'rejected' | 'posted';
}

interface Run {
  id: string;
  bot: 'pipeline' | 'lead_content';
  checked: number;
  created: number;
  error: string | null;
  created_at: string;
}

const STAGE_LABEL: Record<string, string> = {
  new_lead: 'New Lead', inspection_scheduled: 'Inspection Scheduled', adjuster_pending: 'Adjuster Pending',
  estimating: 'Estimating', quote_sent: 'Quote Sent', signed: 'Signed', scheduling_material: 'Scheduling & Materials',
  build: 'Build', final_walkthrough: 'Final Walkthrough', final_payment: 'Final Payment',
};
const CHANNEL_LABEL: Record<string, string> = {
  facebook: 'Facebook', instagram: 'Instagram', google_business: 'Google Business', nextdoor: 'Nextdoor', any: 'Any channel',
};
const KIND_LABEL: Record<string, string> = {
  post: 'Post', review_request: 'Review request', reply_template: 'Reply template', storm_post: 'Storm post',
};

async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast.success('Copied');
  } catch {
    toast.error('Could not copy. Select the text and copy it by hand.');
  }
}

const when = (iso: string) => new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

export default function AIBotsView() {
  const { profile } = useAuth();
  const { state, dispatch } = useCRM();
  const qc = useQueryClient();
  const companyId = profile?.company_id || state.companyId || null;
  const isAdmin = ['owner', 'admin'].includes(String(profile?.role ?? ''));
  const isManager = isAdmin || ['manager', 'sales_manager', 'production_manager'].includes(String(profile?.role ?? ''));
  const myMemberId = state.currentUser?.id ?? null;

  const settingsQ = useQuery({
    queryKey: ['ai-bots', 'settings', companyId],
    enabled: !!companyId,
    queryFn: async () => {
      const { data, error } = await supabase.from('ai_bot_settings').select('*').eq('company_id', companyId!).maybeSingle();
      if (error) throw error;
      return (data as Settings | null) ?? DEFAULTS;
    },
  });

  const nudgesQ = useQuery({
    queryKey: ['ai-bots', 'nudges', companyId],
    enabled: !!companyId,
    queryFn: async () => {
      const { data, error } = await supabase
        .from('pipeline_nudges')
        .select('id, customer_id, assigned_to, stage, days_idle, reason, suggested_action, drafted_message, draft_channel, customer:customers(id, first_name, last_name, phone, email)')
        .eq('company_id', companyId!)
        .eq('status', 'open')
        .order('days_idle', { ascending: false })
        .limit(200);
      if (error) throw error;
      return (data ?? []) as unknown as Nudge[];
    },
  });

  const draftsQ = useQuery({
    queryKey: ['ai-bots', 'drafts', companyId],
    enabled: !!companyId,
    queryFn: async () => {
      const { data, error } = await supabase
        .from('lead_content_drafts')
        .select('id, channel, kind, title, body, status')
        .eq('company_id', companyId!)
        .in('status', ['draft', 'approved'])
        .order('created_at', { ascending: false })
        .limit(100);
      if (error) throw error;
      return (data ?? []) as Draft[];
    },
  });

  const runsQ = useQuery({
    queryKey: ['ai-bots', 'runs', companyId],
    enabled: !!companyId,
    queryFn: async () => {
      const { data, error } = await supabase
        .from('ai_bot_runs')
        .select('id, bot, checked, created, error, created_at')
        .eq('company_id', companyId!)
        .order('created_at', { ascending: false })
        .limit(6);
      if (error) throw error;
      return (data ?? []) as Run[];
    },
  });

  const tokenQ = useQuery({
    queryKey: ['ai-bots', 'token', companyId],
    enabled: !!companyId && isAdmin,
    queryFn: async () => {
      const { data, error } = await supabase.from('ai_bot_secrets').select('lead_capture_token').eq('company_id', companyId!).maybeSingle();
      if (error) throw error;
      return (data?.lead_capture_token as string | undefined) ?? null;
    },
  });

  const refresh = () => qc.invalidateQueries({ queryKey: ['ai-bots'] });

  // ── Settings form ──
  const [form, setForm] = useState<Settings>(DEFAULTS);
  useEffect(() => {
    if (settingsQ.data) setForm(settingsQ.data);
  }, [settingsQ.data]);

  const saveSettings = useMutation({
    mutationFn: async () => {
      const { error } = await supabase.rpc('update_my_ai_bot_settings', {
        p_company_id: companyId,
        p_pipeline_enabled: form.pipeline_bot_enabled,
        p_draft_followups: form.draft_followups,
        p_stale_days: form.pipeline_stale_days,
        p_lead_enabled: form.lead_bot_enabled,
        p_posts_per_week: form.lead_posts_per_week,
        p_service_notes: form.service_notes,
      });
      if (error) throw error;
    },
    onSuccess: () => {
      toast.success('Bot settings saved');
      refresh();
    },
    onError: (e: Error) => toast.error(e.message || 'Could not save the settings.'),
  });

  const runNow = useMutation({
    mutationFn: async () => {
      const { data, error } = await supabase.functions.invoke('ai-bots', { body: { company_id: companyId } });
      if (error) throw error;
      if (!(data as { ok?: boolean })?.ok) throw new Error((data as { error?: string })?.error ?? 'The bots could not run.');
    },
    onSuccess: () => {
      toast.success('Bots ran. New items appear below.');
      refresh();
    },
    onError: (e: Error) => toast.error(e.message || 'The bots could not run.'),
  });

  const resolveNudge = useMutation({
    mutationFn: async (v: { id: string; status: 'done' | 'dismissed' }) => {
      const { error } = await supabase
        .from('pipeline_nudges')
        .update({ status: v.status, resolved_at: new Date().toISOString(), resolved_by: profile?.id ?? null })
        .eq('id', v.id);
      if (error) throw error;
    },
    onSuccess: refresh,
    onError: (e: Error) => toast.error(e.message || 'Could not update that.'),
  });

  const reviewDraft = useMutation({
    mutationFn: async (v: { id: string; status: 'approved' | 'rejected' | 'posted' }) => {
      const { error } = await supabase
        .from('lead_content_drafts')
        .update({ status: v.status, reviewed_by: profile?.id ?? null, reviewed_at: new Date().toISOString() })
        .eq('id', v.id);
      if (error) throw error;
    },
    onSuccess: refresh,
    onError: (e: Error) => toast.error(e.message || 'Could not update that.'),
  });

  const rotateToken = useMutation({
    mutationFn: async () => {
      const { error } = await supabase.rpc('rotate_lead_capture_token', { p_company_id: companyId });
      if (error) throw error;
    },
    onSuccess: () => {
      toast.success('New link created. Update it anywhere the old one was used.');
      refresh();
    },
    onError: (e: Error) => toast.error(e.message || 'Could not create the link.'),
  });

  // Reps see their own customers (and unassigned ones); managers see everyone's.
  const nudges = (nudgesQ.data ?? []).filter((n) => isManager || !n.assigned_to || n.assigned_to === myMemberId);
  const captureUrl = tokenQ.data ? `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/lead-capture?token=${tokenQ.data}` : null;
  const lastRun = (bot: Run['bot']) => runsQ.data?.find((r) => r.bot === bot);

  const card = 'bg-white rounded-xl border border-gray-200 p-5';
  const btn = 'inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-medium border border-gray-300 text-gray-700 hover:bg-gray-50 disabled:opacity-50';

  if (!companyId) return <div className="p-6 text-gray-500">Loading…</div>;

  return (
    <div className="p-4 sm:p-6 max-w-5xl mx-auto space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-2xl font-bold text-gray-900 flex items-center gap-2"><Bot className="text-blue-600" /> AI Bots</h1>
          <p className="text-gray-600 mt-1 text-sm">
            Helpers that run every morning. The Watchdog and lead content never message a customer or post anything: they find what needs attention and draft the words, and you decide. The Win-Back Bot emails past customers only when you send its emails, or when a manager turns on automatic sending.
          </p>
        </div>
        {isAdmin && (
          <button className={`${btn} bg-blue-600 border-blue-600 text-white hover:bg-blue-700`} onClick={() => runNow.mutate()} disabled={runNow.isPending}>
            {runNow.isPending ? <Loader2 size={16} className="animate-spin" /> : <Play size={16} />} Run now
          </button>
        )}
      </div>

      {/* Pipeline Watchdog */}
      <section className={card}>
        <div className="flex items-center justify-between gap-3 mb-3">
          <h2 className="text-lg font-semibold text-gray-900 flex items-center gap-2"><TrendingUp size={18} className="text-blue-600" /> Pipeline Watchdog</h2>
          <button className={btn} onClick={refresh} aria-label="Refresh"><RefreshCw size={14} /> Refresh</button>
        </div>
        {lastRun('pipeline') && (
          <p className="text-xs text-gray-500 mb-3">
            Last run {when(lastRun('pipeline')!.created_at)}:{' '}
            {lastRun('pipeline')!.error ? <span className="text-red-600">{lastRun('pipeline')!.error}</span> : `checked ${lastRun('pipeline')!.checked} customers, ${lastRun('pipeline')!.created} new follow-ups.`}
          </p>
        )}
        {nudgesQ.isLoading ? (
          <p className="text-gray-500 text-sm">Loading…</p>
        ) : nudges.length === 0 ? (
          <p className="text-gray-500 text-sm">
            {settingsQ.data?.pipeline_bot_enabled ? 'Nothing is stuck right now. Every customer has moved recently.' : 'Turn the Watchdog on below and it will check your pipeline every morning.'}
          </p>
        ) : (
          <ul className="space-y-3">
            {nudges.map((n) => {
              const name = n.customer ? `${n.customer.first_name} ${n.customer.last_name}`.trim() : 'Customer';
              const digits = (n.customer?.phone ?? '').replace(/[^\d+]/g, '');
              return (
                <li key={n.id} className="border border-gray-200 rounded-lg p-4">
                  <div className="flex flex-wrap items-center gap-2">
                    <button className="font-semibold text-blue-700 hover:underline" onClick={() => dispatch({ type: 'SELECT_CONTACT', payload: n.customer_id })}>{name}</button>
                    <span className="text-xs px-2 py-0.5 rounded-full bg-gray-100 text-gray-700">{STAGE_LABEL[n.stage ?? ''] ?? n.stage}</span>
                    <span className={`text-xs px-2 py-0.5 rounded-full ${n.days_idle >= 7 ? 'bg-red-100 text-red-700' : 'bg-amber-100 text-amber-800'}`}>{n.days_idle} days quiet</span>
                  </div>
                  <p className="text-sm text-gray-800 mt-2">{n.reason}</p>
                  {n.suggested_action && <p className="text-sm text-gray-600 mt-1"><strong>Next:</strong> {n.suggested_action}</p>}
                  {n.drafted_message && (
                    <div className="mt-3 bg-gray-50 border border-gray-200 rounded-lg p-3">
                      <p className="text-xs font-medium text-gray-500 mb-1">Drafted {n.draft_channel === 'email' ? 'email' : 'text'}. Read it and edit it before you send it.</p>
                      <p className="text-sm text-gray-900 whitespace-pre-wrap">{n.drafted_message}</p>
                      <div className="flex flex-wrap gap-2 mt-2">
                        <button className={btn} onClick={() => copyText(n.drafted_message!)}><Copy size={14} /> Copy</button>
                        {n.draft_channel !== 'email' && digits && (
                          <a className={btn} href={`sms:${digits}?body=${encodeURIComponent(n.drafted_message)}`}><MessageSquare size={14} /> Open in Messages</a>
                        )}
                        {n.customer?.email && (
                          <a className={btn} href={`mailto:${n.customer.email}?body=${encodeURIComponent(n.drafted_message)}`}><Mail size={14} /> Open in Mail</a>
                        )}
                      </div>
                    </div>
                  )}
                  <div className="flex flex-wrap gap-2 mt-3">
                    <button className={btn} onClick={() => resolveNudge.mutate({ id: n.id, status: 'done' })} disabled={resolveNudge.isPending}><Check size={14} /> Handled</button>
                    <button className={btn} onClick={() => resolveNudge.mutate({ id: n.id, status: 'dismissed' })} disabled={resolveNudge.isPending}><X size={14} /> Dismiss</button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {/* Lead content */}
      <section className={card}>
        <h2 className="text-lg font-semibold text-gray-900 mb-1">Lead content drafts</h2>
        <p className="text-sm text-gray-600 mb-3">Posts, review requests and reply templates written for your business. Copy one, add your phone number or link, and post it yourself.</p>
        {lastRun('lead_content') && (
          <p className="text-xs text-gray-500 mb-3">
            Last run {when(lastRun('lead_content')!.created_at)}:{' '}
            {lastRun('lead_content')!.error ? <span className="text-red-600">{lastRun('lead_content')!.error}</span> : `${lastRun('lead_content')!.created} new drafts.`}
          </p>
        )}
        {draftsQ.isLoading ? (
          <p className="text-gray-500 text-sm">Loading…</p>
        ) : (draftsQ.data ?? []).length === 0 ? (
          <p className="text-gray-500 text-sm">{settingsQ.data?.lead_bot_enabled ? 'No drafts waiting. New ones are written about once a week.' : 'Turn on lead content below to get a fresh batch every week.'}</p>
        ) : (
          <ul className="space-y-3">
            {draftsQ.data!.map((d) => (
              <li key={d.id} className="border border-gray-200 rounded-lg p-4">
                <div className="flex flex-wrap items-center gap-2 mb-1">
                  <span className="text-xs px-2 py-0.5 rounded-full bg-blue-100 text-blue-800">{CHANNEL_LABEL[d.channel] ?? d.channel}</span>
                  <span className="text-xs px-2 py-0.5 rounded-full bg-gray-100 text-gray-700">{KIND_LABEL[d.kind] ?? d.kind}</span>
                  {d.status === 'approved' && <span className="text-xs px-2 py-0.5 rounded-full bg-green-100 text-green-800">Approved</span>}
                </div>
                <p className="font-medium text-gray-900">{d.title}</p>
                <p className="text-sm text-gray-800 mt-1 whitespace-pre-wrap">{d.body}</p>
                <div className="flex flex-wrap gap-2 mt-3">
                  <button className={btn} onClick={() => copyText(d.body)}><Copy size={14} /> Copy</button>
                  {d.status === 'draft' && <button className={btn} onClick={() => reviewDraft.mutate({ id: d.id, status: 'approved' })}><Check size={14} /> Approve</button>}
                  <button className={btn} onClick={() => reviewDraft.mutate({ id: d.id, status: 'posted' })}>I posted it</button>
                  <button className={btn} onClick={() => reviewDraft.mutate({ id: d.id, status: 'rejected' })}><X size={14} /> Discard</button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* Win-Back Bot: managers and owners set it up; everyone sends their own customers' emails */}
      <WinBackBotSection
        companyId={companyId}
        isManager={isManager}
        myMemberId={myMemberId}
        onOpenCustomer={(id) => dispatch({ type: 'SELECT_CONTACT', payload: id })}
      />

      {/* Lead capture + settings: owners and admins */}
      {isAdmin ? (
        <>
          <section className={card}>
            <h2 className="text-lg font-semibold text-gray-900 flex items-center gap-2 mb-1"><Link2 size={18} className="text-blue-600" /> Lead capture link</h2>
            <p className="text-sm text-gray-600 mb-3">
              Post new leads to this link from your website form, or connect it through Zapier or Make to a Facebook or Google lead form. Each lead becomes a customer and your managers are notified. Anyone with the link can add leads, so keep it private.
            </p>
            {captureUrl ? (
              <div className="flex flex-wrap gap-2 items-center">
                <code className="flex-1 min-w-0 text-xs bg-gray-100 rounded-lg p-2 break-all">{captureUrl}</code>
                <button className={btn} onClick={() => copyText(captureUrl)}><Copy size={14} /> Copy</button>
                <button className={btn} onClick={() => { if (window.confirm('Make a new link? The old one stops working immediately.')) rotateToken.mutate(); }} disabled={rotateToken.isPending}>Replace link</button>
              </div>
            ) : (
              <button className={btn} onClick={() => rotateToken.mutate()} disabled={rotateToken.isPending || tokenQ.isLoading}>Create my link</button>
            )}
          </section>

          <section className={card}>
            <h2 className="text-lg font-semibold text-gray-900 mb-3">Bot settings</h2>
            <p className="text-xs text-gray-500 mb-4">Drafts use your company AI key (Settings → AI Assistant). Without one, the Watchdog still runs with simple template messages and lead content is not written.</p>
            <div className="space-y-4">
              <label className="flex items-start gap-3">
                <input type="checkbox" className="mt-1" checked={form.pipeline_bot_enabled} onChange={(e) => setForm({ ...form, pipeline_bot_enabled: e.target.checked })} />
                <span><span className="font-medium text-gray-900">Pipeline Watchdog</span><span className="block text-sm text-gray-600">Every morning, find customers who have gone quiet and tell the rep who owns them.</span></span>
              </label>
              {form.pipeline_bot_enabled && (
                <div className="ml-7 space-y-3">
                  <label className="flex items-center gap-3 text-sm text-gray-800">
                    <input type="checkbox" checked={form.draft_followups} onChange={(e) => setForm({ ...form, draft_followups: e.target.checked })} />
                    Write a follow-up text or email for the rep to review
                  </label>
                  <label className="flex flex-wrap items-center gap-2 text-sm text-gray-800">
                    Count a customer as quiet after
                    <select
                      className="border border-gray-300 rounded-lg px-2 py-1"
                      value={form.pipeline_stale_days ?? ''}
                      onChange={(e) => setForm({ ...form, pipeline_stale_days: e.target.value ? Number(e.target.value) : null })}
                    >
                      <option value="">a time that suits each stage</option>
                      {[2, 3, 5, 7, 10, 14].map((d) => <option key={d} value={d}>{d} days with no activity</option>)}
                    </select>
                  </label>
                </div>
              )}
              <label className="flex items-start gap-3">
                <input type="checkbox" className="mt-1" checked={form.lead_bot_enabled} onChange={(e) => setForm({ ...form, lead_bot_enabled: e.target.checked })} />
                <span><span className="font-medium text-gray-900">Lead content</span><span className="block text-sm text-gray-600">Each week, write social posts, a review request and a reply template for you to approve and post.</span></span>
              </label>
              {form.lead_bot_enabled && (
                <div className="ml-7 space-y-3">
                  <label className="flex items-center gap-2 text-sm text-gray-800">
                    Drafts per week
                    <select className="border border-gray-300 rounded-lg px-2 py-1" value={form.lead_posts_per_week} onChange={(e) => setForm({ ...form, lead_posts_per_week: Number(e.target.value) })}>
                      {[2, 3, 5, 7].map((n) => <option key={n} value={n}>{n}</option>)}
                    </select>
                  </label>
                  <label className="block text-sm text-gray-800">
                    About your business, in your words (services, areas, what makes you different)
                    <textarea
                      className="mt-1 w-full border border-gray-300 rounded-lg p-2 text-sm"
                      rows={3}
                      maxLength={600}
                      value={form.service_notes ?? ''}
                      onChange={(e) => setForm({ ...form, service_notes: e.target.value })}
                    />
                  </label>
                </div>
              )}
            </div>
            <div className="mt-5">
              <button className={`${btn} bg-blue-600 border-blue-600 text-white hover:bg-blue-700`} onClick={() => saveSettings.mutate()} disabled={saveSettings.isPending}>
                {saveSettings.isPending && <Loader2 size={14} className="animate-spin" />} Save settings
              </button>
            </div>
          </section>
        </>
      ) : (
        <p className="text-xs text-gray-500">An owner or admin turns the bots on and off.</p>
      )}
    </div>
  );
}
