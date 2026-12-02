// deno test supabase/functions/read-insurance-scope/breakdown.test.ts
import { buildBreakdown } from './breakdown.ts';

const eq = (a: unknown, b: unknown, what: string) => {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
};

// Figures as printed on Allstate estimate LARRY_SOUTH9 (claim 0842459869).
const larry = [
  { name: 'AA-Dwelling', line_item_total: '4,533.42', sales_tax: 102.57, replacement_cost_value: '$4,635.99', recoverable_depreciation: 222.84, actual_cash_value: 4413.15 },
  { name: 'BB-Other Structures', line_item_total: 2120.47, sales_tax: 54.67, replacement_cost_value: 2175.14, non_recoverable_depreciation: '<0.00>', actual_cash_value: 2175.14 },
];

Deno.test('matches the hand-made breakdown when the deductible per coverage is not printed', () => {
  const b = buildBreakdown(larry, { deductible: 4620 })!;
  eq(b.coverages.map((c) => c.deductible), [4413.15, 206.85], 'deductible spread');
  eq(b.coverages.map((c) => c.upfront), [0, 1968.29], 'upfront');
  eq(b.coverages.map((c) => c.max_claim), [222.84, 1968.29], 'max claim');
  eq(b.totals, {
    line_items: 6653.89, overhead_and_profit: 0, sales_tax: 157.24, rcv: 6811.13,
    recoverable_depreciation: 222.84, non_recoverable_depreciation: 0, acv: 6588.29,
    deductible: 4620, upfront: 1968.29, max_claim: 2191.13,
  }, 'totals');
  eq(b.checks, [], 'checks');
});

Deno.test('uses the deductible the estimate printed for each coverage', () => {
  const b = buildBreakdown(
    [{ ...larry[0], deductible_applied: '(4,413.15)' }, { ...larry[1], deductible_applied: 206.85 }],
    { deductible: 4620, replacement_cost_value: 6811.13 },
  )!;
  eq(b.coverages.map((c) => c.upfront), [0, 1968.29], 'upfront');
  eq(b.checks, [], 'checks');
});

Deno.test('flags figures that do not add up', () => {
  const b = buildBreakdown([{ ...larry[0], replacement_cost_value: 4700 }], { deductible: 500, replacement_cost_value: 9999 })!;
  if (b.checks.length !== 3) throw new Error(`expected 3 checks, got ${JSON.stringify(b.checks)}`);
});

Deno.test('a claim below the deductible pays nothing upfront', () => {
  const b = buildBreakdown([{ name: 'Dwelling', line_item_total: 1000, actual_cash_value: 1000 }], { deductible: 2500 })!;
  eq(b.totals.upfront, 0, 'upfront');
  eq(b.coverages[0].deductible, 1000, 'deductible capped at ACV');
});

Deno.test('nothing usable gives no breakdown', () => {
  eq(buildBreakdown([], {}), null, 'empty');
  eq(buildBreakdown('nope', {}), null, 'not a list');
});
