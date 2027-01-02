// Instant Roofer roof measurements. Each company's own API key stays here on the server.
// Actions: status, save_key, remove_key, measure.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') || '';
const admin = createClient(SUPABASE_URL, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '');
const API_URL = 'https://v5.instantroofer.com/v3';

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  try {
    const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
    const { data: { user } } = await admin.auth.getUser(token);
    if (!user) return json({ error: 'Please sign in again.' }, 401);

    const body = await req.json();
    const { action, companyId } = body;
    const { data: member } = await admin
      .from('team_members')
      .select('id, role')
      .eq('user_id', user.id).eq('company_id', companyId).eq('is_active', true)
      .limit(1).maybeSingle();
    if (!member) return json({ error: 'You are not a member of this company.' }, 403);
    const canManage = member.role === 'owner' || member.role === 'admin';

    const readConfig = async () =>
      (await admin.from('company_instant_roofer').select('api_key, webhook_token').eq('company_id', companyId).maybeSingle()).data;

    const status = async () => {
      const config = await readConfig();
      return json({
        configured: !!config,
        keyLast4: config ? config.api_key.slice(-4) : null,
        canManage,
        // Only owners and admins see what they paste into the Instant Roofer dashboard.
        webhook: config && canManage
          ? { url: `${SUPABASE_URL}/functions/v1/instant-roofer-webhook`, token: config.webhook_token }
          : null,
      });
    };

    if (action === 'status') return status();

    if (action === 'save_key' || action === 'remove_key') {
      if (!canManage) return json({ error: 'Only an owner or admin can change the Instant Roofer key.' }, 403);
      if (action === 'remove_key') {
        const { error } = await admin.from('company_instant_roofer').delete().eq('company_id', companyId);
        if (error) throw error;
      } else {
        const apiKey = String(body.apiKey || '').trim();
        if (apiKey.length < 10) return json({ error: 'That does not look like an API key.' }, 400);
        const { error } = await admin.from('company_instant_roofer').upsert(
          { company_id: companyId, api_key: apiKey, updated_by: user.id, updated_at: new Date().toISOString() },
          { onConflict: 'company_id' },
        );
        if (error) throw error;
      }
      return status();
    }

    if (action !== 'measure') return json({ error: 'Unknown action.' }, 400);

    const config = await readConfig();
    if (!config) return json({ error: 'No Instant Roofer key is set for this company.' }, 400);
    const latitude = Number(body.latitude);
    const longitude = Number(body.longitude);
    if (!latitude || !longitude) return json({ error: 'A map location is required.' }, 400);
    const reportType = body.reportType === 'human' ? 'human' : 'instant';

    // Only link records that belong to this company.
    const ownId = async (table: string, id: unknown) => {
      if (!id) return null;
      const { data } = await admin.from(table).select('id').eq('id', id).eq('company_id', companyId).maybeSingle();
      return data?.id ?? null;
    };
    const quoteId = await ownId('quotes', body.quoteId);
    const customerId = await ownId('customers', body.customerId);
    const address = String(body.address || '').slice(0, 500);

    const res = await fetch(API_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.api_key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(
        reportType === 'human'
          ? {
              latitude, longitude, reportType: 'human',
              originalAddress: address,
              customerName: String(body.customerName || '').slice(0, 255),
              contractorName: String(body.contractorName || '').slice(0, 255),
            }
          : { latitude, longitude, address, imagery: { satellite: false } },
      ),
      signal: AbortSignal.timeout(125_000),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data) {
      const message = res.status === 401
        ? 'Instant Roofer rejected the API key. An owner or admin should check it.'
        : data?.error?.message || `Instant Roofer returned an error (${res.status}).`;
      return json({ error: message }, 502);
    }

    const measurements = reportType === 'instant' ? data.measurements ?? null : null;
    const { error: saveError } = await admin.from('roof_measurement_reports').insert({
      company_id: companyId,
      quote_id: quoteId,
      customer_id: customerId,
      report_type: reportType,
      status: reportType === 'instant' ? 'completed' : 'queued',
      latitude, longitude, address,
      request_id: data.requestId != null ? String(data.requestId) : null,
      human_report_id: data.humanReportId != null ? String(data.humanReportId) : null,
      measurements,
      requested_by: user.id,
      completed_at: reportType === 'instant' ? new Date().toISOString() : null,
    });
    // The report is already billed, so hand it back even if saving it failed.
    if (saveError) console.error('instant-roofer save failed:', saveError.message);

    return json({ reportType, measurements, confidence: data.confidence?.band ?? null, saved: !saveError });
  } catch (err) {
    console.error('instant-roofer:', err);
    return json({ error: 'Could not get measurements. Check Instant Roofer before retrying, as you may have been billed.' }, 500);
  }
});
