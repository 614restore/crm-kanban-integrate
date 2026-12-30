// The insurance claim details every quote and report shows on its first page.

/** [label, value] pairs for the claim. Empty when there is no insurer and no claim number. */
export const claimRows = (quote: any, customer: any): Array<[string, string]> => {
  const insurer = quote?.insurance_company_name || customer?.insurance_company || '';
  const claim = quote?.claim_number || customer?.claim_number || '';
  if (!insurer && !claim) return [];
  // Date-only values are read at noon so the day never shifts with the time zone.
  const loss = customer?.date_of_loss
    ? new Date(`${String(customer.date_of_loss).slice(0, 10)}T12:00:00`).toLocaleDateString('en-US')
    : '';
  const rows: Array<[string, string]> = [
    ['Claim #', claim],
    ['Insurance', insurer],
    ['Policy #', customer?.policy_number || ''],
    ['Date of loss', loss],
    ['Adjuster', [customer?.adjuster_name, customer?.adjuster_phone].filter(Boolean).join(' · ')],
  ];
  return rows.filter(([, value]) => value);
};
