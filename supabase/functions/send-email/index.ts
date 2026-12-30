// send-email edge function
// Generic email sender using Resend, for signed-in, active team members only.
//
// Callers: none in the web or mobile app today (their email goes through the Vercel /api/send
// route). Kept so a direct `supabase.functions.invoke('send-email', ...)` from a staff session
// works. It must never be callable with just the public anon key: that would make it an open
// relay sending from the company's verified domain. Customer-facing (share link) sends go
// through send-quote-email, which checks the share token; this function has no public path.

import { serve } from 'https://deno.land/std@0.224.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.57.4'
import { checkRecipients } from '../_shared/emailRecipients.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

const MAX_SUBJECT_LENGTH = 300
const MAX_HTML_LENGTH = 500_000

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }
  if (req.method !== 'POST') {
    return json({ error: 'Method not allowed' }, 405)
  }

  try {
    // ── Auth gate: a real user session JWT (not the anon key) of an active team member ──
    const url = Deno.env.get('SUPABASE_URL')
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
    if (!url || !serviceRoleKey) {
      return json({ error: 'Server misconfigured' }, 500)
    }
    const admin = createClient(url, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    })

    const token = req.headers.get('Authorization')?.replace(/^Bearer\s+/i, '').trim()
    if (!token) {
      return json({ error: 'Unauthorized' }, 401)
    }
    const { data: { user } } = await admin.auth.getUser(token)
    if (!user) {
      return json({ error: 'Unauthorized' }, 401)
    }
    const { data: member } = await admin
      .from('team_members')
      .select('id')
      .eq('user_id', user.id)
      .eq('is_active', true)
      .maybeSingle()
    if (!member) {
      return json({ error: 'Forbidden: active team membership required' }, 403)
    }
    // ── End auth gate ──

    const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY')
    if (!RESEND_API_KEY) {
      return json({ error: 'Email service not configured. Set RESEND_API_KEY in Supabase secrets.' }, 500)
    }
    const FROM_EMAIL = Deno.env.get('FROM_EMAIL') || 'TrussCTR CRM <scopemgr@614restore.com>'

    const body = await req.json().catch(() => null)
    const { to, subject, html } = (body ?? {}) as { to?: unknown; subject?: unknown; html?: unknown }

    if (!to || typeof subject !== 'string' || !subject.trim() || typeof html !== 'string' || !html.trim()) {
      return json({ error: 'Missing required fields: to, subject, html' }, 400)
    }
    if (subject.length > MAX_SUBJECT_LENGTH || /[\r\n]/.test(subject)) {
      return json({ error: 'Invalid subject' }, 400)
    }
    if (html.length > MAX_HTML_LENGTH) {
      return json({ error: 'Email body too large' }, 400)
    }

    const recipients = checkRecipients(to)
    if (!recipients.ok) {
      return json({ error: recipients.error }, 400)
    }

    const emailRes = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${RESEND_API_KEY}`,
      },
      body: JSON.stringify({
        from: FROM_EMAIL,
        to: recipients.recipients,
        subject,
        html,
        ...(user.email ? { reply_to: user.email } : {}),
      }),
    })

    const data = await emailRes.json().catch(() => ({}))

    if (!emailRes.ok) {
      console.error('Resend error:', data)
      return json({ error: 'Resend API error', details: data }, emailRes.status)
    }

    console.log(`send-email: user ${user.id} sent to ${recipients.recipients.length} recipient(s)`)
    return json({ success: true, id: data.id })
  } catch (err) {
    console.error('send-email error:', err)
    return json({ error: err instanceof Error ? err.message : 'Unknown error' }, 500)
  }
})
