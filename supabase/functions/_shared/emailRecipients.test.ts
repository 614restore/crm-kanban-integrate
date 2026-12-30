// deno test supabase/functions/_shared/emailRecipients.test.ts
import { checkRecipients, isValidEmail, MAX_RECIPIENTS } from './emailRecipients.ts';

const assert = (cond: unknown, what: string) => { if (!cond) throw new Error(what); };

Deno.test('accepts a single address and normalises it', () => {
  const r = checkRecipients('  Larry@Example.com ');
  assert(r.ok && r.recipients.length === 1 && r.recipients[0] === 'larry@example.com', 'single address');
});

Deno.test('accepts an array and drops duplicates', () => {
  const r = checkRecipients(['a@example.com', 'A@example.com', 'b@example.co.uk']);
  assert(r.ok && r.recipients.length === 2, 'dedupe');
});

Deno.test('rejects obviously invalid addresses', () => {
  for (const bad of ['', 'nope', 'a@b', 'a b@example.com', 'x@example.com, y@example.com', 'Eve <eve@example.com>', '@example.com', 'a@-x.com']) {
    assert(!isValidEmail(bad), `should reject ${bad}`);
    assert(!checkRecipients(bad).ok, `checkRecipients should reject ${bad}`);
  }
});

Deno.test('rejects non-string and empty input', () => {
  assert(!checkRecipients([]).ok, 'empty array');
  assert(!checkRecipients(undefined).ok, 'undefined');
  assert(!checkRecipients([42]).ok, 'number');
  assert(!checkRecipients({ email: 'a@example.com' }).ok, 'object');
});

Deno.test('caps recipients per request', () => {
  const many = Array.from({ length: MAX_RECIPIENTS + 1 }, (_, i) => `u${i}@example.com`);
  assert(!checkRecipients(many).ok, 'over the cap');
  assert(checkRecipients(many.slice(0, MAX_RECIPIENTS)).ok, 'at the cap');
});
