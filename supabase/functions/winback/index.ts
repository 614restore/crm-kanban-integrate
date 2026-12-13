// winback: the Win-Back Bot.
//
//   POST {action:"run"}                       daily from pg_cron (x-ai-bots-secret), or "Run now" by an owner,
//                                             admin or manager for their own company ({company_id}).
//   POST {action:"send", company_id, ids}     a signed-in team member sends drafts they have read.
//   GET/POST ?unsubscribe=<token>             the link in every email; the customer is never emailed again.
//
// A run: (1) marks customers who signed after a win-back email as recovered, (2) finds customers who never
// went ahead with a project and have been quiet for the company's chosen time (see _shared/winback.ts),
// (3) writes an email for each (the company's AI key, best reader first, or a plain template), with the
// manager-set discount and its end date, and (4) leaves them for review, or sends them when the company
// turned on automatic sending.
//
// Deploy with verify_jwt off: the cron job and the unsubscribe link carry no user token. Every entry point
// checks its own caller below.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { askText, AIRateLimitError } from '../_shared/aiText.ts';
import {
  assessWinback,
  fallbackWinback,
  isEmail,
  parseWinbackDraft,
  REASON_LABEL,
  WINBACK_SYSTEM,
  winbackHtml,
  winbackPrompt,
  winbackText,
  type WinbackActivity,
  type WinbackCustomer,
} from '../_shared/winback.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-ai-bots-secret',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? '';
const admin = createClient(SUPABASE_URL, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '', {
  auth: { autoRefreshToken: false, persistSession: false },
});

const DAY_MS = 86_400_000;
const MAX_AI_DRAFTS = 15;
const DRAFT_MAX_AGE_DAYS = 14; // older drafts are rewritten so the offer date stays fresh
const MANAGER_ROLES = ['owner', 'admin', 'manager', 'sales_manager', 'production_manager'];
const NO_SEND_ROLES = ['canvasser', 'canvas', 'subcontractor', 'field_contractor'];

interface Settings {
  company_id: string;
  winback_enabled: boolean;
  winback_discount_pct: number;
  winback_after_days: number;
  winback_offer_days: number;
  winback_repeat_days: number;
  winback_include_stalled: boolean;
  winback_auto_send: boolean;
  winback_max_per_run: number;
}

interface Company {
  id: string;
  name: string | null;
  address: string | null;
  city: string | null;
  state: string | null;
  zip: string | null;
  phone: string | null;
  email: string | null;
  logo_url: string | null;
  quote_primary_color: string | null;
  quote_sender_name: string | null;
  quote_sender_email: string | null;
  quote_reply_to_email: string | null;
}

interface Member {
  id: string;
  user_id: string | null;
  role: string;
  full_name: string | null;
  email: string | null;
}

interface Key {
  provider: string;
  api_key: string;
  model: string;
}

const RANK: Record<string, number> = { google: 0, anthropic: 1, openai: 2, groq: 3 };
const DEFAULT_MODEL: Record<string, string> = {
  google: 'gemini-2.5-flash',
  anthropic: 'claude-sonnet-4-5',
  openai: 'gpt-4.1-mini',
  groq: 'openai/gpt-oss-120b',
};

/** The company's AI keys, best writer first (the same order as the scope reader). */
async function companyKeys(companyId: string): Promise<Key[]> {
  const { data } = await admin
    .from('ai_configurations')
    .select('provider, api_key, model, enabled, vision_provider, vision_api_key, vision_model')
    .eq('company_id', companyId)
    .maybeSingle();
  if (!data || data.enabled === false) return [];
  const keys: Key[] = [];
  for (const [p, k, m] of [
    [data.provider, data.api_key, data.model],
    [data.vision_provider, data.vision_api_key, data.vision_model],
  ] as [string | null, string | null, string | null][]) {
    if (!p || !(p in RANK) || !k) continue;
    if (keys.some((x) => x.provider === p && x.api_key === k)) continue;
    keys.push({ provider: p, api_key: k, model: m || DEFAULT_MODEL[p] });
  }
  return keys.sort((a, b) => RANK[a.provider] - RANK[b.provider]);
}

