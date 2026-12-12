// ai-bots: the daily Pipeline Watchdog and the weekly lead-content drafter.
//
// Run once a day by pg_cron (migration 20261212_01_ai_bots.sql), which sends x-ai-bots-secret, checked
// against Vault. An owner or admin can also run it for their own company from the app ("Run now") with
// their sign-in token.
// Deploy with --no-verify-jwt: the cron job has no user token; both entry points are checked below.
//
// What it does NOT do: it never texts or emails a customer, never changes a customer's stage, and never
// posts anything anywhere. It writes nudges and drafts that people review.
//
// The company's own AI key (ai_configurations) is used for the drafts. Without a key the watchdog still
// runs, with plain template messages instead of AI-written ones.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { askText, AIRateLimitError } from '../_shared/aiText.ts';
import {
  assessCustomer,
  fallbackMessage,
  parseNudgeDraft,
  sortFindings,
  stageLabel,
  type Finding,
  type WatchActivity,
  type WatchCustomer,
} from '../_shared/pipelineWatch.ts';
import { buildPlan, channelGuide, parseDraft, type PlanItem } from '../_shared/leadContent.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-ai-bots-secret',
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

const MAX_NUDGES_PER_COMPANY = 40;
const MAX_AI_DRAFTS_PER_RUN = 15;
const DAY_MS = 86_400_000;

const admin = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '', {
  auth: { autoRefreshToken: false, persistSession: false },
});

interface Settings {
  company_id: string;
  pipeline_bot_enabled: boolean;
  draft_followups: boolean;
  pipeline_stale_days: number | null;
  lead_bot_enabled: boolean;
  lead_posts_per_week: number;
  service_notes: string | null;
  last_content_at: string | null;
}

interface AIConfig {
  provider: string;
  api_key: string;
  model: string;
}

interface Member {
  id: string;
  user_id: string | null;
  role: string;
  full_name: string | null;
}

async function companyAIConfig(companyId: string): Promise<AIConfig | null> {
  const { data } = await admin
    .from('ai_configurations')
    .select('provider, api_key, model, enabled')
    .eq('company_id', companyId)
    .maybeSingle();
  if (!data?.api_key || data.enabled === false) return null;
  return { provider: data.provider, api_key: data.api_key, model: data.model };
}

const maxIso = (a?: string | null, b?: string | null): string | null => {
  if (!a) return b ?? null;
  if (!b) return a;
  return Date.parse(a) >= Date.parse(b) ? a : b;
};

// ── Pipeline Watchdog ─────────────────────────────────────────────────────────

const NUDGE_SYSTEM =
  'You help a roofing and exterior contractor\'s sales rep follow up with a customer whose job has gone quiet. ' +
  'Reply with ONE JSON object and nothing else: {"reason": string, "next_step": string, "channel": "sms" | "email", "message": string}. ' +
  '"reason" is one plain sentence on why this customer likely stalled. "next_step" is one concrete action for the rep. ' +
  '"message" is a short, warm, professional note from the rep to the customer (under 300 characters, no emojis), ' +
  'or an empty string when the next step is internal. Never invent prices, dates, guarantees, links, phone numbers or ' +
  'email addresses. Never mention AI. Use only the facts given.';

