import { describe, it, expect } from 'vitest';
import {
  assessCustomer,
  fallbackMessage,
  parseNudgeDraft,
  sortFindings,
  stripInvented,
  type WatchCustomer,
} from '../../supabase/functions/_shared/pipelineWatch';
import { buildPlan, parseDraft } from '../../supabase/functions/_shared/leadContent';

const NOW = new Date('2026-12-12T15:00:00Z');
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString();

const cust = (over: Partial<WatchCustomer> = {}): WatchCustomer => ({
  id: 'c1',
  first_name: 'Dana',
  last_name: 'Reyes',
  pipeline_stage: 'new_lead',
  assigned_to: 'tm1',
  created_at: daysAgo(10),
  status_changed_at: daysAgo(10),
  ...over,
});

describe('pipeline watchdog', () => {
  it('flags a new lead nobody has touched', () => {
    const f = assessCustomer(cust(), {}, NOW);
    expect(f).toMatchObject({ stage: 'new_lead', daysIdle: 10, severity: 'high', wantsCustomerMessage: true });
    expect(f?.reason).toMatch(/no first contact/);
  });

  it('leaves a customer alone while work is happening', () => {
    expect(assessCustomer(cust(), { lastNoteAt: daysAgo(1) }, NOW)).toBeNull();
    expect(assessCustomer(cust(), { lastQuoteAt: daysAgo(0) }, NOW)).toBeNull();
    expect(assessCustomer(cust(), { hasUpcomingAppointment: true }, NOW)).toBeNull();
  });

  it('ignores finished customers', () => {
    expect(assessCustomer(cust({ pipeline_stage: 'closed' }), {}, NOW)).toBeNull();
    expect(assessCustomer(cust({ pipeline_stage: 'lost' }), {}, NOW)).toBeNull();
  });

  it('uses the stage default, or one threshold for everything when set', () => {
    const c = cust({ pipeline_stage: 'build', status_changed_at: daysAgo(10), created_at: daysAgo(30) });
    expect(assessCustomer(c, {}, NOW)).toBeNull(); // build allows 14 days
    expect(assessCustomer(c, {}, NOW, 7)).toMatchObject({ stage: 'build', daysIdle: 10, severity: 'normal' });
  });

  it('gives different advice for a quote that was opened and one that was not', () => {
    const c = cust({ pipeline_stage: 'quote_sent', status_changed_at: daysAgo(6) });
    const opened = assessCustomer(c, { quote: { status: 'viewed', sent_at: daysAgo(6), viewed_at: daysAgo(5) } }, NOW);
    const unopened = assessCustomer(c, { quote: { status: 'sent', sent_at: daysAgo(6), viewed_at: null } }, NOW);
    expect(opened?.reason).toMatch(/opened the quote/);
    expect(unopened?.reason).toMatch(/not been opened/);
  });

  it('only suggests messaging the customer where that makes sense', () => {
    expect(assessCustomer(cust({ pipeline_stage: 'adjuster_pending', status_changed_at: daysAgo(9) }), {}, NOW)?.wantsCustomerMessage).toBe(false);
    expect(assessCustomer(cust({ pipeline_stage: 'quote_sent', status_changed_at: daysAgo(9) }), {}, NOW)?.wantsCustomerMessage).toBe(true);
  });

  it('puts the most urgent first', () => {
    const list = sortFindings([
      { severity: 'normal' as const, daysIdle: 9 },
      { severity: 'high' as const, daysIdle: 5 },
      { severity: 'high' as const, daysIdle: 12 },
    ]);
    expect(list.map((x) => x.daysIdle)).toEqual([12, 5, 9]);
  });

  it('reads a model reply and drops invented links and numbers', () => {
    const d = parseNudgeDraft(
      '```json\n{"reason":"Quiet for a week","next_step":"Call Dana","channel":"email","message":"Hi Dana, see https://evil.example or call 614-555-0100 or mail a@b.com"}\n```',
    );
    expect(d).toMatchObject({ reason: 'Quiet for a week', next_step: 'Call Dana', channel: 'email' });
    expect(d?.message).toBe('Hi Dana, see or call or mail');
    expect(parseNudgeDraft('no json here')).toBeNull();
    expect(stripInvented('visit www.example.com now')).toBe('visit now');
  });

  it('has a plain fallback message when the AI is unavailable', () => {
    const f = assessCustomer(cust({ pipeline_stage: 'quote_sent', status_changed_at: daysAgo(9) }), {}, NOW)!;
    expect(fallbackMessage('Dana', f, 'Acme Roofing')?.message).toBe('Hi Dana, this is Acme Roofing. Just checking in on the quote we sent. Do you have any questions I can answer?');
    const internal = assessCustomer(cust({ pipeline_stage: 'build', status_changed_at: daysAgo(30), created_at: daysAgo(40) }), {}, NOW)!;
    expect(fallbackMessage('Dana', internal, 'Acme')).toBeNull();
  });
});