const maxIso = (a?: string | null, b?: string | null): string | null => {
  if (!a) return b ?? null;
  if (!b) return a;
  return Date.parse(a) >= Date.parse(b) ? a : b;
};

const longDate = (d: Date) => d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'America/New_York' });

/** Contract value of a signed quote: the tier the customer chose. */
function quoteValue(q: Record<string, any>): number {
  const manual = q.use_manual_totals === true;
  const pick = (t: string) => {
    const calc = Number(q[`${t}_total`]) || 0;
    const m = q[`manual_${t}_total`];
    return manual && m != null ? Number(m) || 0 : calc;
  };
  const tier = String(q.selected_tier ?? '').toLowerCase();
  if (['good', 'better', 'best'].includes(tier)) return pick(tier);
  if (q.include_best !== false && pick('best')) return pick('best');
  if (q.include_better !== false && pick('better')) return pick('better');
  return pick('good');
}

const fromAddress = () => {
  const raw = Deno.env.get('ALERT_FROM_EMAIL') ?? Deno.env.get('FROM_EMAIL') ?? '';
  const m = raw.match(/<([^>]+)>/);
  return (m ? m[1] : raw).trim();
};

// ── Sending ───────────────────────────────────────────────────────────────────

async function sendOne(
  row: Record<string, any>,
  company: Company,
  members: Member[],
  senderMemberId: string | null,
): Promise<{ ok: boolean; error?: string }> {
  const resendKey = Deno.env.get('RESEND_API_KEY');
  const from = fromAddress();
  if (!resendKey || !from) return { ok: false, error: 'Email is not set up on the server (RESEND_API_KEY / ALERT_FROM_EMAIL).' };

  // Re-check at send time: the customer may have unsubscribed, changed email, or signed since the draft.
  const { data: cust } = await admin.from('customers').select('email, email_opt_out').eq('id', row.customer_id).maybeSingle();
  if (!cust || cust.email_opt_out) {
    await admin.from('winback_outreach').update({ status: 'skipped', error: 'Customer unsubscribed.' }).eq('id', row.id);
    return { ok: false, error: 'This customer unsubscribed.' };
  }
  const to = isEmail(cust.email) ? cust.email.trim() : null;
  if (!to) return { ok: false, error: 'This customer has no valid email address.' };
  if (row.discount_pct > 0 && row.offer_expires_at && Date.parse(row.offer_expires_at) < Date.now() + 3 * DAY_MS) {
    return { ok: false, error: 'The offer date in this draft has nearly passed. Run the bot again to refresh it.' };
  }

  const rep = members.find((m) => m.id === row.assigned_to) ?? null;
  const sender = members.find((m) => m.id === senderMemberId) ?? null;
  const replyTo = [rep?.email, sender?.email, company.quote_reply_to_email, company.quote_sender_email, company.email].find(
    (e): e is string => isEmail(e),
  );
  const companyName = company.name || 'Our team';
  const addressLine = [company.address, [company.city, company.state].filter(Boolean).join(', '), company.zip]
    .filter((x) => x && String(x).trim())
    .join(' ');
  const unsubscribeUrl = `${SUPABASE_URL}/functions/v1/winback?unsubscribe=${row.unsubscribe_token}`;
  const frame = {
    companyName,
    companyAddress: addressLine || null,
    companyPhone: company.phone,
    logoUrl: company.logo_url,
    color: company.quote_primary_color,
    discountPct: Number(row.discount_pct) || 0,
    offerExpires: row.offer_expires_at ? longDate(new Date(row.offer_expires_at)) : null,
    unsubscribeUrl,
  };

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${resendKey}` },
    body: JSON.stringify({
      from: `${(company.quote_sender_name || companyName).replace(/[<>"]/g, '')} <${from}>`,
      to: [to],
      ...(replyTo ? { reply_to: replyTo } : {}),
      subject: row.subject,
      html: winbackHtml(row.body, frame),
      text: winbackText(row.body, frame),
      headers: {
        'List-Unsubscribe': `<${unsubscribeUrl}>`,
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      },
    }),
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) {
    const error = String(out?.message || out?.error || `Email service error (${res.status})`).slice(0, 300);
    await admin.from('winback_outreach').update({ status: 'failed', error }).eq('id', row.id);
    return { ok: false, error };
  }

  const sentAt = new Date().toISOString();
  await admin
    .from('winback_outreach')
    .update({ status: 'sent', sent_at: sentAt, sent_by: senderMemberId, email_to: to, error: null })
    .eq('id', row.id);

  // On the customer's timeline, so the rep sees it was sent.
  const author = sender ?? rep ?? members.find((m) => m.role === 'owner') ?? members[0];
  if (author) {
    const offer = row.discount_pct > 0 ? ` Offer: ${row.discount_pct}% off until ${frame.offerExpires}.` : '';
    await admin.from('notes').insert({
      company_id: company.id,
      entity_type: 'customer',
      entity_id: row.customer_id,
      author_id: author.id,
      body: `Win-back email sent${senderMemberId ? '' : ' automatically'}: "${row.subject}".${offer}`,
      tags: ['win-back'],
    });
  }
  return { ok: true };
}

