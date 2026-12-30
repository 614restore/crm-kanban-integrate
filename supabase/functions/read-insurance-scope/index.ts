import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { resolveAIConfig } from '../_shared/aiConfig.ts';
import { buildBreakdown } from './breakdown.ts';
import { LINES_PROMPT, toCarrierScope } from './lines.ts';
import { renderBreakdownPdf } from './pdf.ts';
// @ts-ignore -- remote ESM module, no local type declarations (same build extract-pdf-text uses)
import { extractText, getDocumentProxy } from 'https://esm.sh/unpdf@0.11.0';

/**
 * read-insurance-scope
 *
 * Reads an uploaded insurance scope of work / estimate with the company's own AI key and reports the
 * claim figures (replacement cost, depreciation, actual cash value, deductible, net payment), plus a
 * breakdown by building / coverage worked out in breakdown.ts. Both the web app and the mobile app call
 * this one function, so a scope is read the same way on either.
 *
 * Body: { scope_id }  — a row in public.insurance_scopes whose file is in the private `documents` bucket.
 *
 * It only READS and reports. It stores what it found on the scope row; it never changes the customer's
 * Project Value. A person reviews the figures in the app and chooses what to apply.
 *
 * How the file is read depends on the company's AI provider:
 *   anthropic / google  read a PDF directly, including scanned ones, and read photos.
 *   openai              reads the PDF's text (and photos). A scanned PDF with no text must be uploaded
 *                       as photos of the pages instead.
 *   groq                reads the PDF's text only.
 */

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

const MAX_BYTES = 20 * 1024 * 1024; // what the providers accept inline, with headroom
const MIN_TEXT_CHARS = 200; // below this a PDF is treated as a scan with no readable text

const PROMPT = `You are reading an insurance carrier's scope of work or estimate for a roofing / restoration job, to help a contractor find the claim total and break it down by building.

Return ONLY a JSON object, no other text, with these keys (use null for anything you cannot find; never guess):
{
  "document_type": "estimate" | "scope" | "payment_letter" | "letter" | "other",
  "carrier": string | null,
  "claim_number": string | null,
  "policy_number": string | null,
  "estimate_id": string | null,
  "price_list": string | null,
  "insured_name": string | null,
  "property_address": string | null,
  "loss_date": string | null,
  "date_completed": string | null,
  "type_of_loss": string | null,
  "tax_rate": number | null,
  "line_item_subtotal": number | null,
  "overhead_and_profit": number | null,
  "sales_tax": number | null,
  "replacement_cost_value": number | null,
  "recoverable_depreciation": number | null,
  "non_recoverable_depreciation": number | null,
  "actual_cash_value": number | null,
  "deductible": number | null,
  "net_claim_payment": number | null,
  "coverages": [
    {
      "name": string,
      "areas": string,
      "line_item_total": number | null,
      "overhead_and_profit": number | null,
      "sales_tax": number | null,
      "replacement_cost_value": number | null,
      "recoverable_depreciation": number | null,
      "non_recoverable_depreciation": number | null,
      "actual_cash_value": number | null,
      "deductible_applied": number | null,
      "net_claim": number | null,
      "highlights": string
    }
  ],
  "evidence": [ { "label": string, "amount": number, "where": string } ],
  "confidence": "high" | "medium" | "low",
  "notes": string
}

Definitions:
- The estimate can come from any carrier (State Farm, Allstate, Farmers, Nationwide, USAA, Liberty Mutual, Travelers, Erie and others) and any estimating software (Xactimate, Symbility, or the carrier's own). Labels differ between carriers; read them by meaning.
- document_type "letter": a carrier letter with no estimate figures (for example a request for a contractor estimate or a status update).
- replacement_cost_value (RCV): the full total of the scope before depreciation and deductible: line items plus overhead & profit plus tax. Often labelled "Replacement Cost Value", "RCV", "Total" or "Estimate Total".
- actual_cash_value (ACV): RCV minus depreciation.
- net_claim_payment: what the carrier pays after depreciation and the deductible ("Net Claim", "Net Payment").
- All amounts are plain positive numbers in US dollars, with no $, commas, brackets or minus signs.
- "coverages": one entry per coverage / building the estimate totals separately (for example "Dwelling", "Other Structures", "AA-Dwelling", "BB-Other Structures", "Coverage A - Dwelling", "Coverage B - Other Structures", "Dwelling Extension", "Contents"), copied from its own summary ("Summary for <coverage>", the coverage recap, or the line items under that coverage). Use the coverage name as printed. If the estimate has only one total, give one entry. Do not invent coverages.
  - "areas": the roof faces, elevations or rooms included, in a short phrase (e.g. "Roof2, Elevations, Debris, Level 2 Bedroom").
  - "deductible_applied": the deductible the estimate applied to this coverage ("Less Deductible"), or null if it does not say.
  - "highlights": 1-3 plain-English sentences on the work in this coverage, with the key quantities (squares torn off and installed, waste %, underlayment, flashing, vents, gutters, siding, screens, interior repairs).
- policy_number, property_address, type_of_loss, loss_date and deductible are usually in the estimate header or the coverage table near the start ("Policy", "Property" / "Loss Address", "Type of Loss" / "Cause of Loss", "Date of Loss", "Deductible"). Look there before reporting null.
- tax_rate: the material sales tax rate as a percent number (8 for 8%), or null.
- If several estimates or revisions appear, use the most recent / final one, and say so in "notes".
- "evidence": for each total you report, the exact label as printed, the amount, and where it appears (page number or section).
- "confidence": "high" only when the totals are clearly labelled and add up; "low" if the document is hard to read or the totals are unclear.
- "notes": one or two sentences for the contractor about anything they should double-check.`;

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : parseFloat(String(v).replace(/[$,\s]/g, ''));
  return Number.isFinite(n) ? n : null;
};

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

