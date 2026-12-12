// A plain text-in, text-out call to the company's own AI provider (Claude, OpenAI, Groq or Google).
// Server-side only: the key is read from ai_configurations by the Edge Function and never leaves it.

export type TextProvider = 'openai' | 'anthropic' | 'google' | 'groq';

export class AIRateLimitError extends Error {}

/** A usage-limit or quota response, so a caller can stop making calls for the rest of the run. */
const isLimit = (status: number, message: string) =>
  status === 429 || /rate limit|quota|too many requests|tokens per minute|request too large/i.test(message);

export async function askText(
  provider: string,
  apiKey: string,
  model: string,
  system: string,
  user: string,
  maxTokens = 600,
): Promise<string> {
  const signal = AbortSignal.timeout(40_000);

  if (provider === 'anthropic') {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model, max_tokens: maxTokens, temperature: 0.4, system, messages: [{ role: 'user', content: user }] }),
      signal,
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = body?.error?.message || `AI provider error (${res.status})`;
      throw isLimit(res.status, msg) ? new AIRateLimitError(msg) : new Error(msg);
    }
    return (body.content ?? []).map((c: { text?: string }) => c.text ?? '').join('');
  }

  if (provider === 'openai' || provider === 'groq') {
    const res = await fetch(
      provider === 'openai' ? 'https://api.openai.com/v1/chat/completions' : 'https://api.groq.com/openai/v1/chat/completions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model,
          max_tokens: maxTokens,
          temperature: 0.4,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
        }),
        signal,
      },
    );
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = body?.error?.message || `AI provider error (${res.status})`;
      throw isLimit(res.status, msg) ? new AIRateLimitError(msg) : new Error(msg);
    }
    return body.choices?.[0]?.message?.content ?? '';
  }

  if (provider === 'google') {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      // The key goes in a header, not the URL, so it cannot end up in a log.
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ text: user }] }],
        generationConfig: { temperature: 0.4, maxOutputTokens: maxTokens },
      }),
      signal,
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = body?.error?.message || `AI provider error (${res.status})`;
      throw isLimit(res.status, msg) ? new AIRateLimitError(msg) : new Error(msg);
    }
    return (body.candidates?.[0]?.content?.parts ?? []).map((p: { text?: string }) => p.text ?? '').join('');
  }

  throw new Error(`Unsupported AI provider: ${provider}`);
}
