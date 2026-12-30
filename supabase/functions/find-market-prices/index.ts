import { serve } from 'https://deno.land/std@0.224.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { buildBenchmarkPrompt, buildPrompt, parsePrices, type PriceRequest } from './prices.ts';

/**
 * Installed unit prices for scope lines, with the company's own key. Two ways:
 *   benchmark  Google (Gemini) answers from its own knowledge, no search.
 *   otherwise  a live web search with Groq. Not Google: its terms do not allow saving search results or
 *              putting them in a document.
 * Only item names, units and the town are sent on, never the customer's name or street address.
 */
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });
const fail = (error: string) => json({ ok: false, error });

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

  try {
    const admin = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '', {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const token = req.headers.get('Authorization')?.replace(/^Bearer\s+/i, '') ?? '';
    const { data: { user } } = await admin.auth.getUser(token);
    if (!user) return json({ ok: false, error: 'Sign in again, then retry.' }, 401);

    const body = await req.json();
    const companyId = String(body?.company_id ?? '');
    const place = String(body?.place ?? '').slice(0, 80);
    const benchmark = body?.mode === 'benchmark';
    const lines: PriceRequest[] = (Array.isArray(body?.lines) ? body.lines : [])
      .slice(0, benchmark ? 60 : 6)
      .map((l: Record<string, unknown>) => ({
        description: String(l?.description ?? '').slice(0, 160),
        unit: String(l?.unit ?? '').slice(0, 8),
      }));
    if (!companyId || !place || !lines.length) return fail('Nothing to price.');

    const { data: member } = await admin
      .from('team_members')
      .select('company_id')
      .eq('user_id', user.id)
      .eq('company_id', companyId)
      .eq('is_active', true)
      .limit(1)
      .maybeSingle();
    if (!member) return json({ ok: false, error: 'You are not on this company.' }, 403);

    // The person's own key first, then the company's; main or second (vision) slot.
    const cols = 'provider, api_key, model, enabled, vision_provider, vision_api_key';
    const [{ data: mine }, { data: company }] = await Promise.all([
      admin.from('user_ai_configs').select(cols).eq('user_id', user.id).maybeSingle(),
      admin.from('ai_configurations').select(cols).eq('company_id', companyId).maybeSingle(),
    ]);
    const wanted = benchmark ? 'google' : 'groq';
    const row = [mine, company].find(
      (r) => r?.enabled && ((r.provider === wanted && r.api_key) || (r.vision_provider === wanted && r.vision_api_key))
    );
    const key = row?.provider === wanted ? row.api_key : row?.vision_api_key;

    if (benchmark) {
      if (!key) return fail('AI pricing uses Gemini. Add a Google key under Settings → AI Assistant, then try again.');
      // The saved model first, then the default in case that name is not available.
      const saved = row?.provider === 'google' ? row.model : null;
      let error = 'AI pricing failed. Try again.';
      for (const model of [...new Set([saved || 'gemini-3.6-flash', 'gemini-3.6-flash'])]) {
        const res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
            body: JSON.stringify({
              contents: [{ parts: [{ text: buildBenchmarkPrompt(place, lines) }] }],
              generationConfig: { temperature: 0, responseMimeType: 'application/json', maxOutputTokens: 16_000 },
            }),
          }
        );
        const reply = await res.json().catch(() => null);
        if (res.ok) {
          const text = (reply?.candidates?.[0]?.content?.parts ?? []).map((p: { text?: string }) => p.text ?? '').join('');
          return json({ ok: true, prices: parsePrices(text, '', lines.length, false) });
        }
        error = `Google pricing failed (${res.status}). ${String(reply?.error?.message ?? '').slice(0, 300)}`;
      }
      return fail(error);
    }
    if (!key) return fail('Online pricing uses Groq. Add a Groq key under Settings → AI Assistant, then try again.');

    // The model sometimes ends a search by calling a "JSON" tool that does not exist. Asking once more usually works.
    let res: Response;
    // deno-lint-ignore no-explicit-any
    let reply: any;
    for (let attempt = 0; ; attempt++) {
      res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'openai/gpt-oss-120b',
          messages: [{ role: 'user', content: buildPrompt(place, lines) }],
          tools: [{ type: 'browser_search' }],
          tool_choice: 'auto',
          reasoning_effort: 'low',
          max_completion_tokens: 4096,
        }),
      });
      reply = await res.json().catch(() => null);
      const madeUpTool = res.status === 400 && /not in request\.tools/i.test(String(reply?.error?.message ?? ''));
      if (!madeUpTool || attempt) break;
    }
    if (!res.ok) {
      const detail = String(reply?.error?.message ?? '').slice(0, 300);
      return fail(
        res.status === 429 || res.status === 413
          ? `Your Groq plan's limit was reached. Wait a minute and try again. ${detail}`
          : `Groq search failed (${res.status}). ${detail}`
      );
    }

    const message = reply?.choices?.[0]?.message;
    const searched = message?.executed_tools?.length ? JSON.stringify(message.executed_tools) : '';
    return json({ ok: true, prices: parsePrices(String(message?.content ?? ''), searched, lines.length) });
  } catch (err) {
    console.error('[find-market-prices]', err);
    return fail('The price search failed. Try again.');
  }
});