const toBase64 = (bytes: Uint8Array): string => {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(binary);
};

/** Pull the first JSON object out of a model reply, tolerating code fences. */
const parseJsonObject = (text: string): Record<string, unknown> | null => {
  const cleaned = text.replace(/```json|```/gi, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return null;
  }
};

/** Words that sit next to the figures we want. */
const KEY_TERMS =
  /replacement cost|\brcv\b|actual cash value|\bacv\b|depreciat|deductible|net claim|net payment|overhead|\bo&p\b|\btax\b|\btotal|subtotal|summary|recap|line item|coverage/gi;

/** Labels of the claim details, which carriers print in different places. */
const DETAIL_TERMS =
  /policy\s*(number|no|#)|insured|property|loss address|risk address|location|type of loss|cause of loss|date of loss|deductible/gi;

/**
 * Shortens a long document to at most `max` characters without losing the figures: the start (who and
 * which claim), then the passages around the totals, preferring the ones nearest the end where the
 * recap usually is. Shorter documents are returned unchanged.
 */
function condense(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = text.slice(0, Math.floor(max * 0.2));
  const rest = text.slice(head.length);
  const budget = max - head.length - 100;

  // A window of context around every keyword hit, merged where they overlap.
  const windows: [number, number][] = [];
  const re = new RegExp(KEY_TERMS.source, 'gi');
  let m: RegExpExecArray | null;
  while ((m = re.exec(rest))) {
    const a = Math.max(0, m.index - 200);
    const b = Math.min(rest.length, m.index + 300);
    const last = windows[windows.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else windows.push([a, b]);
  }

  // The claim details (policy, address, type of loss, deductible) are short and can sit anywhere, so the
  // lines around their labels are kept first; then the totals windows from the end backwards.
  const keep: [number, number][] = [];
  let used = 0;
  const lre = new RegExp(DETAIL_TERMS.source, 'gi');
  while ((m = lre.exec(rest)) && used < budget * 0.25) {
    const a = Math.max(0, m.index - 60);
    const b = Math.min(rest.length, m.index + 160);
    const last = keep[keep.length - 1];
    if (last && a <= last[1]) {
      used += Math.max(0, b - last[1]);
      last[1] = Math.max(last[1], b);
    } else {
      keep.push([a, b]);
      used += b - a;
    }
  }
  const overlaps = (w: [number, number]) => keep.some((k) => w[0] < k[1] && w[1] > k[0]);
  for (let i = windows.length - 1; i >= 0; i--) {
    if (overlaps(windows[i])) continue;
    const len = windows[i][1] - windows[i][0];
    if (used + len > budget) {
      // A long run of figures (many line items merge into one window): keep its end, where the totals are.
      const room = budget - used;
      if (room > 400) {
        keep.push([windows[i][1] - room, windows[i][1]]);
        used = budget;
      }
      continue;
    }
    used += len;
    keep.push(windows[i]);
  }
  if (keep.length === 0) return `${head}\n[...]\n${text.slice(-budget)}`;
  keep.sort((x, y) => x[0] - y[0]);
  return head + keep.map((w) => `\n[...]\n${rest.slice(w[0], w[1])}`).join('');
}

/** Turns a provider's usage-limit errors into something a contractor can act on. */
function explain(message: string): string {
  if (/request too large|tokens per minute|\bTPM\b|rate limit|quota|too many requests/i.test(message)) {
    return 'Your AI provider\'s usage limit was reached (free plans cap how much can be sent each minute). Wait a minute and try again, upgrade the provider plan, or switch to another provider under Settings → AI Assistant.';
  }
  return message;
}

interface FileInput {
  mime: string;
  isPdf: boolean;
  base64: string;
  text: string; // extracted PDF text, if any
}

async function askModel(
  provider: string,
  apiKey: string,
  model: string,
  file: FileInput,
  mode: 'native' | 'text',
  prompt = PROMPT,
): Promise<string> {
  const signal = AbortSignal.timeout(110_000);
  // Groq's free plan allows 8,000 tokens a minute for the whole request: our instructions (~1,300), the
  // document and the room kept for the answer all count. So Groq gets a short excerpt and a short answer;
  // other providers take far more. An excerpt keeps the start of the document (carrier, claim number) and
  // the passages around the totals, see condense(). The answer now carries a breakdown per coverage.
  const isGroq = provider === 'groq';
  const maxChars = isGroq ? 12_000 : 120_000;
  // Google's current models think before answering, so they get more room than the answer alone needs.
  // A list of every line item (prompt !== PROMPT) runs longer than the totals do.
  const maxOut = isGroq ? 2_200 : provider === 'google' || prompt !== PROMPT ? 16_000 : 4_000;
  const body = condense(file.text, maxChars);
  const textBlock = mode === 'text' ? `${prompt}\n\nDOCUMENT TEXT:\n${body}` : prompt;

  if (provider === 'anthropic') {
    const content: unknown[] = [];
    if (mode === 'native') {
      content.push(
        file.isPdf
          ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: file.base64 } }
          : { type: 'image', source: { type: 'base64', media_type: file.mime, data: file.base64 } },
      );
    }
    content.push({ type: 'text', text: textBlock });
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model, max_tokens: maxOut, temperature: 0, messages: [{ role: 'user', content }] }),
      signal,
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body?.error?.message || `AI provider error (${res.status})`);
    return (body.content ?? []).map((c: any) => c.text ?? '').join('');
  }

  if (provider === 'openai' || provider === 'groq') {
    const parts: unknown[] = [{ type: 'text', text: textBlock }];
    if (mode === 'native' && !file.isPdf) {
      parts.push({ type: 'image_url', image_url: { url: `data:${file.mime};base64,${file.base64}` } });
    }
    const res = await fetch(
      provider === 'openai' ? 'https://api.openai.com/v1/chat/completions' : 'https://api.groq.com/openai/v1/chat/completions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model,
          temperature: 0,
          max_tokens: maxOut,
          ...(provider === 'openai' ? { response_format: { type: 'json_object' } } : {}),
          // gpt-oss is a reasoning model: its thinking counts against max_tokens, so keep it short.
          ...(/gpt-oss/i.test(model) ? { reasoning_effort: 'low' } : {}),
          messages: [{ role: 'user', content: parts }],
        }),
        signal,
      },
    );
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body?.error?.message || `AI provider error (${res.status})`);
    return body.choices?.[0]?.message?.content ?? '';
  }

  if (provider === 'google') {
    const parts: unknown[] = [{ text: textBlock }];
    if (mode === 'native') parts.push({ inline_data: { mime_type: file.mime, data: file.base64 } });
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${apiKey}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts }],
          generationConfig: { temperature: 0, responseMimeType: 'application/json', maxOutputTokens: maxOut },
        }),
        signal,
      },
    );
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body?.error?.message || `AI provider error (${res.status})`);
    return (body.candidates?.[0]?.content?.parts ?? []).map((p: any) => p.text ?? '').join('');
  }

  throw new Error(`Unsupported AI provider: ${provider}`);
}