describe('lead content', () => {
  it('plans the requested number of drafts with a review request and a reply template', () => {
    const plan = buildPlan(5, 5, false);
    expect(plan).toHaveLength(5);
    expect(plan.map((p) => p.kind)).toEqual(expect.arrayContaining(['review_request', 'reply_template', 'post']));
    expect(buildPlan(1, 5, false)).toHaveLength(1);
    expect(buildPlan(99, 5, false)).toHaveLength(14);
  });

  it('adds a storm post only after recent weather', () => {
    expect(buildPlan(3, 6, true)[0].kind).toBe('storm_post');
    expect(buildPlan(3, 6, false).some((p) => p.kind === 'storm_post')).toBe(false);
  });

  it('parses a draft and removes invented contact details', () => {
    const d = parseDraft('{"title":"Hail season","body":"Hail season is here. Book a free inspection at https://x.example or call 614-555-0100 today."}');
    expect(d?.title).toBe('Hail season');
    expect(d?.body).toBe('Hail season is here. Book a free inspection at or call today.');
    expect(parseDraft('{"title":"x","body":"short"}')).toBeNull();
    expect(parseDraft('oops')).toBeNull();
  });
});

import { isSpamTrap, normalizeLead, phoneDigits, phoneLikePattern } from '../../supabase/functions/_shared/leadCapture';

describe('lead capture', () => {
  it('accepts the field names connectors use and splits a full name', () => {
    const r = normalizeLead({ full_name: 'Maria  De La Cruz', phone_number: '(614) 555-0142', email_address: 'MARIA@Example.com', zipcode: '43215', state: 'oh', source: 'Facebook Lead Ad' });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.lead).toMatchObject({ first_name: 'Maria De La', last_name: 'Cruz', email: 'maria@example.com', zip: '43215', state: 'OH', source: 'Facebook Lead Ad' });
    }
  });

  it('needs a name and a usable way to reach the person', () => {
    expect(normalizeLead({ phone: '6145550142' })).toEqual({ ok: false, error: 'A name is required.' });
    expect(normalizeLead({ name: 'Sam Lee', phone: '123' })).toEqual({ ok: false, error: 'A valid phone number or email address is required.' });
    expect(normalizeLead({ name: 'Sam Lee', email: 'not-an-email' }).ok).toBe(false);
  });

  it('keeps a single name and ignores junk fields and control characters', () => {
    const r = normalizeLead({ name: 'Cher', email: 'c@x.io', state: 'Ohio', zip: 'abc', message: 'Hail\u0000 damage\tplease call' });
    expect(r.ok && r.lead).toMatchObject({ first_name: 'Cher', last_name: '(no last name)', state: null, zip: null, message: 'Hail damage please call', source: 'Web Lead' });
  });

  it('matches phone numbers however they were typed', () => {
    expect(phoneDigits('+1 (614) 555-0142')).toBe('6145550142');
    expect(phoneLikePattern('6145550142')).toBe('%555%0142%');
    expect(phoneLikePattern('12345')).toBeNull();
  });

  it('spots a filled-in spam trap field', () => {
    expect(isSpamTrap({ name: 'x', hp: 'http://spam' })).toBe(true);
    expect(isSpamTrap({ name: 'x', hp: '' })).toBe(false);
  });
});
