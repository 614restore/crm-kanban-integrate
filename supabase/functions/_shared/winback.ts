// Win-Back Bot rules and email wording, kept free of I/O so they can be tested (winback.test.ts).
//
// Who qualifies: a customer with an email address who has not unsubscribed, has no signed project, and
// has had no activity for at least `afterDays` (90 by default), because they were marked lost or
// declined, their claim was denied, they had a quote (retail or insurance) they never signed, or, when
// the company includes them, they are still in the pipeline but have gone quiet.

export type WinbackReason = 'lost' | 'declined' | 'claim_denied' | 'no_project' | 'stalled';

export interface WinbackCustomer {
  id: string;
  first_name: string | null;
  last_name: string | null;
  email: string | null;
  email_opt_out: boolean | null;
  status: string | null;
  pipeline_stage: string | null;
  is_retail: boolean | null;
  is_archived: boolean | null;
  claim_denied: boolean | null;
  contingency_signed_at: string | null;
  contingency_cancel_signed_at: string | null;
  project_type: string | null;
  created_at: string;
  status_changed_at: string | null;
  assigned_to: string | null;
}

export interface WinbackActivity {
  /** Latest note, quote change, appointment or stage change. */
  lastActivityAt?: string | null;
  hasSignedQuote?: boolean;
  hasQuote?: boolean;
}

export interface WinbackCandidate {
  reason: WinbackReason;
  detail: string;
  daysQuiet: number;
}

const DAY_MS = 86_400_000;
const LOST = new Set(['lost', 'declined', 'cancelled', 'canceled']);
// A job in production or done: not a win-back.
const ACTIVE_JOB = new Set(['signed', 'completed', 'cleanup', 'closed', 'in_production', 'production', 'paid', 'final_payment']);
const ACTIVE_STAGE = new Set(['signed', 'scheduling_material', 'build', 'final_walkthrough', 'final_payment', 'closed', 'completed']);

export const isEmail = (v: string | null | undefined): v is string =>
  typeof v === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v.trim());

export function assessWinback(
  c: WinbackCustomer,
  a: WinbackActivity,
  now: Date,
  opts: { afterDays: number; includeStalled: boolean },
): WinbackCandidate | null {
  if (!isEmail(c.email) || c.email_opt_out) return null;
  if (a.hasSignedQuote) return null;
  const status = String(c.status ?? '').toLowerCase();
  const stage = String(c.pipeline_stage ?? '').toLowerCase();
  const lost = LOST.has(status) || stage === 'lost';
  if (!lost && (ACTIVE_JOB.has(status) || ACTIVE_STAGE.has(stage))) return null;
  // A signed contingency that was not cancelled is a live insurance job, unless the claim was denied.
  const liveContingency = !!c.contingency_signed_at && !c.contingency_cancel_signed_at;
  if (liveContingency && !c.claim_denied) return null;
  // Archived customers are left alone unless they were archived as lost.
  if (c.is_archived && !lost) return null;

  const last = [a.lastActivityAt, c.status_changed_at, c.created_at]
    .filter((x): x is string => !!x)
    .reduce((m, x) => (Date.parse(x) > m ? Date.parse(x) : m), 0);
  const daysQuiet = Math.floor((now.getTime() - last) / DAY_MS);
  if (!last || daysQuiet < opts.afterDays) return null;

  const months = Math.max(1, Math.round(daysQuiet / 30));
  const ago = `${months} month${months === 1 ? '' : 's'}`;
  if (lost) return { reason: 'lost', detail: `Marked lost; no activity for ${ago}.`, daysQuiet };
  if (c.claim_denied) return { reason: 'claim_denied', detail: `Insurance claim denied ${ago} ago; may still want the work done.`, daysQuiet };
  if (a.hasQuote && c.is_retail) return { reason: 'declined', detail: `Retail quote never signed; quiet for ${ago}.`, daysQuiet };
  if (a.hasQuote) return { reason: 'no_project', detail: `Quote never signed; quiet for ${ago}.`, daysQuiet };
  if (!opts.includeStalled) return null;
  return { reason: 'stalled', detail: `Still in the pipeline with no project after ${ago}.`, daysQuiet };
}

