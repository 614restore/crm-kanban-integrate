// Lead-content planning and cleaning, shared by the ai-bots Edge Function and the unit tests.
// No imports. The bot only ever writes drafts; a person approves and posts them.

export type Channel = 'facebook' | 'instagram' | 'google_business' | 'nextdoor' | 'any';
export type Kind = 'post' | 'review_request' | 'reply_template' | 'storm_post';

export interface PlanItem {
  channel: Channel;
  kind: Kind;
  topic: string;
}

const CHANNEL_GUIDE: Record<Channel, string> = {
  facebook: 'Facebook post: friendly and local, 2-4 short sentences, one clear call to action.',
  instagram: 'Instagram caption: 1-3 short sentences, then 4-6 relevant hashtags.',
  google_business: 'Google Business Profile update: factual and helpful, 2-3 sentences, one call to action.',
  nextdoor: 'Nextdoor post: neighborly and low-pressure, no hard sell, 2-4 sentences.',
  any: 'Short message that works on any channel.',
};

export const channelGuide = (c: Channel): string => CHANNEL_GUIDE[c];

/** Topics by month so posts match the season. Months are 0-11. */
const SEASONAL: string[][] = [
  ['ice dams and winter roof checks', 'signs of storm damage after winter weather'],
  ['ice dams and winter roof checks', 'why attic ventilation matters'],
  ['spring roof inspection checklist', 'checking for winter damage as it thaws'],
  ['spring storm season: what hail damage looks like', 'gutter cleaning and roof debris'],
  ['what hail and wind damage looks like from the ground', 'how an insurance claim works for roof damage'],
  ['summer heat and roof life', 'how to choose a roofing contractor'],
  ['summer storm readiness', 'what to do right after a storm'],
  ['storm damage you cannot see from the ground', 'the value of a free roof inspection'],
  ['fall roof inspection before winter', 'gutter and downspout care'],
  ['prepare your roof for winter', 'how long a new roof takes, start to finish'],
  ['winter prep: attic insulation and roof checks', 'what is covered by homeowners insurance'],
  ['year-end roof checkup', 'how to spot a roofing scam'],
];

export const seasonalTopics = (month: number): string[] => SEASONAL[((month % 12) + 12) % 12];

/**
 * A deterministic mix for the week: mostly useful posts across the channels, one review request, and a
 * reply template. `recentStorm` adds a storm-awareness post when there was weather in the service area.
 */
export function buildPlan(count: number, month: number, recentStorm: boolean): PlanItem[] {
  const n = Math.max(1, Math.min(14, Math.floor(count)));
  const topics = seasonalTopics(month);
  const channels: Channel[] = ['facebook', 'google_business', 'instagram', 'nextdoor'];
  const plan: PlanItem[] = [];
  if (recentStorm) {
    plan.push({ channel: 'facebook', kind: 'storm_post', topic: 'recent storms in our area and the free roof inspection we offer' });
  }
  if (plan.length < n) {
    plan.push({ channel: 'google_business', kind: 'review_request', topic: 'asking a happy customer for a Google review' });
  }
  if (plan.length < n) {
    plan.push({ channel: 'any', kind: 'reply_template', topic: 'replying to a comment or message asking for a roof estimate' });
  }
  let i = 0;
  while (plan.length < n) {
    plan.push({ channel: channels[i % channels.length], kind: 'post', topic: topics[i % topics.length] });
    i += 1;
  }
  return plan.slice(0, n);
}

export interface ParsedDraft {
  title: string;
  body: string;
}

const MAX_BODY = 1200;

/** Never let a model invent contact details or links: drop them so the company can add their own. */
const clean = (s: string): string =>
  s
    .replace(/https?:\/\/\S+|www\.\S+/gi, '')
    .replace(/\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g, '')
    .replace(/\(?\b\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();

/** Reads the model's JSON reply into a draft; null when it is unusable. */
export function parseDraft(raw: string): ParsedDraft | null {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const obj = JSON.parse(raw.slice(start, end + 1));
    const body = typeof obj?.body === 'string' ? clean(obj.body).slice(0, MAX_BODY) : '';
    if (body.length < 20) return null;
    const title = (typeof obj?.title === 'string' ? clean(obj.title) : '').slice(0, 90) || body.slice(0, 60);
    return { title, body };
  } catch {
    return null;
  }
}
