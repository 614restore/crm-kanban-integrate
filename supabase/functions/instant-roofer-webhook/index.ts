// Instant Roofer calls this when a certified (human) report finishes or fails.
// Deploy with --no-verify-jwt: the caller proves itself with the company's webhook token.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const admin = createClient(Deno.env.get('SUPABASE_URL') || '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '');

Deno.serve(async (req: Request) => {
  if (req.method !== 'POST') return new Response('method not allowed', { status: 405 });
  const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
  if (token.length < 32) return new Response('unauthorized', { status: 401 });

  const { data: company } = await admin
    .from('company_instant_roofer').select('company_id').eq('webhook_token', token).maybeSingle();
  if (!company) return new Response('unauthorized', { status: 401 });

  const body = await req.json().catch(() => null);
  if (!body) return new Response('bad request', { status: 400 });

  // Payload keys can be renamed in their dashboard; these are the documented defaults.
  const requestId = body.requestId ?? body.request_id;
  const humanReportId = body.humanReportId ?? body.human_report_id;
  const reportUrl = body.reportUrl ?? body.report_url ?? body.url;
  const failed = /fail/i.test(`${body.event ?? ''} ${body.status ?? ''}`) || !!body.failureReason;
  if (requestId == null && humanReportId == null) return new Response('ignored', { status: 200 });

  const url = typeof reportUrl === 'string' && reportUrl.startsWith('https://') ? reportUrl : null;
  let update = admin
    .from('roof_measurement_reports')
    .update(
      failed
        ? { status: 'failed', failure_reason: String(body.failureReason ?? 'Instant Roofer could not measure this roof.'), completed_at: new Date().toISOString() }
        : { status: 'completed', ...(url ? { report_url: url } : {}), completed_at: new Date().toISOString() },
    )
    .eq('company_id', company.company_id)
    .eq('report_type', 'human');
  update = requestId != null ? update.eq('request_id', String(requestId)) : update.eq('human_report_id', String(humanReportId));
  const { error } = await update;
  // A 500 makes Instant Roofer retry.
  if (error) return new Response('error', { status: 500 });
  return new Response('ok', { status: 200 });
});