export const REASON_LABEL: Record<WinbackReason, string> = {
  lost: 'Lost lead',
  declined: 'Retail quote not signed',
  claim_denied: 'Claim denied',
  no_project: 'Quote not signed',
  stalled: 'Gone quiet',
};

export interface EmailFacts {
  firstName: string;
  companyName: string;
  repName: string | null;
  projectType: string | null;
  reason: WinbackReason;
  discountPct: number;
  offerExpires: string | null; // e.g. "January 11, 2027"
}

export const pct = (n: number) => `${Number.isInteger(n) ? n : n.toFixed(1)}%`;

export const WINBACK_SYSTEM =
  'You write a short follow-up email from a local roofing and exterior contractor to a past prospect who did not go ' +
  'ahead with their project. Reply with ONE JSON object and nothing else: {"subject": string, "body": string}. ' +
  'The body is plain text: a greeting with the first name, two or three short paragraphs, and a sign-off with the ' +
  'sender name and company. Be warm, brief and respectful, never pushy or guilt-tripping, no emojis. Ask whether ' +
  'they still want the project done and invite them to reply to this email. If a discount is given, state the exact ' +
  'percentage and the exact end date once; never invent any other price, discount, financing, guarantee, warranty, ' +
  'deadline, link, phone number or email address. Do not mention insurance unless the facts mention it. Never ' +
  'mention AI or that this is automated. Subject under 60 characters.';

export function winbackPrompt(f: EmailFacts): string {
  const situation: Record<WinbackReason, string> = {
    lost: 'They looked at a project with us a while ago but decided not to go ahead.',
    declined: 'They got a retail (out-of-pocket) quote from us but did not move forward.',
    claim_denied: 'Their insurance claim was denied, so the work never happened. They may still want it done as a retail project.',
    no_project: 'They got a quote from us but never signed it.',
    stalled: 'We started working with them but the project never got off the ground.',
  };
  return [
    `Company: ${f.companyName}`,
    `Sender: ${f.repName ?? `the ${f.companyName} team`}`,
    `Customer first name: ${f.firstName || 'there'}`,
    `Project: ${f.projectType ?? 'roofing / exterior work'}`,
    `Situation: ${situation[f.reason]}`,
    f.discountPct > 0
      ? `Offer: ${pct(f.discountPct)} off their project if they move forward by ${f.offerExpires}.`
      : 'Offer: none. Do not mention any discount.',
  ].join('\n');
}

export function parseWinbackDraft(raw: string): { subject: string; body: string } | null {
  const cleaned = raw.replace(/```json|```/gi, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const o = JSON.parse(cleaned.slice(start, end + 1));
    const subject = typeof o.subject === 'string' ? o.subject.trim().slice(0, 120) : '';
    const body = typeof o.body === 'string' ? o.body.trim().slice(0, 3000) : '';
    if (!subject || body.length < 40) return null;
    return { subject, body };
  } catch {
    return null;
  }
}