interface KeyCandidate {
  provider: string;
  apiKey: string;
  model: string;
}

// Which reader to try first. Google (Gemini) and Anthropic read the whole PDF, scans included; OpenAI and
// Groq only get its text, and Groq's free plan only a short excerpt of it.
const RANK: Record<string, number> = { google: 0, anthropic: 1, openai: 2, groq: 3 };
const DEFAULT_MODEL: Record<string, string> = {
  google: 'gemini-3.6-flash',
  anthropic: 'claude-sonnet-4-5',
  openai: 'gpt-4.1-mini',
  groq: 'openai/gpt-oss-120b',
};

/**
 * Every AI key this person may use for a scope: their own (main and vision) and their company's (main and
 * vision), best reader first. `all` counts keys including turned-off ones, to tell "not set up" from "off".
 */
async function keyCandidates(
  // deno-lint-ignore no-explicit-any
  admin: any,
  userId: string,
  companyId: string,
): Promise<{ list: KeyCandidate[]; all: number }> {
  const cols = 'provider, api_key, model, enabled, vision_provider, vision_api_key, vision_model';
  const [{ data: mine }, { data: company }] = await Promise.all([
    admin.from('user_ai_configs').select(cols).eq('user_id', userId).maybeSingle(),
    admin.from('ai_configurations').select(cols).eq('company_id', companyId).maybeSingle(),
  ]);
  const list: KeyCandidate[] = [];
  let all = 0;
  for (const row of [mine, company] as unknown as (Record<string, any> | null)[]) {
    if (!row) continue;
    const pairs: [unknown, unknown, unknown][] = [
      [row.provider, row.api_key, row.model],
      [row.vision_provider, row.vision_api_key, row.vision_provider === row.provider ? row.vision_model || row.model : row.vision_model],
    ];
    for (const [p, key, mdl] of pairs) {
      if (typeof p !== 'string' || !(p in RANK) || typeof key !== 'string' || !key) continue;
      all++;
      if (row.enabled === false) continue;
      // The saved model first; the key's default model as a fallback in case that model name is not available.
      for (const model of [(typeof mdl === 'string' && mdl) || DEFAULT_MODEL[p], DEFAULT_MODEL[p]]) {
        if (list.some((c) => c.provider === p && c.apiKey === key && c.model === model)) continue;
        list.push({ provider: p, apiKey: key, model });
      }
    }
  }
  list.sort((a, b) => RANK[a.provider] - RANK[b.provider]); // stable: personal before company within a provider
  return { list, all };
}