// ── A company's run ───────────────────────────────────────────────────────────

async function loadCompany(companyId: string) {
  const [{ data: company }, { data: memberRows }] = await Promise.all([
    admin
      .from('companies')
      .select('id, name, address, city, state, zip, phone, email, logo_url, quote_primary_color, quote_sender_name, quote_sender_email, quote_reply_to_email')
      .eq('id', companyId)
      .maybeSingle(),
    admin.from('team_members').select('id, user_id, role, full_name, email').eq('company_id', companyId).eq('is_active', true),
  ]);
  return { company: company as Company | null, members: (memberRows ?? []) as Member[] };
}

async function runCompany(s: Settings) {
  const cid = s.company_id;
  const now = new Date();
  const { company, members } = await loadCompany(cid);
  if (!company) return { company_id: cid, error: 'Company not found' };

  const [custRes, quoteRes, noteRes, apptRes, outRes] = await Promise.all([
    admin
      .from('customers')
      .select('id, first_name, last_name, email, email_opt_out, status, pipeline_stage, is_retail, is_archived, claim_denied, contingency_signed_at, contingency_cancel_signed_at, project_type, created_at, status_changed_at, assigned_to')
      .eq('company_id', cid)
      .limit(10000),
    admin
      .from('quotes')
      .select('id, customer_id, status, signed_at, contingency_signed_at, created_at, updated_at, sent_at, viewed_at, is_inspection_report, selected_tier, good_total, better_total, best_total, use_manual_totals, manual_good_total, manual_better_total, manual_best_total, include_better, include_best')
      .eq('company_id', cid)
      .not('customer_id', 'is', null)
      .limit(20000),
    admin
      .from('notes')
      .select('entity_id, created_at')
      .eq('company_id', cid)
      .eq('entity_type', 'customer')
      .gte('created_at', new Date(now.getTime() - 730 * DAY_MS).toISOString())
      .limit(50000),
    admin.from('appointments').select('customer_id, start_time').eq('company_id', cid).not('customer_id', 'is', null).limit(50000),
    admin.from('winback_outreach').select('id, customer_id, status, created_at, sent_at').eq('company_id', cid).limit(50000),
  ]);
  for (const r of [custRes, quoteRes, noteRes, apptRes, outRes]) if (r.error) throw new Error(r.error.message);

  // 1. Recovered: a customer who signed (or signed a contingency) after a win-back email.
  const quotesByCustomer = new Map<string, Record<string, any>[]>();
  for (const q of quoteRes.data ?? []) {
    const list = quotesByCustomer.get(q.customer_id) ?? [];
    list.push(q);
    quotesByCustomer.set(q.customer_id, list);
  }
  let recovered = 0;
  for (const o of (outRes.data ?? []).filter((x) => x.status === 'sent' && x.sent_at)) {
    const won = (quotesByCustomer.get(o.customer_id) ?? [])
      .filter((q) => !q.is_inspection_report)
      .map((q) => ({ q, at: maxIso(q.signed_at, q.contingency_signed_at) }))
      .filter((x) => x.at && Date.parse(x.at) > Date.parse(o.sent_at!))
      .sort((a, b) => Date.parse(a.at!) - Date.parse(b.at!))[0];
    if (!won) continue;
    await admin
      .from('winback_outreach')
      .update({ status: 'recovered', recovered_at: won.at, recovered_quote_id: won.q.id, recovered_value: quoteValue(won.q) })
      .eq('id', o.id);
    recovered += 1;
  }

  // 2. Old drafts are rewritten so the offer end date is never stale.
  const stale = (outRes.data ?? [])
    .filter((x) => x.status === 'draft' && now.getTime() - Date.parse(x.created_at) > DRAFT_MAX_AGE_DAYS * DAY_MS)
    .map((x) => x.id);
  if (stale.length) await admin.from('winback_outreach').delete().in('id', stale);

  // 3. Activity per customer.
  const activity = new Map<string, WinbackActivity>();
  const get = (id: string) => {
    let a = activity.get(id);
    if (!a) activity.set(id, (a = {}));
    return a;
  };
  for (const [cust, qs] of quotesByCustomer) {
    const a = get(cust);
    for (const q of qs) {
      if (q.is_inspection_report) {
        a.lastActivityAt = maxIso(a.lastActivityAt, q.created_at);
        continue;
      }
      a.hasQuote = true;
      if (q.status === 'signed' || q.signed_at) a.hasSignedQuote = true;
      a.lastActivityAt = maxIso(a.lastActivityAt, maxIso(maxIso(q.updated_at, q.created_at), maxIso(q.sent_at, q.viewed_at)));
    }
  }
  for (const n of noteRes.data ?? []) get(n.entity_id).lastActivityAt = maxIso(get(n.entity_id).lastActivityAt, n.created_at);
  for (const ap of apptRes.data ?? []) {
    // An appointment still to come means someone is already on it.
    if (Date.parse(ap.start_time) > now.getTime()) get(ap.customer_id).lastActivityAt = now.toISOString();
    else get(ap.customer_id).lastActivityAt = maxIso(get(ap.customer_id).lastActivityAt, ap.start_time);
  }

  // 4. Who is due: not already drafted, and not contacted (or skipped) within the repeat window.
  const repeatFrom = now.getTime() - s.winback_repeat_days * DAY_MS;
  const keptDrafts = new Set((outRes.data ?? []).filter((x) => x.status === 'draft' && !stale.includes(x.id)).map((x) => x.customer_id));
  const recent = new Set(
    (outRes.data ?? [])
      .filter((x) => x.status !== 'draft' && Date.parse(x.sent_at ?? x.created_at) >= repeatFrom)
      .map((x) => x.customer_id),
  );
  const due = ((custRes.data ?? []) as WinbackCustomer[])
    .filter((c) => !keptDrafts.has(c.id) && !recent.has(c.id))
    .map((c) => ({ c, f: assessWinback(c, activity.get(c.id) ?? {}, now, { afterDays: s.winback_after_days, includeStalled: s.winback_include_stalled }) }))
    .filter((x): x is { c: WinbackCustomer; f: NonNullable<typeof x.f> } => !!x.f)
    // Freshest losses first: they are the likeliest to come back.
    .sort((a, b) => a.f.daysQuiet - b.f.daysQuiet)
    .slice(0, s.winback_max_per_run);

  // 5. Write the emails.
  const keys = await companyKeys(cid);
  let aiBudget = keys.length ? MAX_AI_DRAFTS : 0;
  let aiUsed = false;
  const discount = Number(s.winback_discount_pct) || 0;
  const expires = new Date(now.getTime() + s.winback_offer_days * DAY_MS);
  const companyName = company.name || 'our team';
  const created: Record<string, any>[] = [];

  for (const { c, f } of due) {
    const rep = members.find((m) => m.id === c.assigned_to) ?? null;
    const facts = {
      firstName: (c.first_name ?? '').trim(),
      companyName,
      repName: rep?.full_name ?? company.quote_sender_name ?? null,
      projectType: c.project_type,
      reason: f.reason,
      discountPct: discount,
      offerExpires: longDate(expires),
    };
    let draft: { subject: string; body: string } | null = null;
    for (const k of aiBudget > 0 ? keys : []) {
      try {
        aiBudget -= 1;
        draft = parseWinbackDraft(await askText(k.provider, k.api_key, k.model, WINBACK_SYSTEM, winbackPrompt(facts), 700));
        if (draft) {
          aiUsed = true;
          break;
        }
      } catch (err) {
        console.error(`[winback] ${k.provider} draft failed:`, err instanceof Error ? err.message : err);
        if (err instanceof AIRateLimitError) continue; // try the next key
      }
    }
    // A discount the AI left out (or changed) would make the email and the offer box disagree.
    if (draft && discount > 0 && !draft.body.includes(`${discount}%`) && !draft.body.includes(`${Math.round(discount)}%`)) draft = null;
    if (draft && discount === 0 && /\d+\s*%/.test(draft.body)) draft = null;
    draft ??= fallbackWinback(facts);

    const { data: row, error } = await admin
      .from('winback_outreach')
      .insert({
        company_id: cid,
        customer_id: c.id,
        assigned_to: c.assigned_to,
        reason: f.reason,
        reason_detail: f.detail,
        days_quiet: f.daysQuiet,
        email_to: c.email!.trim(),
        subject: draft.subject,
        body: draft.body,
        discount_pct: discount,
        offer_expires_at: discount > 0 ? expires.toISOString() : null,
      })
      .select('*')
      .single();
    if (error) {
      if (error.code !== '23505') console.error('[winback] could not save draft:', error.message);
      continue;
    }
    created.push(row);
  }

  // 6. Send now, or tell the managers there is something to review.
  let sent = 0;
  if (s.winback_auto_send) {
    for (const row of created) if ((await sendOne(row, company, members, null)).ok) sent += 1;
  } else if (created.length) {
    const rows = members
      .filter((m) => m.user_id && MANAGER_ROLES.includes(m.role))
      .map((m) => ({
        user_id: m.user_id,
        company_id: cid,
        type: 'winback_drafts',
        title: created.length === 1 ? '1 win-back email to review' : `${created.length} win-back emails to review`,
        message: 'Past customers who never went ahead have follow-up emails ready. Open AI Bots to read and send them.',
        data: { count: created.length },
        read: false,
      }));
    if (rows.length) {
      const { error } = await admin.from('notifications').insert(rows);
      if (error) console.error('[winback] notifications failed:', error.message);
    }
  }

  await admin.from('ai_bot_runs').insert({
    company_id: cid,
    bot: 'winback',
    checked: (custRes.data ?? []).length,
    created: created.length,
    ai_used: aiUsed,
  });
  return { company_id: cid, drafted: created.length, sent, recovered };
}

