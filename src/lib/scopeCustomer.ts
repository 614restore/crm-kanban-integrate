import type { SupabaseClient } from '@supabase/supabase-js';
// Turns what the insurance scope reader found (read-insurance-scope) into a new
// customer's fields: the insured's name, the property address, the claim and the
// project total. Estimates print these many ways ("SMITH, JOHN & JANE",
// "123 Main St, Columbus, OH 43215", "6/14/2026"), so each helper accepts the
// common shapes and leaves a field empty rather than guessing wrong.

export interface ScopeExtract {
  carrier?: string | null;
  claim_number?: string | null;
  policy_number?: string | null;
  insured_name?: string | null;
  property_address?: string | null;
  loss_date?: string | null;
  type_of_loss?: string | null;
  replacement_cost_value?: number | null;
  derived_replacement_cost_value?: number | null;
  actual_cash_value?: number | null;
  net_claim_payment?: number | null;
  deductible?: number | null;
  confidence?: 'high' | 'medium' | 'low';
}

export interface InsuredName {
  firstName: string;
  lastName: string;
  secondFirstName: string;
  secondLastName: string;
}

const titleCase = (s: string): string =>
  s
    .toLowerCase()
    .replace(/(^|[\s'-])([a-z])/g, (_m, sep: string, ch: string) => sep + ch.toUpperCase())
    .replace(/\bMc([a-z])/g, (_m, ch: string) => 'Mc' + ch.toUpperCase());

/** Only re-case names printed in all capitals; "McDonald" or "de la Cruz" stay as written. */
const tidy = (s: string): string => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t && t === t.toUpperCase() ? titleCase(t) : t;
};

const SUFFIX = /^(jr|sr|ii|iii|iv)\.?$/i;

function splitOne(raw: string): { first: string; last: string } {
  const parts = raw.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { first: '', last: '' };
  if (parts.length === 1) return { first: tidy(parts[0]), last: '' };
  let lastIdx = parts.length - 1;
  if (SUFFIX.test(parts[lastIdx]) && lastIdx > 1) lastIdx -= 1;
  return {
    first: tidy(parts.slice(0, lastIdx).join(' ')),
    last: tidy(parts.slice(lastIdx).join(' ')),
  };
}

/**
 * The insured's name as first and last, plus a co-owner when two are named:
 * "John Smith", "SMITH, JOHN", "John & Jane Smith", "John Smith and Jane Doe".
 */
export function splitInsuredName(raw?: string | null): InsuredName {
  const empty = { firstName: '', lastName: '', secondFirstName: '', secondLastName: '' };
  const s = (raw ?? '').replace(/\s+/g, ' ').trim();
  if (!s) return empty;

  // "SMITH, JOHN & JANE" → last name first.
  const comma = /^([^,&]+),\s*(.+)$/.exec(s);
  if (comma && !/\d/.test(s)) {
    const last = comma[1].trim();
    const [a, b] = comma[2].split(/\s*(?:&|\band\b)\s*/i);
    return {
      firstName: tidy(a ?? ''),
      lastName: tidy(last),
      secondFirstName: b ? tidy(b) : '',
      secondLastName: b ? tidy(last) : '',
    };
  }

  const [one, two] = s.split(/\s*(?:&|\band\b)\s*/i);
  const second = two ? splitOne(two) : null;
  // "John & Jane Smith": the first person has only a first name and shares the last.
  if (second && one.trim().split(/\s+/).length === 1) {
    return {
      firstName: tidy(one),
      lastName: second.last,
      secondFirstName: second.first,
      secondLastName: second.last,
    };
  }
  const first = splitOne(one);
  return {
    firstName: first.first,
    lastName: first.last,
    secondFirstName: second?.first ?? '',
    secondLastName: second?.last ?? '',
  };
}

export interface ParsedAddress {
  address: string;
  city: string;
  state: string;
  zip: string;
}

const STATES = new Set(
  'AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY'.split(' '),
);

/**
 * "123 Main St, Columbus, OH 43215" (commas or line breaks, ZIP+4 allowed) into
 * its parts. When the shape is not recognised the whole line goes in the street
 * field so nothing is lost.
 */
export function parseAddress(raw?: string | null): ParsedAddress {
  const s = (raw ?? '').replace(/\s*\n\s*/g, ', ').replace(/\s+/g, ' ').trim();
  const out = { address: s, city: '', state: '', zip: '' };
  if (!s) return out;
  const m = /^(.*?)[,\s]+([A-Za-z]{2})\.?\s+(\d{5})(?:-\d{4})?\s*(?:,?\s*(?:USA|US|United States))?$/i.exec(s);
  if (!m || !STATES.has(m[2].toUpperCase())) return out;
  const before = m[1].replace(/,\s*$/, '');
  const parts = before.split(',').map((p) => p.trim()).filter(Boolean);
  if (parts.length < 2) return {address: tidy(before), city: '', state: m[2].toUpperCase(), zip: m[3]};
  const city = parts.pop() as string;
  return {address: tidy(parts.join(', ')), city: tidy(city), state: m[2].toUpperCase(), zip: m[3]};
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

const pad = (n: number) => String(n).padStart(2, '0');

function validYmd(y: number, m: number, d: number): string | null {
  const dt = new Date(y, m - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
}

/** A date as YYYY-MM-DD from "2026-06-14", "6/14/2026", "06-14-26" or "June 14, 2026"; null otherwise. */
export function normalizeDate(raw?: string | null): string | null {
  const s = (raw ?? '').trim();
  if (!s) return null;
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
  if (m) return validYmd(+m[1], +m[2], +m[3]);
  m = /^(\d{1,2})[/-](\d{1,2})[/-](\d{2}|\d{4})$/.exec(s);
  if (m) {
    const y = m[3].length === 2 ? 2000 + +m[3] : +m[3];
    return validYmd(y, +m[1], +m[2]);
  }
  m = /^([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})$/.exec(s);
  if (m) {
    const mi = MONTHS.indexOf(m[1].slice(0, 3).toLowerCase());
    if (mi >= 0) return validYmd(+m[3], mi + 1, +m[2]);
  }
  return null;
}

export interface TotalOption {
  key: 'rcv' | 'derived' | 'acv' | 'net';
  label: string;
  hint: string;
  amount: number;
}

/** The totals a person can choose as Project Value, RCV first — the same choices as the scope panel. */
export function totalOptions(x: ScopeExtract): TotalOption[] {
  const out: TotalOption[] = [];
  const add = (key: TotalOption['key'], label: string, hint: string, v?: number | null) => {
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) out.push({key, label, hint, amount: v});
  };
  add('rcv', 'Replacement cost (RCV)', 'The full scope before depreciation and deductible', x.replacement_cost_value);
  add('derived', 'Line items + overhead & profit + tax', 'Added up from the parts, as the total was not printed', x.derived_replacement_cost_value);
  add('acv', 'Actual cash value (ACV)', 'RCV less depreciation', x.actual_cash_value);
  add('net', 'Net claim payment', 'What the carrier pays after depreciation and the deductible', x.net_claim_payment);
  return out;
}

/** The new customer's form, filled from a scope. Everything stays editable before saving. */
export interface ScopeCustomerForm extends InsuredName, ParsedAddress {
  phone: string;
  email: string;
  insuranceCompany: string;
  claimNumber: string;
  policyNumber: string;
  dateOfLoss: string;
  deductible: string;
  projectType: string;
  typeOfLoss: string;
}

export function formFromScope(x: ScopeExtract): ScopeCustomerForm {
  return {
    ...splitInsuredName(x.insured_name),
    ...parseAddress(x.property_address),
    phone: '',
    email: '',
    insuranceCompany: (x.carrier ?? '').trim(),
    claimNumber: (x.claim_number ?? '').trim(),
    policyNumber: (x.policy_number ?? '').trim(),
    dateOfLoss: normalizeDate(x.loss_date) ?? '',
    deductible: typeof x.deductible === 'number' && x.deductible > 0 ? String(x.deductible) : '',
    projectType: '',
    typeOfLoss: (x.type_of_loss ?? '').trim(),
  };
}

/** The first problem that stops saving, in plain words, or null. */
export function validateScopeForm(f: ScopeCustomerForm, projectValue: number | null): string | null {
  if (!f.firstName.trim() && !f.lastName.trim()) return 'Enter the customer’s name.';
  if (!f.address.trim()) return 'Enter the property address.';
  if (f.dateOfLoss && !normalizeDate(f.dateOfLoss)) return 'Date of loss must be a date like 2026-06-14.';
  if (f.deductible && !(Number(f.deductible) >= 0)) return 'Deductible must be a dollar amount.';
  if (f.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(f.email.trim())) return 'Email is not a valid address.';
  if (projectValue === null || !(projectValue > 0)) return 'Pick the project total, or type the amount.';
  return null;
}

export interface ClaimFields {
  claimNumber?: string;
  insuranceCompany?: string;
  policyNumber?: string;
  dateOfLoss?: string;
}

/**
 * Copies the claim details found on a carrier scope into the customer's blank fields; anything already
 * entered is kept. Returns what was added, and the customer's claim number either way.
 */
export async function fillClaimFromScope(
  db: SupabaseClient,
  contactId: string,
  x: ScopeExtract | null
): Promise<{ claimNumber: string; filled: ClaimFields }> {
  const { data: row, error } = await db
    .from('customers')
    .select('claim_number, insurance_company, policy_number, date_of_loss')
    .eq('id', contactId)
    .single();
  if (error) throw error;

  const found = [
    ['claim_number', 'claimNumber', x?.claim_number],
    ['insurance_company', 'insuranceCompany', x?.carrier],
    ['policy_number', 'policyNumber', x?.policy_number],
    ['date_of_loss', 'dateOfLoss', normalizeDate(x?.loss_date)],
  ] as const;
  const columns: Record<string, string> = {};
  const filled: ClaimFields = {};
  for (const [column, field, value] of found) {
    if (row[column] || !value?.trim()) continue;
    columns[column] = value.trim();
    filled[field] = value.trim();
  }
  if (Object.keys(columns).length) {
    const { data, error: saveError } = await db.from('customers').update(columns).eq('id', contactId).select('id');
    if (saveError || !data?.length) throw saveError ?? new Error('The customer was not updated.');
  }
  return { claimNumber: row.claim_number || filled.claimNumber || '', filled };
}