async function runPipeline(
  s: Settings,
  company: { name: string | null },
  ai: AIConfig | null,
  members: Member[],
): Promise<{ checked: number; created: number; aiUsed: boolean }> {
  const now = new Date();
  const cid = s.company_id;

  const { data: custRows, error: custErr } = await admin
    .from('customers')
    .select('id, first_name, last_name, pipeline_stage, assigned_to, created_at, status_changed_at, project_type')
    .eq('company_id', cid)
    .neq('is_archived', true)
    .or('pipeline_stage.is.null,pipeline_stage.not.in.(closed,lost)')
    .limit(2000);
  if (custErr) throw new Error(`customers: ${custErr.message}`);
  const customers = (custRows ?? []) as (WatchCustomer & { project_type: string | null })[];

  const since = new Date(now.getTime() - 90 * DAY_MS).toISOString();
  const [notes, quotes, appts] = await Promise.all([
    admin.from('notes').select('entity_id, created_at').eq('company_id', cid).eq('entity_type', 'customer').gte('created_at', since).limit(20000),
    admin.from('quotes').select('customer_id, status, sent_at, viewed_at, created_at, updated_at, is_inspection_report').eq('company_id', cid).not('customer_id', 'is', null).order('created_at', { ascending: false }).limit(10000),
    admin.from('appointments').select('customer_id, start_time').eq('company_id', cid).not('customer_id', 'is', null).gte('start_time', since).limit(20000),
  ]);
  for (const r of [notes, quotes, appts]) if (r.error) throw new Error(r.error.message);

  const activity = new Map<string, WatchActivity>();
  const get = (id: string): WatchActivity => {
    let a = activity.get(id);
    if (!a) activity.set(id, (a = {}));
    return a;
  };
  for (const n of notes.data ?? []) {
    const a = get(n.entity_id);
    a.lastNoteAt = maxIso(a.lastNoteAt, n.created_at);
  }
  for (const q of quotes.data ?? []) {
    const a = get(q.customer_id);
    a.lastQuoteAt = maxIso(a.lastQuoteAt, maxIso(maxIso(q.updated_at, q.created_at), maxIso(q.sent_at, q.viewed_at)));
    // Quotes come newest first: the first real quote is the one the advice is about.
    if (!a.quote && !q.is_inspection_report) a.quote = { status: q.status, sent_at: q.sent_at, viewed_at: q.viewed_at };
  }
  for (const ap of appts.data ?? []) {
    const a = get(ap.customer_id);
    if (Date.parse(ap.start_time) >= now.getTime()) a.hasUpcomingAppointment = true;
    else a.lastPastAppointmentAt = maxIso(a.lastPastAppointmentAt, ap.start_time);
  }

  const findings: { f: Finding; c: WatchCustomer & { project_type: string | null } }[] = [];
  for (const c of customers) {
    const f = assessCustomer(c, activity.get(c.id) ?? {}, now, s.pipeline_stale_days);
    if (f) findings.push({ f, c });
  }
  const ordered = sortFindings(findings.map((x) => ({ ...x, severity: x.f.severity, daysIdle: x.f.daysIdle }))).slice(0, MAX_NUDGES_PER_COMPANY);

  // Nudges already open for these customers keep their draft; only new ones cost an AI call.
  const { data: openRows } = await admin.from('pipeline_nudges').select('id, customer_id, drafted_message').eq('company_id', cid).eq('status', 'open');
  const open = new Map((openRows ?? []).map((r) => [r.customer_id as string, r]));

  let aiUsed = false;
  let aiBudget = ai && s.draft_followups ? MAX_AI_DRAFTS_PER_RUN : 0;
  const created: { c: WatchCustomer; f: Finding }[] = [];

  for (const { f, c } of ordered) {
    const existing = open.get(c.id);
    if (existing) {
      await admin
        .from('pipeline_nudges')
        .update({ days_idle: f.daysIdle, stage: f.stage, reason: f.reason, suggested_action: f.suggestedAction })
        .eq('id', existing.id);
      continue;
    }

    let reason = f.reason;
    let next = f.suggestedAction;
    let message: string | null = null;
    let channel: 'sms' | 'email' | null = null;

    if (s.draft_followups && f.wantsCustomerMessage) {
      if (aiBudget > 0 && ai) {
        try {
          aiBudget -= 1;
          const raw = await askText(
            ai.provider,
            ai.api_key,
            ai.model,
            NUDGE_SYSTEM,
            [
              `Company: ${company.name ?? 'our company'}`,
              `Customer first name: ${c.first_name}`,
              `Project: ${c.project_type ?? 'not specified'}`,
              `Pipeline stage: ${stageLabel(f.stage)}`,
              `Days with no activity: ${f.daysIdle}`,
              `What the system found: ${f.reason}`,
              `Suggested next step: ${f.suggestedAction}`,
            ].join('\n'),
          );
          aiUsed = true;
          const d = parseNudgeDraft(raw);
          if (d) {
            reason = d.reason ?? reason;
            next = d.next_step ?? next;
            if (d.message) {
              message = d.message;
              channel = d.channel ?? 'sms';
            }
          }
        } catch (err) {
          console.error('[ai-bots] nudge draft failed:', err instanceof Error ? err.message : err);
          // A usage limit will not clear within this run: stop asking and use templates for the rest.
          if (err instanceof AIRateLimitError) aiBudget = 0;
        }
      }
      if (!message) {
        const fb = fallbackMessage(c.first_name, f, company.name ?? '');
        if (fb) {
          message = fb.message;
          channel = fb.channel;
        }
      }
    }

    const { error: insErr } = await admin.from('pipeline_nudges').insert({
      company_id: cid,
      customer_id: c.id,
      assigned_to: c.assigned_to,
      stage: f.stage,
      days_idle: f.daysIdle,
      reason,
      suggested_action: next,
      drafted_message: message,
      draft_channel: channel,
    });
    if (insErr) {
      // The one-open-nudge-per-customer index can race with a manual run; that is not an error.
      if (insErr.code !== '23505') console.error('[ai-bots] could not save nudge:', insErr.message);
      continue;
    }
    created.push({ c, f });
  }

  // Customers that moved on (or were closed or archived) no longer need a nudge.
  const stillStale = new Set(ordered.map((x) => x.c.id));
  const resolve = (openRows ?? []).filter((r) => !stillStale.has(r.customer_id as string)).map((r) => r.id as string);
  if (resolve.length > 0) {
    await admin.from('pipeline_nudges').update({ status: 'done', resolved_at: now.toISOString() }).in('id', resolve);
  }

  await notifyReps(cid, created, members);
  return { checked: customers.length, created: created.length, aiUsed };
}