// ── Unsubscribe ───────────────────────────────────────────────────────────────

async function unsubscribe(token: string): Promise<string> {
  if (!/^[a-f0-9]{40,80}$/i.test(token)) return 'This unsubscribe link is not valid.';
  const { data: row } = await admin
    .from('winback_outreach')
    .select('customer_id, company_id')
    .eq('unsubscribe_token', token)
    .maybeSingle();
  if (!row) return 'This unsubscribe link is not valid.';
  await admin.from('customers').update({ email_opt_out: true, email_opt_out_at: new Date().toISOString() }).eq('id', row.customer_id);
  await admin.from('winback_outreach').update({ status: 'skipped', error: 'Customer unsubscribed.' }).eq('customer_id', row.customer_id).eq('status', 'draft');
  const { data: co } = await admin.from('companies').select('name').eq('id', row.company_id).maybeSingle();
  return `You're unsubscribed. ${co?.name ?? 'We'} will not send you any more follow-up emails.`;
}

// ── Entry point ───────────────────────────────────────────────────────────────

async function caller(req: Request, companyId: string | undefined) {
  const token = req.headers.get('Authorization')?.replace(/^Bearer\s+/i, '');
  if (!token || !companyId) return null;
  const { data: { user } } = await admin.auth.getUser(token);
  if (!user) return null;
  const { data: member } = await admin
    .from('team_members')
    .select('id, role')
    .eq('user_id', user.id)
    .eq('company_id', companyId)
    .eq('is_active', true)
    .maybeSingle();
  return member as { id: string; role: string } | null;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  const url = new URL(req.url);
  const unsub = url.searchParams.get('unsubscribe');
  if (unsub) {
    const message = await unsubscribe(unsub);
    // Plain text: Supabase serves function responses as text, and the message needs nothing more.
    return new Response(message, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }
  if (req.method !== 'POST') return json({ ok: false, error: 'POST only' }, 405);

  const body = (await req.json().catch(() => ({}))) as { action?: string; company_id?: string; ids?: string[] };

  if (body.action === 'send') {
    const member = await caller(req, body.company_id);
    if (!member || NO_SEND_ROLES.includes(member.role)) return json({ ok: false, error: 'Not allowed' }, 403);
    const ids = (Array.isArray(body.ids) ? body.ids : []).filter((x) => typeof x === 'string').slice(0, 100);
    if (!ids.length) return json({ ok: false, error: 'Nothing to send' }, 400);
    const { company, members } = await loadCompany(body.company_id!);
    if (!company) return json({ ok: false, error: 'Company not found' }, 404);
    const { data: rows, error } = await admin
      .from('winback_outreach')
      .select('*')
      .eq('company_id', body.company_id!)
      .in('id', ids)
      .in('status', ['draft', 'failed']);
    if (error) return json({ ok: false, error: error.message }, 500);
    const results = [];
    for (const row of rows ?? []) results.push({ id: row.id, ...(await sendOne(row, company, members, member.id)) });
    const failed = results.filter((r) => !r.ok);
    return json({ ok: failed.length === 0, sent: results.length - failed.length, failed });
  }

  // Run: the daily cron for every company that turned the bot on, or "Run now" for one company.
  let onlyCompany: string | null = null;
  const cronSecret = req.headers.get('x-ai-bots-secret');
  if (cronSecret) {
    const { data: ok } = await admin.rpc('ai_bots_secret_matches', { p_secret: cronSecret });
    if (ok !== true) return json({ ok: false, error: 'Not allowed' }, 401);
  } else {
    const member = await caller(req, body.company_id);
    if (!member || !MANAGER_ROLES.includes(member.role)) {
      return json({ ok: false, error: 'Only an owner, admin or manager can run the Win-Back Bot.' }, 403);
    }
    onlyCompany = body.company_id!;
  }

  let q = admin.from('ai_bot_settings').select('*').eq('winback_enabled', true);
  if (onlyCompany) q = q.eq('company_id', onlyCompany);
  const { data: all, error } = await q;
  if (error) return json({ ok: false, error: error.message }, 500);
  if (onlyCompany && !(all ?? []).length) return json({ ok: false, error: 'Turn the Win-Back Bot on and save first.' }, 400);

  const results = [];
  for (const s of (all ?? []) as Settings[]) {
    try {
      results.push(await runCompany(s));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error('[winback] run failed:', message);
      await admin.from('ai_bot_runs').insert({ company_id: s.company_id, bot: 'winback', error: message.slice(0, 500) });
      results.push({ company_id: s.company_id, error: message });
    }
  }
  return json({ ok: true, companies: results.length, results, reasons: REASON_LABEL });
});