/** A plain, honest email for when there is no AI key or the AI fails. */
export function fallbackWinback(f: EmailFacts): { subject: string; body: string } {
  const who = f.repName ?? `The ${f.companyName} team`;
  const project = f.projectType ? `your ${f.projectType.toLowerCase()} project` : 'your project';
  const opener: Record<WinbackReason, string> = {
    lost: `A while back we talked about ${project}, and I wanted to check in.`,
    declined: `A while back we put together a quote for ${project}, and I wanted to check in.`,
    claim_denied: `I know your insurance claim didn't go the way you hoped. Many homeowners still choose to get the work done, and I wanted to check in.`,
    no_project: `A while back we put together a quote for ${project}, and I wanted to check in.`,
    stalled: `It's been a while since we last spoke about ${project}, and I wanted to check in.`,
  };
  const offer =
    f.discountPct > 0
      ? `If you're still thinking about it, we'd like to make it easier: we can take ${pct(f.discountPct)} off your project if you decide to move forward by ${f.offerExpires}.`
      : `If you're still thinking about it, we'd be glad to take another look and answer any questions.`;
  const body = [
    `Hi ${f.firstName || 'there'},`,
    `${opener[f.reason]} Is this something you'd still like to get done?`,
    offer,
    `Just reply to this email and we'll set up a time that works for you. If the work is already done or you're no longer interested, no problem at all.`,
    `Thanks,\n${who}\n${f.companyName}`,
  ].join('\n\n');
  const subject = f.discountPct > 0 ? `Still planning ${project}? ${pct(f.discountPct)} off` : `Still planning ${project}?`;
  return { subject: subject.slice(0, 80), body };
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export interface EmailFrame {
  companyName: string;
  companyAddress: string | null;
  companyPhone: string | null;
  logoUrl: string | null;
  color: string | null;
  discountPct: number;
  offerExpires: string | null;
  unsubscribeUrl: string;
}

/** The sent email: the plain-text body as paragraphs, the offer in a box, and the required footer. */
export function winbackHtml(body: string, f: EmailFrame): string {
  const color = /^#[0-9a-f]{3,8}$/i.test(f.color ?? '') ? f.color! : '#1e3a5f';
  const paras = body
    .split(/\n{2,}/)
    .map((p) => `<p style="margin:0 0 14px;line-height:1.55">${esc(p.trim()).replace(/\n/g, '<br>')}</p>`)
    .join('');
  const offer =
    f.discountPct > 0
      ? `<div style="margin:18px 0;padding:14px 16px;border-radius:10px;background:#fff7ed;border:1px solid #fdba74">
           <div style="font-size:20px;font-weight:700;color:#9a3412">${esc(pct(f.discountPct))} off your project</div>
           <div style="font-size:14px;color:#7c2d12;margin-top:4px">When you move forward by ${esc(f.offerExpires ?? '')}. Reply to this email to claim it.</div>
         </div>`
      : '';
  const contact = [f.companyAddress, f.companyPhone].filter(Boolean).map((x) => esc(x!)).join(' · ');
  return `<!doctype html><html><body style="margin:0;background:#f3f4f6;font-family:Arial,Helvetica,sans-serif;color:#111827">
<div style="max-width:560px;margin:0 auto;padding:24px 16px">
  <div style="background:#fff;border-radius:12px;overflow:hidden;border:1px solid #e5e7eb">
    <div style="background:${color};padding:16px 20px;color:#fff;font-weight:700;font-size:18px">
      ${f.logoUrl ? `<img src="${esc(f.logoUrl)}" alt="${esc(f.companyName)}" style="max-height:40px;vertical-align:middle">` : esc(f.companyName)}
    </div>
    <div style="padding:22px 20px;font-size:15px">${paras}${offer}</div>
  </div>
  <p style="font-size:12px;color:#6b7280;text-align:center;margin:16px 0 4px">${esc(f.companyName)}${contact ? ` · ${contact}` : ''}</p>
  <p style="font-size:12px;color:#6b7280;text-align:center;margin:0">
    Don't want these emails? <a href="${esc(f.unsubscribeUrl)}" style="color:#6b7280">Unsubscribe</a>.
  </p>
</div></body></html>`;
}

/** Plain-text version for mail clients that prefer it. */
export function winbackText(body: string, f: EmailFrame): string {
  const offer = f.discountPct > 0 ? `\n\n${pct(f.discountPct)} off your project when you move forward by ${f.offerExpires}. Reply to this email to claim it.` : '';
  const contact = [f.companyAddress, f.companyPhone].filter(Boolean).join(' · ');
  return `${body}${offer}\n\n--\n${f.companyName}${contact ? `\n${contact}` : ''}\nUnsubscribe: ${f.unsubscribeUrl}`;
}