/** The line items of a scope PDF sent by the scope builder, which could not read them itself. Saves nothing. */
async function readLines(
  admin: ReturnType<typeof createClient>,
  authHeader: string | null,
  companyId: string,
  base64: string,
) {
  const no = (error: string) => json({ ok: false, error });
  const resolved = await resolveAIConfig(authHeader, companyId);
  if (!resolved) return json({ ok: false, error: 'Not signed in' }, 401);
  const { data: member } = await admin
    .from('team_members')
    .select('id')
    .eq('user_id', resolved.userId)
    .eq('company_id', companyId)
    .eq('is_active', true)
    .maybeSingle();
  if (!member) return json({ ok: false, error: 'You are not on this company' }, 403);
  if (base64.length > MAX_BYTES * 1.4) return no('That file is too large to read (over 20 MB).');

  // Only Google and Anthropic read a scanned PDF.
  const keys = (await keyCandidates(admin, resolved.userId, companyId)).list.filter(
    (k) => k.provider === 'google' || k.provider === 'anthropic',
  );
  if (!keys.length) return no('Reading a scanned scope needs a Google (Gemini) or Anthropic key under Settings → AI Assistant.');

  const file: FileInput = { mime: 'application/pdf', isPdf: true, base64, text: '' };
  let lastError = 'No line items were found in this file.';
  for (const k of keys) {
    try {
      const parsed = parseJsonObject(await askModel(k.provider, k.apiKey, k.model, file, 'native', LINES_PROMPT));
      const scope = parsed ? toCarrierScope(parsed) : null;
      if (scope?.lines.length) return json({ ok: true, scope });
    } catch (err) {
      console.error(`read-insurance-scope lines: ${k.provider} failed:`, err);
      lastError = `The AI could not read this scope: ${explain(err instanceof Error ? err.message : String(err))}`;
    }
  }
  return no(lastError);
}

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

  const admin = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '', {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  let scopeId: string | undefined;

  const fail = async (message: string, status = 200) => {
    if (scopeId) {
      await admin.from('insurance_scopes').update({ status: 'failed', error: message, updated_at: new Date().toISOString() }).eq('id', scopeId);
    }
    return json({ ok: false, error: message }, status);
  };

  try {
    const authHeader = req.headers.get('Authorization');
    const { scope_id, company_id, lines_pdf } = (await req.json().catch(() => ({}))) as {
      scope_id?: string;
      company_id?: string;
      lines_pdf?: string;
    };
    if (company_id && lines_pdf) return await readLines(admin, authHeader, company_id, lines_pdf);
    if (!scope_id) return json({ ok: false, error: 'scope_id is required' }, 400);

    const { data: scope } = await admin.from('insurance_scopes').select('*').eq('id', scope_id).maybeSingle();
    if (!scope) return json({ ok: false, error: 'Scope not found' }, 404);

    // Who is calling, and which AI key do they have? (Also proves the token is valid.)
    const resolved = await resolveAIConfig(authHeader, scope.company_id);
    if (!resolved) return json({ ok: false, error: 'Not signed in' }, 401);

    const { data: member } = await admin
      .from('team_members')
      .select('id')
      .eq('user_id', resolved.userId)
      .eq('company_id', scope.company_id)
      .eq('is_active', true)
      .maybeSingle();
    if (!member) return json({ ok: false, error: 'You do not have access to this scope' }, 403);
    scopeId = scope.id;

    const keys = await keyCandidates(admin, resolved.userId, scope.company_id);
    if (!keys.all) {
      return fail('AI is not set up. Add an AI provider key under Settings → AI Assistant, then try again.');
    }
    if (!keys.list.length) return fail('AI is turned off. Turn it on under Settings → AI Assistant, then try again.');

    // The file.
    const { data: blob, error: dlErr } = await admin.storage.from('documents').download(scope.file_path);
    if (dlErr || !blob) return fail('Could not open the uploaded file. Try uploading it again.');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (bytes.length > MAX_BYTES) return fail('That file is too large to read (over 20 MB). Upload a smaller copy or fewer pages.');

    const name = String(scope.file_name ?? '').toLowerCase();
    const mime = scope.file_type || (name.endsWith('.pdf') ? 'application/pdf' : 'image/jpeg');
    const isPdf = mime === 'application/pdf' || name.endsWith('.pdf');
    const isImage = mime.startsWith('image/');
    if (!isPdf && !isImage) return fail('Upload a PDF or a photo of the scope.');
    if (isImage && /heic|heif/i.test(mime)) return fail('That photo format (HEIC) cannot be read. Take the photo as JPEG or upload the PDF.');

    const file: FileInput = { mime: isPdf ? 'application/pdf' : mime, isPdf, base64: toBase64(bytes), text: '' };

    // Try every key this person can use, best reader first (see keyCandidates); fall back on failure.
    let textRead = false;
    let parsed: Record<string, unknown> | null = null;
    let provider = '', model = '', mode: 'native' | 'text' = 'native';
    let lastError = '';
    for (const k of keys.list) {
      if (isImage && k.provider === 'groq') {
        lastError ||= 'Your AI provider (Groq) cannot read photos. Upload the PDF, or use an Anthropic, OpenAI or Google key.';
        continue;
      }
      const m: 'native' | 'text' = isPdf && k.provider !== 'anthropic' && k.provider !== 'google' ? 'text' : 'native';
      if (m === 'text') {
        // This provider cannot take a PDF directly: read its text first.
        if (!textRead) {
          textRead = true;
          try {
            const doc = await getDocumentProxy(bytes);
            const { text } = await extractText(doc, { mergePages: true });
            // Strip NUL characters some PDFs carry (split/join avoids a control character in a regex).
            file.text = String(text).split('\u0000').join('').replace(/[ \t]+/g, ' ').trim();
          } catch {
            file.text = '';
          }
        }
        if (file.text.length < MIN_TEXT_CHARS) {
          // Never over an earlier failure: if a key that can read scans failed, that is the reason to show.
          lastError ||=
            'This PDF looks like a scan with no readable text. Add a Google (Gemini) or Anthropic key under Settings → AI Assistant, or upload the original PDF from the carrier.';
          continue;
        }
      }
      try {
        const reply = await askModel(k.provider, k.apiKey, k.model, file, m);
        parsed = parseJsonObject(reply);
        if (!parsed) {
          lastError = 'The AI replied in a form that could not be understood. Try again, or upload a clearer copy.';
          continue;
        }
        provider = k.provider;
        model = k.model;
        mode = m;
        break;
      } catch (err) {
        console.error(`read-insurance-scope: ${k.provider} failed:`, err);
        lastError = `The AI could not read this scope: ${explain(err instanceof Error ? err.message : String(err))}`;
      }
    }
    if (!parsed) return fail(lastError || 'The AI could not read this scope.');

    const rcv = num(parsed.replacement_cost_value);
    const acv = num(parsed.actual_cash_value);
    const ded = num(parsed.deductible);
    const net = num(parsed.net_claim_payment);
    const subtotal = num(parsed.line_item_subtotal);
    const op = num(parsed.overhead_and_profit);
    const tax = num(parsed.sales_tax);

    // The breakdown by building / coverage, with its arithmetic done here (breakdown.ts).
    const breakdown = buildBreakdown(parsed.coverages, {
      deductible: ded,
      replacement_cost_value: rcv,
      actual_cash_value: acv,
      tax_rate: parsed.tax_rate,
    });

    // If the document never states an RCV but gives its parts, offer the sum as the total, clearly marked.
    const derivedRcv =
      rcv === null ? (subtotal !== null ? subtotal + (op ?? 0) + (tax ?? 0) : breakdown?.totals.rcv ?? null) : null;

    const extracted = {
      document_type: parsed.document_type ?? null,
      carrier: parsed.carrier ?? null,
      claim_number: parsed.claim_number ?? null,
      policy_number: str(parsed.policy_number),
      estimate_id: str(parsed.estimate_id),
      price_list: str(parsed.price_list),
      insured_name: parsed.insured_name ?? null,
      property_address: parsed.property_address ?? null,
      loss_date: parsed.loss_date ?? null,
      date_completed: str(parsed.date_completed),
      type_of_loss: str(parsed.type_of_loss),
      line_item_subtotal: subtotal,
      overhead_and_profit: op,
      sales_tax: tax,
      replacement_cost_value: rcv,
      derived_replacement_cost_value: derivedRcv,
      recoverable_depreciation: num(parsed.recoverable_depreciation),
      non_recoverable_depreciation: num(parsed.non_recoverable_depreciation),
      actual_cash_value: acv,
      deductible: ded,
      net_claim_payment: net,
      breakdown,
      evidence: Array.isArray(parsed.evidence) ? parsed.evidence.slice(0, 20) : [],
      confidence: ['high', 'medium', 'low'].includes(String(parsed.confidence)) ? parsed.confidence : 'low',
      notes: typeof parsed.notes === 'string' ? parsed.notes : '',
      read_with: { provider, model, mode },
    };

    const anyFigure = [rcv, acv, ded, net, derivedRcv].some((v) => v !== null && v > 0);
    if (!anyFigure) {
      if (parsed.document_type === 'letter') {
        return fail(`This is a letter from ${str(parsed.carrier) ?? 'the carrier'}, not an estimate, so it has no claim figures to break down. Upload the carrier's estimate (the pages with the coverage summaries and totals) when you have it.`);
      }
      return fail('No claim totals could be found in this file. Check that it is the carrier\'s scope or estimate, with the totals page included.');
    }

    // The "Claim Estimate Breakdown" PDF, saved to the customer's Documents. Reading the scope again
    // replaces the earlier copy. A failure here never fails the read itself.
    const prev = (scope.extracted ?? {}) as { breakdown_document_id?: string; breakdown_document_path?: string };
    if (breakdown && scope.customer_id) {
      try {
        const pdf = await renderBreakdownPdf(
          {
            carrier: str(parsed.carrier),
            type_of_loss: extracted.type_of_loss,
            insured_name: str(parsed.insured_name),
            claim_number: str(parsed.claim_number),
            property_address: str(parsed.property_address),
            policy_number: extracted.policy_number,
            estimate_id: extracted.estimate_id,
            price_list: extracted.price_list,
            loss_date: str(parsed.loss_date),
            date_completed: extracted.date_completed,
            net_claim: net,
          },
          breakdown,
        );
        const claim = (str(parsed.claim_number) ?? '').replace(/[^A-Za-z0-9-]/g, '');
        const path = `${scope.customer_id}/insurance-scope/${Date.now()}-Claim_Estimate_Breakdown${claim ? `_${claim}` : ''}.pdf`;
        const { error: upErr } = await admin.storage.from('documents').upload(path, pdf, { contentType: 'application/pdf' });
        if (upErr) throw upErr;
        const { data: pub } = admin.storage.from('documents').getPublicUrl(path);
        const { data: doc, error: docErr } = await admin
          .from('documents')
          .insert({
            company_id: scope.company_id,
            customer_id: scope.customer_id,
            contact_id: scope.customer_id,
            name: `Claim Estimate Breakdown${claim ? ` — Claim ${claim}` : ''}.pdf`,
            type: 'insurance',
            category: 'insurance',
            url: `${pub.publicUrl}#${new URLSearchParams({ bucket: 'documents', path })}`,
            size: pdf.length,
            uploaded_by: member.id,
          })
          .select('id')
          .single();
        if (docErr) {
          await admin.storage.from('documents').remove([path]);
          throw docErr;
        }
        Object.assign(extracted, { breakdown_document_id: doc.id, breakdown_document_path: path });
        if (prev.breakdown_document_id) await admin.from('documents').delete().eq('id', prev.breakdown_document_id);
        if (prev.breakdown_document_path) await admin.storage.from('documents').remove([prev.breakdown_document_path]);
      } catch (err) {
        console.error('read-insurance-scope: breakdown PDF not saved:', err);
      }
    }

    await admin
      .from('insurance_scopes')
      .update({
        status: 'read',
        extracted,
        total_rcv: rcv ?? derivedRcv,
        total_acv: acv ?? breakdown?.totals.acv ?? null,
        deductible: ded,
        net_claim: net,
        error: null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', scope.id);

    return json({ ok: true, extracted });
  } catch (err) {
    console.error('read-insurance-scope error:', err);
    return fail(err instanceof Error ? err.message : 'Something went wrong reading this scope.');
  }
});
