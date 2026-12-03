import { describe, it, expect } from 'vitest';
import {
  formFromScope,
  normalizeDate,
  parseAddress,
  splitInsuredName,
  totalOptions,
  validateScopeForm,
} from '@/lib/scopeCustomer';

describe('new customer from an insurance scope', () => {
  it('splits the insured names estimates print', () => {
    expect(splitInsuredName('John Smith')).toMatchObject({ firstName: 'John', lastName: 'Smith', secondFirstName: '' });
    expect(splitInsuredName('SMITH, JOHN')).toMatchObject({ firstName: 'John', lastName: 'Smith' });
    expect(splitInsuredName('SMITH, JOHN & JANE')).toEqual({ firstName: 'John', lastName: 'Smith', secondFirstName: 'Jane', secondLastName: 'Smith' });
    expect(splitInsuredName('John & Jane Smith')).toEqual({ firstName: 'John', lastName: 'Smith', secondFirstName: 'Jane', secondLastName: 'Smith' });
    expect(splitInsuredName('John Smith and Jane Doe')).toEqual({ firstName: 'John', lastName: 'Smith', secondFirstName: 'Jane', secondLastName: 'Doe' });
    expect(splitInsuredName('ROBERT MCDONALD JR')).toMatchObject({ firstName: 'Robert', lastName: 'McDonald Jr' });
    expect(splitInsuredName(null).firstName).toBe('');
  });

  it('splits a property address, and keeps an unrecognised one whole', () => {
    expect(parseAddress('123 MAIN ST, COLUMBUS, OH 43215')).toEqual({ address: '123 Main St', city: 'Columbus', state: 'OH', zip: '43215' });
    expect(parseAddress('45 Oak Ave\nWesterville, oh 43081-1234')).toEqual({ address: '45 Oak Ave', city: 'Westerville', state: 'OH', zip: '43081' });
    expect(parseAddress('Lot 7 County Road 12')).toEqual({ address: 'Lot 7 County Road 12', city: '', state: '', zip: '' });
  });

  it('reads the date formats estimates use', () => {
    expect(normalizeDate('2026-06-14')).toBe('2026-06-14');
    expect(normalizeDate('6/14/2026')).toBe('2026-06-14');
    expect(normalizeDate('06-14-26')).toBe('2026-06-14');
    expect(normalizeDate('June 14, 2026')).toBe('2026-06-14');
    expect(normalizeDate('2/30/2026')).toBeNull();
    expect(normalizeDate('sometime')).toBeNull();
  });

  it('offers the totals in order and fills the form', () => {
    const x = {
      insured_name: 'SMITH, JOHN', property_address: '123 Main St, Columbus, OH 43215', carrier: 'State Farm',
      claim_number: ' 35-1234 ', loss_date: '6/14/2026', deductible: 1000, replacement_cost_value: 18500.25, actual_cash_value: 14000,
    };
    expect(totalOptions(x).map((o) => o.key)).toEqual(['rcv', 'acv']);
    const f = formFromScope(x);
    expect(f).toMatchObject({ firstName: 'John', city: 'Columbus', insuranceCompany: 'State Farm', claimNumber: '35-1234', dateOfLoss: '2026-06-14', deductible: '1000' });
    expect(validateScopeForm(f, 18500.25)).toBeNull();
    expect(validateScopeForm(f, null)).toMatch(/project total/);
    expect(validateScopeForm({ ...f, address: '' }, 1)).toMatch(/address/);
  });
});