/** One notification per rep per run, covering only the nudges created now, so nobody is spammed. */
async function notifyReps(companyId: string, created: { c: WatchCustomer; f: Finding }[], members: Member[]) {
  if (created.length === 0) return;
  const byMember = new Map<string, typeof created>();
  const managers = members.filter((m) => m.user_id && ['owner', 'admin', 'manager'].includes(m.role));
  for (const item of created) {
    const owner = members.find((m) => m.id === item.c.assigned_to && m.user_id);
    const recipients = owner ? [owner] : managers; // unassigned customers go to the managers
    for (const r of recipients) {
      const list = byMember.get(r.id) ?? [];
      list.push(item);
      byMember.set(r.id, list);
    }
  }
  const rows = [...byMember.entries()].map(([memberId, items]) => {
    const m = members.find((x) => x.id === memberId)!;
    const top = sortFindings(items.map((i) => ({ ...i, severity: i.f.severity, daysIdle: i.f.daysIdle })))
      .slice(0, 3)
      .map((i) => `${i.c.first_name} ${i.c.last_name}`.trim());
    const more = items.length > 3 ? ` and ${items.length - 3} more` : '';
    return {
      user_id: m.user_id,
      company_id: companyId,
      type: 'pipeline_nudge',
      title: items.length === 1 ? '1 customer needs a follow-up' : `${items.length} customers need a follow-up`,
      message: `${top.join(', ')}${more} have gone quiet. Open AI Bots to see why and what to do next.`,
      data: { nudge_count: items.length },
      read: false,
    };
  });
  if (rows.length > 0) {
    const { error } = await admin.from('notifications').insert(rows);
    if (error) console.error('[ai-bots] notifications failed:', error.message);
  }
}

// ── Lead content ──────────────────────────────────────────────────────────────

const CONTENT_SYSTEM =
  'You write social media and review-request copy for a local roofing and exterior contractor. Reply with ONE JSON ' +
  'object and nothing else: {"title": string, "body": string}. Rules: write like a trustworthy local tradesperson, ' +
  'plain and specific, no hype. Never invent statistics, prices, discounts, guarantees, awards, licences, reviews, ' +
  'phone numbers, email addresses or links; the company adds its own contact details. Do not claim to be insured or ' +
  'licensed. Do not pressure or scare people, and never name a real person or business. Never mention AI. ' +
  'Hashtags only on Instagram.';

async function runLeadContent(
  s: Settings,
  company: { name: string | null; city: string | null; state: string | null },
  ai: AIConfig,
  force: boolean,
): Promise<{ created: number }> {
  const now = new Date();
  const gap = force ? 60 * 60 * 1000 : 6 * DAY_MS;
  if (s.last_content_at && now.getTime() - Date.parse(s.last_content_at) < gap) return { created: 0 };

  const weekAgo = new Date(now.getTime() - 7 * DAY_MS).toISOString();
  const { count: storms } = await admin
    .from('storm_alert_log')
    .select('id', { count: 'exact', head: true })
    .eq('company_id', s.company_id)
    .gte('created_at', weekAgo);
  const plan: PlanItem[] = buildPlan(s.lead_posts_per_week, now.getUTCMonth(), (storms ?? 0) > 0);

  const where = [company.city, company.state].filter(Boolean).join(', ');
  let created = 0;
  for (const item of plan) {
    try {
      const raw = await askText(
        ai.provider,
        ai.api_key,
        ai.model,
        CONTENT_SYSTEM,
        [
          `Company: ${company.name ?? 'a local contractor'}`,
          where ? `Area: ${where}` : null,
          s.service_notes ? `About the company, in their words: ${s.service_notes}` : null,
          `Piece to write: ${item.kind.replace(/_/g, ' ')}`,
          `Topic: ${item.topic}`,
          `Format: ${channelGuide(item.channel)}`,
          item.kind === 'review_request' ? 'This is a short message the company sends to a happy customer asking for a review. Do not offer anything in return.' : null,
          item.kind === 'reply_template' ? 'This is a reply the company can paste when someone asks for an estimate. Ask for the address and a good time for a free inspection.' : null,
        ].filter(Boolean).join('\n'),
        700,
      );
      const d = parseDraft(raw);
      if (!d) continue;
      const { error } = await admin.from('lead_content_drafts').insert({
        company_id: s.company_id,
        channel: item.channel,
        kind: item.kind,
        title: d.title,
        body: d.body,
      });
      if (!error) created += 1;
    } catch (err) {
      console.error('[ai-bots] content draft failed:', err instanceof Error ? err.message : err);
      if (err instanceof AIRateLimitError) break;
    }
  }
  if (created > 0) {
    await admin.from('ai_bot_settings').update({ last_content_at: now.toISOString() }).eq('company_id', s.company_id);
  }
  return { created };
}

