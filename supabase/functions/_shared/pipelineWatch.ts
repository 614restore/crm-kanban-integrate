// Pipeline Watchdog rules: which customers have gone quiet, why that matters and what to do next.
// Pure functions with no imports, so the ai-bots Edge Function and the unit tests share them.
//
// "Activity" means something a person did to move the customer along: a stage change, a note, a quote
// being created, sent or opened, or an appointment that has taken place. An edit to the customer's row
// does not count, because automations touch rows without anyone working the lead.

export const DAY_MS = 86_400_000;

/** Days a customer may sit in a stage with no activity before the watchdog speaks up. */
export const STAGE_DEFAULT_DAYS: Record<string, number> = {
  new_lead: 2,
  inspection_scheduled: 3,
  adjuster_pending: 7,
  estimating: 3,
  quote_sent: 4,
  signed: 3,
  scheduling_material: 5,
  build: 14,
  final_walkthrough: 5,
  final_payment: 7,
};

export const STAGE_LABELS: Record<string, string> = {
  new_lead: 'New Lead',
  inspection_scheduled: 'Inspection Scheduled',
  adjuster_pending: 'Adjuster Pending',
  estimating: 'Estimating',
  quote_sent: 'Quote Sent',
  signed: 'Signed',
  scheduling_material: 'Scheduling & Materials',
  build: 'Build',
  final_walkthrough: 'Final Walkthrough',
  final_payment: 'Final Payment',
  closed: 'Closed',
  lost: 'Lost',
};

/** Stages where a message to the customer makes sense; in the others the next step is internal. */
const CUSTOMER_MESSAGE_STAGES = new Set(['new_lead', 'inspection_scheduled', 'quote_sent', 'signed', 'final_payment']);

export const stageLabel = (stage?: string | null): string =>
  STAGE_LABELS[stage ?? 'new_lead'] ?? (stage ? stage.replace(/_/g, ' ') : 'New Lead');

export interface WatchCustomer {
  id: string;
  first_name: string;
  last_name: string;
  pipeline_stage: string | null;
  assigned_to: string | null;
  created_at: string;
  status_changed_at: string | null;
}

/** What has happened around the customer, gathered by the Edge Function from other tables. */
export interface WatchActivity {
  lastNoteAt?: string | null;
  /** Latest of a quote being created, updated, sent or opened by the customer. */
  lastQuoteAt?: string | null;
  /** Latest appointment whose start time has already passed. */
  lastPastAppointmentAt?: string | null;
  /** True when an appointment is booked in the future. */
  hasUpcomingAppointment?: boolean;
  /** The newest quote's state, for the quote-specific advice. */
  quote?: { status: string | null; sent_at: string | null; viewed_at: string | null } | null;
}

export type Severity = 'normal' | 'high';

export interface Finding {
  customerId: string;
  stage: string;
  daysIdle: number;
  severity: Severity;
  reason: string;
  suggestedAction: string;
  /** Whether a follow-up to the customer is worth drafting. */
  wantsCustomerMessage: boolean;
}

const ts = (v?: string | null): number => {
  if (!v) return 0;
  const n = Date.parse(v);
  return Number.isFinite(n) ? n : 0;
};

/** The most recent thing anyone did for this customer, as a timestamp (ms). */
export function lastActivityMs(c: WatchCustomer, a: WatchActivity): number {
  return Math.max(ts(c.status_changed_at), ts(a.lastNoteAt), ts(a.lastQuoteAt), ts(a.lastPastAppointmentAt), ts(c.created_at));
}

/**
 * Whether this customer has stalled, and what to do about it. Returns null when the pipeline is moving
 * (recent activity, a booked appointment ahead) or the customer is finished (closed, lost).
 * `overrideDays` replaces the per-stage defaults when the company set one threshold for everything.
 */
