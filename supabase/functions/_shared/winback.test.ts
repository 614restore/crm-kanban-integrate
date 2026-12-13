// deno test supabase/functions/_shared/winback.test.ts
import { assessWinback, fallbackWinback, parseWinbackDraft, winbackHtml, type WinbackCustomer } from './winback.ts';

const now = new Date('2026-12-12T12:00:00Z');
const daysAgo = (d: number) => new Date(now.getTime() - d * 86_400_000).toISOString();
const base: WinbackCustomer = {
  id: 'c1', first_name: 'Larry', last_name: 'South', email: 'larry@example.com', email_opt_out: false,
  status: 'lead', pipeline_stage: 'quote_sent', is_retail: false, is_archived: false, claim_denied: false,
  contingency_signed_at: null, contingency_cancel_signed_at: null, project_type: 'Roof replacement',
  created_at: daysAgo(200), status_changed_at: daysAgo(120), assigned_to: null,
};
const opts = { afterDays: 90, includeStalled: true };
const assert = (cond: unknown, what: string) => { if (!cond) throw new Error(what); };

Deno.test('a lost lead quiet for 3+ months qualifies', () => {
  const r = assessWinback({ ...base, status: 'lost' }, { lastActivityAt: daysAgo(100) }, now, opts);
  assert(r?.reason === 'lost' && r.daysQuiet === 100, JSON.stringify(r));
});

Deno.test('recent activity, a signed quote, a live contingency or no email all disqualify', () => {
  assert(assessWinback({ ...base, status: 'lost' }, { lastActivityAt: daysAgo(30) }, now, opts) === null, 'recent');
  assert(assessWinback(base, { hasSignedQuote: true, lastActivityAt: daysAgo(200) }, now, opts) === null, 'signed');
  assert(assessWinback({ ...base, contingency_signed_at: daysAgo(150) }, {}, now, opts) === null, 'contingency');
  assert(assessWinback({ ...base, email: null }, {}, now, opts) === null, 'no email');
  assert(assessWinback({ ...base, email_opt_out: true }, {}, now, opts) === null, 'opted out');
  assert(assessWinback({ ...base, status: 'completed' }, {}, now, opts) === null, 'completed job');
});

Deno.test('a denied claim with a contingency still qualifies, as claim_denied', () => {
  const r = assessWinback({ ...base, claim_denied: true, contingency_signed_at: daysAgo(150) }, {}, now, opts);
  assert(r?.reason === 'claim_denied', JSON.stringify(r));
});

Deno.test('retail quote not signed is "declined"; insurance quote not signed is "no_project"', () => {
  assert(assessWinback({ ...base, is_retail: true }, { hasQuote: true }, now, opts)?.reason === 'declined', 'retail');
  assert(assessWinback(base, { hasQuote: true }, now, opts)?.reason === 'no_project', 'insurance');
});

Deno.test('quiet pipeline customers only when the company includes them', () => {
  assert(assessWinback(base, {}, now, opts)?.reason === 'stalled', 'included');
  assert(assessWinback(base, {}, now, { ...opts, includeStalled: false }) === null, 'excluded');
});

Deno.test('fallback email states the exact discount and date, and none when there is no discount', () => {
  const f = { firstName: 'Larry', companyName: 'Acme Roofing', repName: 'Dana', projectType: 'Roof replacement', reason: 'lost' as const, offerExpires: 'January 11, 2027' };
  const withOffer = fallbackWinback({ ...f, discountPct: 10 });
  assert(withOffer.body.includes('10% off') && withOffer.body.includes('January 11, 2027'), withOffer.body);
  const noOffer = fallbackWinback({ ...f, discountPct: 0 });
  assert(!/%/.test(noOffer.body) && !/%/.test(noOffer.subject), noOffer.body);
});

Deno.test('AI drafts are parsed, and junk is rejected', () => {
  assert(parseWinbackDraft('```json\n{"subject":"Still thinking about your roof?","body":"Hi Larry,\\n\\nJust checking in on your roof project from earlier this year."}\n```')?.subject === 'Still thinking about your roof?', 'parsed');
  assert(parseWinbackDraft('not json') === null, 'junk');
  assert(parseWinbackDraft('{"subject":"x","body":"short"}') === null, 'too short');
});

Deno.test('the email escapes the body and always has an unsubscribe link', () => {
  const html = winbackHtml('Hi <b>Larry</b>,\n\nThanks', {
    companyName: 'Acme', companyAddress: '1 Main St', companyPhone: null, logoUrl: null, color: 'red;}', discountPct: 0,
    offerExpires: null, unsubscribeUrl: 'https://x.test/u?t=abc',
  });
  assert(html.includes('&lt;b&gt;Larry') && html.includes('https://x.test/u?t=abc') && html.includes('#1e3a5f'), html);
});
