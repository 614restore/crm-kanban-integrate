// lead-capture: inbound leads from a web form, a Facebook or Google lead-form connector, Zapier, Make...
//
//   POST https://<project>.supabase.co/functions/v1/lead-capture?token=<company token>
//   Body: JSON or a normal form post with name (or first_name/last_name), phone and/or email, and optionally
//         address, city, state, zip, project_type, source, message.
//
// The token is the company's secret (owners and admins see it in AI Bots and can replace it at any time).
// Deploy with --no-verify-jwt: callers are other services and web pages, not signed-in users.
//
// A new lead becomes a customer in the first pipeline stage and the company's managers are told. A person
// who is already a customer (same phone or email) is not duplicated: the managers and their rep are told
// that they got in touch again.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { isSpamTrap, normalizeLead, phoneDigits, phoneLikePattern } from '../_shared/leadCapture.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'content-type, x-lead-token',
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

const MAX_BODY_BYTES = 20_000;
const MAX_PER_HOUR = 100;

const admin = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '', {
  auth: { autoRefreshToken: false, persistSession: false },
});

async function readBody(req: Request): Promise<Record<string, unknown> | null> {
  const raw = await req.text();
  if (raw.length > MAX_BODY_BYTES) return null;
  const type = req.headers.get('content-type') ?? '';
  try {
    if (type.includes('application/x-www-form-urlencoded')) return Object.fromEntries(new URLSearchParams(raw));
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function tellManagers(companyId: string, repMemberId: string | null, title: string, message: string, customerId: string) {
  const { data: members } = await admin
    .from('team_members')
    .select('id, user_id, role')
    .eq('company_id', companyId)
    .eq('is_active', true)
    .not('user_id', 'is', null);
  const recipients = (members ?? []).filter((m) => m.id === repMemberId || ['owner', 'admin', 'manager'].includes(m.role));
  if (recipients.length === 0) return;
  const { error } = await admin.from('notifications').insert(
    recipients.map((m) => ({
      user_id: m.user_id,
      company_id: companyId,
      type: 'new_lead',
      title,
      message,
      related_type: 'customer',
      related_id: customerId,
      read: false,
    })),
  );
  if (error) console.error('[lead-capture] notification failed:', error.message);
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return json({ ok: false, error: 'POST only' }, 405);

  const token = new URL(req.url).searchParams.get('token') ?? req.headers.get('x-lead-token') ?? '';
  if (token.length < 32) return json({ ok: false, error: 'Invalid link.' }, 401);
  const { data: secret } = await admin.from('ai_bot_secrets').select('company_id').eq('lead_capture_token', token).maybeSingle();
  if (!secret) return json({ ok: false, error: 'Invalid link.' }, 401);
  const companyId = secret.company_id as string;

  const body = await readBody(req);
  if (!body) return json({ ok: false, error: 'Send JSON or a form post under 20 KB.' }, 400);

  // A filled-in hidden field means a spam bot: answer as if it worked, and save nothing.
  if (isSpamTrap(body)) return json({ ok: true });

  const result = normalizeLead(body);
  if (!result.ok) return json({ ok: false, error: result.error }, 422);
  const lead = result.lead;

  // A leaked link must not be able to flood the pipeline.
  const hourAgo = new Date(Date.now() - 3_600_000).toISOString();
  const { count } = await admin
    .from('customers')
    .select('id', { count: 'exact', head: true })
    .eq('company_id', companyId)
    .contains('tags', ['lead-capture'])
    .gte('created_at', hourAgo);
  if ((count ?? 0) >= MAX_PER_HOUR) return json({ ok: false, error: 'Too many leads right now. Try again later.' }, 429);

  // Already a customer? Same email, or same phone number however it was typed.
  const digits = phoneDigits(lead.phone);
  const pattern = phoneLikePattern(digits);
  const filters: string[] = [];
  if (lead.email) filters.push(`email.ilike.${lead.email.replace(/[,()*%]/g, '')}`);
  if (pattern) filters.push(`phone.ilike.${pattern}`, `phone1.ilike.${pattern}`);
  if (filters.length > 0) {
    const { data: found } = await admin
      .from('customers')
      .select('id, first_name, last_name, phone, phone1, email, assigned_to')
      .eq('company_id', companyId)
      .neq('is_archived', true)
      .or(filters.join(','))
      .limit(10);
    const match = (found ?? []).find(
      (c) =>
        (lead.email && c.email && c.email.toLowerCase() === lead.email) ||
        (digits && [c.phone, c.phone1].some((p) => phoneDigits(p) === digits)),
    );
    if (match) {
      const name = `${match.first_name} ${match.last_name}`.trim();
      await tellManagers(
        companyId,
        match.assigned_to,
        `${name} reached out again`,
        `${name} contacted you through ${lead.source}.${lead.message ? ` They wrote: "${lead.message.slice(0, 200)}"` : ''}`,
        match.id,
      );
      return json({ ok: true, duplicate: true });
    }
  }

  const { data: created, error } = await admin
    .from('customers')
    .insert({
      company_id: companyId,
      first_name: lead.first_name,
      last_name: lead.last_name,
      phone: lead.phone,
      phone1: lead.phone,
      email: lead.email,
      address: lead.address,
      city: lead.city,
      state: lead.state,
      zip: lead.zip,
      status: 'lead',
      lead_source: lead.source,
      project_type: lead.project_type,
      notes: lead.message,
      tags: ['lead-capture'],
    })
    .select('id')
    .single();
  if (error || !created) {
    console.error('[lead-capture] insert failed:', error?.message);
    return json({ ok: false, error: 'Could not save the lead.' }, 500);
  }

  await tellManagers(
    companyId,
    null,
    `New lead: ${lead.first_name} ${lead.last_name === '(no last name)' ? '' : lead.last_name}`.trim(),
    `Came in through ${lead.source}.${lead.message ? ` They wrote: "${lead.message.slice(0, 200)}"` : ''} Assign it and make first contact today.`,
    created.id,
  );
  return json({ ok: true, id: created.id });
});
