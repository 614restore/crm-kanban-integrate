import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// QuoteBuilder is too large to mount in a unit test, so this pins the save rules in its source: the database
// freezes line items once the customer has opened (viewed) or signed a quote, and the editor must not fight it.
const src = fs.readFileSync(path.resolve(__dirname, '../../src/components/QuoteBuilder.tsx'), 'utf8');

describe('QuoteBuilder save on a quote the customer has opened', () => {
  it('skips the line item rewrite and pricing columns unless the save is a send', () => {
    expect(src).toContain("const pricingFrozen = !andSend && existingStatus === 'viewed';");
    expect(src).toContain('if (itemsForSave.length > 0 && !pricingFrozen) {');
    expect(src).toContain('if (quoteOptions.length > 0 && !pricingFrozen) {');
    expect(src).toContain('delete rowUpdate[k]');
  });

  it('leaves out every column that holds pricing', () => {
    const block = /const FROZEN_PRICING_FIELDS = \[([\s\S]*?)\] as const;/.exec(src)?.[1] ?? '';
    for (const col of ['good_total', 'better_total', 'best_total', 'manual_good_total', 'use_manual_totals', 'price_adj_pct', 'upgrades']) {
      expect(block).toContain(`'${col}'`);
    }
  });

  it('learns the real status after a refusal instead of calling every lock "signed"', () => {
    expect(src).toContain(".from('quotes').select('status').eq('id', savedQuoteId).maybeSingle()");
    expect(src).toContain("fresh?.status === 'signed'");
    expect(src).toContain('The customer has opened this quote, so its pricing is locked');
  });
});
