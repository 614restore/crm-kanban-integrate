// Cleaning and checking an inbound lead (web form, Facebook or Google lead-form connector, Zapier, ...).
// No imports, so the lead-capture Edge Function and the unit tests share it.

export interface CleanLead {
  first_name: string;
  last_name: string;
  phone: string | null;
  email: string | null;
  address: string | null;
  city: string | null;
  state: string | null;
  zip: string | null;
  project_type: string | null;
  source: string;
  message: string | null;
}

export type LeadResult = { ok: true; lead: CleanLead } | { ok: false; error: string };

// Strips control characters, so nothing odd is stored or shown, and trims to a length.
const text = (v: unknown, max: number): string => {
  if (v === null || v === undefined) return '';
  const s = (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/[ \t]+/g, ' ')
    .trim();
  return s.slice(0, max);
};

/** Digits only, without a leading US country code. */
export const phoneDigits = (v?: string | null): string => {
  const d = (v ?? '').replace(/\D/g, '');
  return d.length === 11 && d.startsWith('1') ? d.slice(1) : d;
};

/** A PostgREST ilike pattern that matches the number however it was formatted when saved. */
export const phoneLikePattern = (digits: string): string | null =>
  digits.length >= 7 ? `%${digits.slice(-7, -4)}%${digits.slice(-4)}%` : null;

const first = (b: Record<string, unknown>, ...keys: string[]): unknown => {
  for (const k of keys) if (b[k] !== undefined && b[k] !== null && b[k] !== '') return b[k];
  return undefined;
};

/**
 * Accepts the field names the common connectors use (name, full_name, first_name, phone_number, ...).
 * A lead needs a name and at least a valid phone number or email address.
 */
export function normalizeLead(body: Record<string, unknown>): LeadResult {
  let firstName = text(first(body, 'first_name', 'firstname', 'first'), 60);
  let lastName = text(first(body, 'last_name', 'lastname', 'last', 'surname'), 60);
  if (!firstName && !lastName) {
    const full = text(first(body, 'name', 'full_name', 'fullname', 'customer_name'), 120);
    if (full) {
      const parts = full.split(' ').filter(Boolean);
      firstName = parts.length > 1 ? parts.slice(0, -1).join(' ') : parts[0];
      lastName = parts.length > 1 ? (parts[parts.length - 1] as string) : '';
    }
  }
  if (!firstName && !lastName) return { ok: false, error: 'A name is required.' };
  // customers.last_name is required; a single name is better kept than refused.
  if (!lastName) lastName = '(no last name)';
  if (!firstName) {
    firstName = lastName;
    lastName = '(no last name)';
  }

  const rawPhone = text(first(body, 'phone', 'phone_number', 'mobile', 'cell', 'tel'), 40);
  const digits = phoneDigits(rawPhone);
  const phone = digits.length >= 10 && digits.length <= 15 ? rawPhone : null;

  const rawEmail = text(first(body, 'email', 'email_address'), 160).toLowerCase();
  const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail) ? rawEmail : null;

  if (!phone && !email) return { ok: false, error: 'A valid phone number or email address is required.' };

  const state = text(first(body, 'state', 'province'), 20).toUpperCase();
  const zip = text(first(body, 'zip', 'zipcode', 'zip_code', 'postal_code'), 12);
  const message = text(first(body, 'message', 'comments', 'notes', 'details'), 1000);

  return {
    ok: true,
    lead: {
      first_name: firstName,
      last_name: lastName,
      phone,
      email: email || null,
      address: text(first(body, 'address', 'street', 'street_address', 'address1'), 160) || null,
      city: text(first(body, 'city'), 80) || null,
      state: /^[A-Z]{2}$/.test(state) ? state : null,
      zip: /^\d{5}(-\d{4})?$/.test(zip) ? zip : null,
      project_type: text(first(body, 'project_type', 'service', 'service_type'), 80) || null,
      source: text(first(body, 'source', 'lead_source', 'utm_source'), 60) || 'Web Lead',
      message: message || null,
    },
  };
}

/** A hidden "company website" style field that people leave empty and spam bots fill in. */
export const isSpamTrap = (body: Record<string, unknown>): boolean =>
  ['hp', 'honeypot', 'website_url', '_gotcha'].some((k) => typeof body[k] === 'string' && (body[k] as string).trim() !== '');