// ── Entry point ───────────────────────────────────────────────────────────────

async function runCompany(s: Settings, force: boolean) {
  const [{ data: company }, { data: memberRows }, ai] = await Promise.all([
    admin.from('companies').select('name, city, state').eq('id', s.company_id).maybeSingle(),
    admin.from('team_members').select('id, user_id, role, full_name').eq('company_id', s.company_id).eq('is_active', true),
    companyAIConfig(s.company_id),
  ]);
  const co = { name: company?.name ?? null, city: company?.city ?? null, state: company?.state ?? null };
  const members = (memberRows ?? []) as Member[];
  const result: Record<string, unknown> = { company_id: s.company_id };

  if (s.pipeline_bot_enabled) {
    try {
      const r = await runPipeline(s, co, ai, members);
      result.pipeline = r;
      await admin.from('ai_bot_runs').insert({ company_id: s.company_id, bot: 'pipeline', checked: r.checked, created: r.created, ai_used: r.aiUsed });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error('[ai-bots] pipeline failed:', message);
      result.pipeline = { error: message };
      await admin.from('ai_bot_runs').insert({ company_id: s.company_id, bot: 'pipeline', error: message.slice(0, 500) });
    }
  }

  if (s.lead_bot_enabled) {
    if (!ai) {
      const message = 'No AI key is set up. Add one under Settings → AI Assistant to generate lead content.';
      result.lead_content = { error: message };
      await admin.from('ai_bot_runs').insert({ company_id: s.company_id, bot: 'lead_content', error: message });
    } else {
      try {
        const r = await runLeadContent(s, co, ai, force);
        result.lead_content = r;
        await admin.from('ai_bot_runs').insert({ company_id: s.company_id, bot: 'lead_content', created: r.created, ai_used: true });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error('[ai-bots] lead content failed:', message);
        result.lead_content = { error: message };
        await admin.from('ai_bot_runs').insert({ company_id: s.company_id, bot: 'lead_content', error: message.slice(0, 500) });
      }
    }
  }
  return result;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return json({ ok: false, error: 'POST only' }, 405);

  const body = (await req.json().catch(() => ({}))) as { company_id?: string };
  const cronSecret = req.headers.get('x-ai-bots-secret');
  let onlyCompany: string | null = null;
  let force = false;

  if (cronSecret) {
    const { data: ok } = await admin.rpc('ai_bots_secret_matches', { p_secret: cronSecret });
    if (ok !== true) return json({ ok: false, error: 'Not allowed' }, 401);
  } else {
    // "Run now" from the app: a signed-in owner or admin, for their own company only.
    const token = req.headers.get('Authorization')?.replace(/^Bearer\s+/i, '');
    if (!token || !body.company_id) return json({ ok: false, error: 'Not allowed' }, 401);
    const { data: { user } } = await admin.auth.getUser(token);
    if (!user) return json({ ok: false, error: 'Not allowed' }, 401);
    const { data: member } = await admin
      .from('team_members')
      .select('role')
      .eq('user_id', user.id)
      .eq('company_id', body.company_id)
      .eq('is_active', true)
      .maybeSingle();
    if (!member || !['owner', 'admin'].includes(member.role)) return json({ ok: false, error: 'Only an owner or admin can run the bots.' }, 403);
    onlyCompany = body.company_id;
    force = true;
  }

  let q = admin.from('ai_bot_settings').select('*').or('pipeline_bot_enabled.eq.true,lead_bot_enabled.eq.true');
  if (onlyCompany) q = q.eq('company_id', onlyCompany);
  const { data: all, error } = await q;
  if (error) return json({ ok: false, error: error.message }, 500);

  const results = [];
  for (const s of (all ?? []) as Settings[]) results.push(await runCompany(s, force));
  return json({ ok: true, companies: results.length, results });
});
