// Recipient checks for edge functions that send email to addresses the caller supplies.
// Pure (no Deno or network APIs) so it can be unit tested on its own.

export const MAX_RECIPIENTS = 10;

// A single address: no spaces, commas, angle brackets or quotes (so no display names or
// header tricks), one @, a dotted domain with a 2+ letter TLD.
const EMAIL_RE = /^[^\s@<>,;"'()\\]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*\.[A-Za-z]{2,}$/;

export function isValidEmail(value: string): boolean {
  return value.length <= 254 && EMAIL_RE.test(value);
}

export type RecipientCheck =
  | { ok: true; recipients: string[] }
  | { ok: false; error: string };

/** Normalises `to` (string or array) into a de-duplicated list, or says why it is refused. */
export function checkRecipients(to: unknown, max: number = MAX_RECIPIENTS): RecipientCheck {
  const raw = Array.isArray(to) ? to : [to];
  if (raw.length === 0) return { ok: false, error: 'No recipients' };

  const recipients: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') return { ok: false, error: 'Recipients must be email address strings' };
    const email = entry.trim().toLowerCase();
    if (!isValidEmail(email)) return { ok: false, error: `Invalid email address: ${entry.slice(0, 100)}` };
    if (!recipients.includes(email)) recipients.push(email);
  }

  if (recipients.length > max) {
    return { ok: false, error: `Too many recipients (max ${max} per request)` };
  }
  return { ok: true, recipients };
}
