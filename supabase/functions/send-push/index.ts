// Sends an APNs alert to every iOS device registered to a company.
//
// track-quote-event has been calling this since it was written, but the
// function never existed: the POST 404'd and the .catch() swallowed it, so no
// push has ever been delivered. It stays fire-and-forget — a push that cannot
// be sent must never fail the event that triggered it — so an unconfigured or
// token-less company answers 200 with a reason rather than an error.
//
// Only the service role may call it: it fans out to every device of whatever
// company_id it is handed, which is not a thing a signed-in user should be able
// to aim at another company.
import { serve } from 'https://deno.land/std@0.224.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.57.4';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

const b64url = (bytes: Uint8Array) => {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

const b64urlText = (text: string) => b64url(new TextEncoder().encode(text));

/** PKCS#8 PEM (the .p8 Apple hands out) to the DER bytes importKey wants. */
function pemToDer(pem: string): Uint8Array {
  const body = pem
    .replace(/-----BEGIN [^-]+-----/g, '')
    .replace(/-----END [^-]+-----/g, '')
    .replace(/\s+/g, '');
  const raw = atob(body);
  const der = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) der[i] = raw.charCodeAt(i);
  return der;
}

// Apple rejects a provider token regenerated too often (TooManyProviderTokenUpdates)
// and refuses one older than an hour, so it is cached for the middle of that range.
let cachedToken: { jwt: string; madeAt: number } | null = null;
const TOKEN_TTL_MS = 45 * 60 * 1000;

async function providerToken(keyId: string, teamId: string, privateKeyPem: string): Promise<string> {
  if (cachedToken && Date.now() - cachedToken.madeAt < TOKEN_TTL_MS) return cachedToken.jwt;

  const key = await crypto.subtle.importKey(
    'pkcs8',
    pemToDer(privateKeyPem),
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  );

  const header = b64urlText(JSON.stringify({ alg: 'ES256', kid: keyId }));
  const claims = b64urlText(JSON.stringify({ iss: teamId, iat: Math.floor(Date.now() / 1000) }));
  const signingInput = `${header}.${claims}`;

  // Web Crypto signs ECDSA as raw r||s, which is exactly the JWS ES256 encoding.
  const signature = new Uint8Array(
    await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(signingInput)),
  );

  const jwt = `${signingInput}.${b64url(signature)}`;
  cachedToken = { jwt, madeAt: Date.now() };
  return jwt;
}

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  try {
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    if (!serviceKey || !supabaseUrl) return json({ error: 'Server not configured' }, 500);

    const bearer = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
    if (bearer !== serviceKey) return json({ error: 'Forbidden' }, 403);

    const { company_id, title, body, data } = await req.json();
    if (!company_id || !title || !body) {
      return json({ error: 'Missing company_id, title or body' }, 400);
    }

    const keyId      = Deno.env.get('APNS_KEY_ID');
    const teamId     = Deno.env.get('APNS_TEAM_ID');
    const privateKey = Deno.env.get('APNS_PRIVATE_KEY');
    const bundleId   = Deno.env.get('APNS_BUNDLE_ID');
    if (!keyId || !teamId || !privateKey || !bundleId) {
      // Not an error: most environments have no APNs key, and the caller must carry on.
      return json({ ok: true, skipped: 'apns_not_configured' });
    }
    // Sandbox builds (a debug run from Xcode) register with the sandbox gateway;
    // a TestFlight or App Store build uses production.
    const host = Deno.env.get('APNS_ENV') === 'sandbox'
      ? 'api.sandbox.push.apple.com'
      : 'api.push.apple.com';

    const admin = createClient(supabaseUrl, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const { data: rows, error: tokenErr } = await admin
      .from('device_tokens')
      .select('token, platform')
      .eq('company_id', company_id);
    if (tokenErr) return json({ error: tokenErr.message }, 500);

    const tokens = (rows || [])
      .filter((r: { platform: string }) => r.platform === 'ios')
      .map((r: { token: string }) => r.token);
    if (tokens.length === 0) return json({ ok: true, skipped: 'no_devices' });

    const jwt = await providerToken(keyId, teamId, privateKey);
    const payload = JSON.stringify({
      aps: { alert: { title, body }, sound: 'default', badge: 1 },
      ...(data && typeof data === 'object' ? data : {}),
    });

    let sent = 0;
    const stale: string[] = [];
    const failures: { token: string; status: number; reason?: string }[] = [];

    await Promise.all(tokens.map(async (token: string) => {
      try {
        const resp = await fetch(`https://${host}/3/device/${token}`, {
          method: 'POST',
          headers: {
            'authorization': `bearer ${jwt}`,
            'apns-topic': bundleId,
            'apns-push-type': 'alert',
            'content-type': 'application/json',
          },
          body: payload,
          signal: AbortSignal.timeout(10000),
        });

        if (resp.ok) { sent++; return; }

        const text = await resp.text();
        let reason: string | undefined;
        try { reason = JSON.parse(text)?.reason; } catch { reason = text.slice(0, 200); }

        // Apple reports a token that belongs to a deleted or reinstalled app.
        // Leaving it in the table means retrying it on every future alert.
        if (resp.status === 410 || reason === 'BadDeviceToken' || reason === 'Unregistered') {
          stale.push(token);
        }
        failures.push({ token: token.slice(0, 8), status: resp.status, reason });
      } catch (err) {
        failures.push({ token: token.slice(0, 8), status: 0, reason: err instanceof Error ? err.message : String(err) });
      }
    }));

    if (stale.length > 0) {
      const { error: delErr } = await admin.from('device_tokens').delete().in('token', stale);
      if (delErr) console.warn('[send-push] could not drop stale tokens:', delErr.message);
    }

    if (failures.length > 0) console.warn('[send-push] failures:', JSON.stringify(failures));
    return json({ ok: true, sent, failed: failures.length, dropped: stale.length });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('send-push error:', message);
    return json({ error: message }, 500);
  }
});
