export interface PriceRequest {
  description: string;
  unit: string;
}

export interface FoundPrice {
  /** Position of the line in the request. */
  index: number;
  price: number;
  url: string;
}

export function buildPrompt(place: string, lines: PriceRequest[]): string {
  return `Search the web for current installed unit prices for residential exterior work near ${place}.

Each price is what a contractor charges per unit, labor and material together, before overhead, profit and sales tax. A "remove" item is labor and disposal only. Assume vinyl siding and aluminum trim unless the item says otherwise. A waste percentage in the item is already in the quantity, so do not add it to the price.

Items:
${lines.map((l, i) => `${i + 1}. ${l.description} (per ${l.unit})`).join('\n')}

When you have finished searching, write your answer as your reply (there is no tool for it). Write only this JSON:
{"prices":[{"n":1,"price":0.00,"url":"https://page-the-price-came-from"}]}

Use only figures from pages you actually opened in this search. Leave out any item you cannot find a published price for. Never estimate from memory.`;
}

/** Representative prices from the model's own knowledge, with no web search. */
export function buildBenchmarkPrompt(place: string, lines: PriceRequest[]): string {
  return `You are pricing a residential exterior estimate near ${place}. Give a representative current installed unit price in that market for every item, the kind of figure an estimator would use as a starting benchmark.

Each price is per unit, labor and material together, before overhead, profit and sales tax. A "remove" item is labor and disposal only. Assume vinyl siding, aluminum trim and laminated asphalt shingles unless the item says otherwise. A waste percentage in the item is already in the quantity, so do not add it to the price.

Items:
${lines.map((l, i) => `${i + 1}. ${l.description} (per ${l.unit})`).join('\n')}

Reply with only this JSON:
{"prices":[{"n":1,"price":0.00}]}`;
}

/**
 * `searched` is the search tool's own record; a price whose site is not in it is dropped.
 * Benchmark replies cite no pages, so `needUrl` is false for them.
 */
export function parsePrices(content: string, searched: string, count: number, needUrl = true): FoundPrice[] {
  const text = content.replace(/【[^】]*】/g, '');
  let rows: unknown;
  try {
    rows = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1))?.prices;
  } catch {
    return [];
  }
  if (!Array.isArray(rows)) return [];
  const found: FoundPrice[] = [];
  for (const row of rows) {
    const index = Number(row?.n) - 1;
    const price = Math.round(Number(row?.price) * 100) / 100;
    const url = needUrl ? String(row?.url ?? '').trim() : '';
    if (!Number.isInteger(index) || index < 0 || index >= count) continue;
    if (!Number.isFinite(price) || price <= 0) continue;
    if (needUrl && !/^https?:\/\/[^\s"<>]+$/.test(url)) continue;
    if (needUrl && searched && !searched.includes(new URL(url).hostname.replace(/^www\./, ''))) continue;
    if (!found.some((f) => f.index === index)) found.push({ index, price, url });
  }
  return found;
}
