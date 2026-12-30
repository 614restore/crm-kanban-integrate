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

Reply with only this JSON, no other text:
{"prices":[{"n":1,"price":0.00,"url":"https://page-the-price-came-from"}]}

Use only figures from pages you actually opened in this search. Leave out any item you cannot find a published price for. Never estimate from memory.`;
}

/** `searched` is the search tool's own record; a price whose site is not in it is dropped. */
export function parsePrices(content: string, searched: string, count: number): FoundPrice[] {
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
    const url = String(row?.url ?? '').trim();
    if (!Number.isInteger(index) || index < 0 || index >= count) continue;
    if (!Number.isFinite(price) || price <= 0 || !/^https?:\/\/[^\s"<>]+$/.test(url)) continue;
    if (searched && !searched.includes(new URL(url).hostname.replace(/^www\./, ''))) continue;
    if (!found.some((f) => f.index === index)) found.push({ index, price, url });
  }
  return found;
}