export function assessCustomer(
  c: WatchCustomer,
  a: WatchActivity,
  now: Date = new Date(),
  overrideDays: number | null = null,
): Finding | null {
  const stage = c.pipeline_stage || 'new_lead';
  if (stage === 'closed' || stage === 'lost') return null;
  if (a.hasUpcomingAppointment) return null;

  const threshold = overrideDays ?? STAGE_DEFAULT_DAYS[stage] ?? 7;
  const daysIdle = Math.floor((now.getTime() - lastActivityMs(c, a)) / DAY_MS);
  if (daysIdle < threshold) return null;

  const severity: Severity = daysIdle >= threshold * 2 ? 'high' : 'normal';
  const label = stageLabel(stage);
  const q = a.quote;

  let reason = `In ${label} for ${daysIdle} days with no notes, quote activity or appointments.`;
  let suggestedAction = 'Add a note on where this stands and the next step, or move the customer to the right stage.';

  if (stage === 'new_lead') {
    reason = `New lead with no first contact for ${daysIdle} days.`;
    suggestedAction = 'Call or text now, then book the inspection. Leads contacted within a day close far more often.';
  } else if (stage === 'inspection_scheduled') {
    reason = `Nothing has happened for ${daysIdle} days since the inspection was booked and the customer is still in ${label}.`;
    suggestedAction = 'Mark the inspection complete and start the estimate, or reschedule it.';
  } else if (stage === 'adjuster_pending') {
    reason = `Waiting on the adjuster for ${daysIdle} days with no update.`;
    suggestedAction = 'Call the adjuster for a status, log what they say, and tell the customer where the claim stands.';
  } else if (stage === 'estimating') {
    reason = `Estimate has been in progress for ${daysIdle} days.`;
    suggestedAction = 'Finish and send the quote, or note what is holding it up.';
  } else if (stage === 'quote_sent') {
    const viewed = !!q?.viewed_at && ts(q.viewed_at) >= ts(q.sent_at);
    if (viewed) {
      reason = `The customer opened the quote but it has sat unsigned for ${daysIdle} days.`;
      suggestedAction = 'They have read it: call to answer questions and ask for the signature.';
    } else {
      reason = `The quote was sent ${daysIdle} days ago and has not been opened.`;
      suggestedAction = 'Call or text to make sure they received it, and resend if needed.';
    }
  } else if (stage === 'signed') {
    reason = `Signed ${daysIdle} days ago but the job is not scheduled yet.`;
    suggestedAction = 'Order materials, book a start date and tell the customer the plan.';
  } else if (stage === 'scheduling_material') {
    reason = `Materials and scheduling have sat for ${daysIdle} days.`;
    suggestedAction = 'Confirm the material order and give the customer a start date.';
  } else if (stage === 'build') {
    reason = `No update on the build for ${daysIdle} days.`;
    suggestedAction = 'Log progress and photos, and check in with the crew lead and the customer.';
  } else if (stage === 'final_walkthrough') {
    reason = `Final walkthrough still open after ${daysIdle} days.`;
    suggestedAction = 'Book the walkthrough with the customer and close out any punch-list items.';
  } else if (stage === 'final_payment') {
    reason = `Final payment still outstanding after ${daysIdle} days.`;
    suggestedAction = 'Send the final invoice reminder and follow up by phone.';
  }

  return {
    customerId: c.id,
    stage,
    daysIdle,
    severity,
    reason,
    suggestedAction,
    wantsCustomerMessage: CUSTOMER_MESSAGE_STAGES.has(stage),
  };
}

/** Most urgent first: high severity, then longest quiet. */
export function sortFindings<T extends { severity: Severity; daysIdle: number }>(list: T[]): T[] {
  return [...list].sort((x, y) => (x.severity === y.severity ? y.daysIdle - x.daysIdle : x.severity === 'high' ? -1 : 1));
}

// ── The AI's reply ────────────────────────────────────────────────────────────

export interface NudgeDraft {
  reason?: string;
  next_step?: string;
  channel?: 'sms' | 'email';
  message?: string;
}

const MAX_MESSAGE = 480;
const MAX_LINE = 240;

/** Strips anything that looks like a link or a phone number: a model must never invent contact details. */
export function stripInvented(text: string): string {
  return text
    .replace(/https?:\/\/\S+|www\.\S+/gi, '')
    .replace(/\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g, '')
    .replace(/\(?\b\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

/** Pulls the first JSON object out of a model reply, tolerating code fences, and cleans each field. */
export function parseNudgeDraft(raw: string): NudgeDraft | null {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let obj: any;
  try {
    obj = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object') return null;
  const line = (v: unknown, max: number) => (typeof v === 'string' ? stripInvented(v).slice(0, max).trim() : '');
  const out: NudgeDraft = {};
  const reason = line(obj.reason, MAX_LINE);
  const next = line(obj.next_step, MAX_LINE);
  const message = line(obj.message, MAX_MESSAGE);
  if (reason) out.reason = reason;
  if (next) out.next_step = next;
  if (message) {
    out.message = message;
    out.channel = obj.channel === 'email' ? 'email' : 'sms';
  }
  return out;
}

/** What to say when no AI key is set or the model fails: a plain, honest template the rep can edit. */
export function fallbackMessage(firstName: string, f: Finding, companyName: string): { channel: 'sms'; message: string } | null {
  if (!f.wantsCustomerMessage) return null;
  const hi = firstName ? `Hi ${firstName}, ` : 'Hi, ';
  const from = companyName ? ` this is ${companyName}.` : '';
  switch (f.stage) {
    case 'new_lead':
      return { channel: 'sms', message: `${hi}${from} Thanks for reaching out. When is a good time for a free roof inspection this week?`.replace(/\s+/g, ' ') };
    case 'inspection_scheduled':
      return { channel: 'sms', message: `${hi}${from} Following up on your inspection. Is there a time that works to go over what we found?`.replace(/\s+/g, ' ') };
    case 'quote_sent':
      return { channel: 'sms', message: `${hi}${from} Just checking in on the quote we sent. Do you have any questions I can answer?`.replace(/\s+/g, ' ') };
    case 'signed':
      return { channel: 'sms', message: `${hi}${from} Thank you again for choosing us. We are lining up materials and your start date and will confirm shortly.`.replace(/\s+/g, ' ') };
    case 'final_payment':
      return { channel: 'sms', message: `${hi}${from} Your project is complete. Whenever you are ready, we can take care of the final payment. Let me know if you have any questions.`.replace(/\s+/g, ' ') };
    default:
      return null;
  }
}
