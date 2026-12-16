-- File every inspection report under Documents, signed or not.
--
-- Until now a quote reached the Documents tab only by being signed: advance_stage_on_quote_status
-- calls add_signed_quote_document when status becomes 'signed', and nothing else ever writes a
-- documents row for a quote. That loses the report in exactly the case it is needed most -- the
-- customer decides against going through insurance, so there is no signed contingency agreement,
-- and the walk of the roof that justifies the retail quote is filed nowhere.
--
-- So: every inspection report gets an entry as soon as it has a customer and a share token,
-- whatever its status. Of the 25 reports on this backend, every one already qualifies.
--
-- Notes on the choices here:
--
--   * type = 'document'. documents_type_check allows only contract, estimate, invoice, photo,
--     insurance, other, measurement, document and signed -- 'inspection' would be rejected. The
--     name carries the meaning instead, and 'document' is already in the app's TypeScript union,
--     so no UI change is needed on either platform. Both the web CRM and the mobile app read this
--     same table, so the entry appears in both for free.
--   * The URL is the share link, the same one add_signed_quote_document builds. Deduping on it
--     means a report already filed as 'Signed Agreement - ...' keeps that single entry rather
--     than gaining a second row pointing at the same link.
--   * A plain hyphen, not the en dash the signed-agreement name uses: the download handler strips
--     every character outside [A-Za-z0-9_- ] when building a filename, so an en dash becomes a
--     gap in the saved file's name.
--   * The whole body is wrapped so a failure here can never block saving a report. Filing is a
--     convenience; losing the rep's work to it would not be.

create or replace function public.add_inspection_report_document()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_url text;
begin
  if new.customer_id is null or new.share_token is null then
    return new;
  end if;

  v_url := 'https://trussctr.614restore.com/?token=' || new.share_token;

  if exists (select 1 from public.documents where url = v_url) then
    return new;
  end if;

  insert into public.documents (company_id, contact_id, customer_id, name, type, url)
  values (
    new.company_id, new.customer_id, new.customer_id,
    'Inspection Report - ' || coalesce(new.quote_number, ''),
    'document', v_url
  );

  return new;
exception when others then
  raise warning 'add_inspection_report_document(%) failed: %', new.id, sqlerrm;
  return new;
end;
$function$;

comment on function public.add_inspection_report_document() is
  'Files an inspection report under Documents regardless of status, so a report still has a home when the customer declines insurance and no signed agreement is ever produced.';

-- The WHEN clause keeps this off every ordinary quote: it only runs for inspection reports.
-- INSERT covers new reports; UPDATE covers a report that gains its customer or share token after
-- creation, and also means an archived report picks up its entry if it is ever restored.
drop trigger if exists quotes_add_inspection_report_document on public.quotes;
create trigger quotes_add_inspection_report_document
after insert or update on public.quotes
for each row
when (
  coalesce(new.project_type, '') = 'inspection_report'
  or coalesce(new.quote_structure_type, '') = 'inspection_report'
)
execute function public.add_inspection_report_document();

-- Backfill the reports that are live now. Archived reports are deliberately left alone: they were
-- put away on purpose, and resurfacing documents for them would be clutter. Restoring one is an
-- UPDATE, so the trigger above files it at that point.
insert into public.documents (company_id, contact_id, customer_id, name, type, url)
select q.company_id, q.customer_id, q.customer_id,
       'Inspection Report - ' || coalesce(q.quote_number, ''),
       'document',
       'https://trussctr.614restore.com/?token=' || q.share_token
from public.quotes q
where (coalesce(q.project_type, '') = 'inspection_report'
       or coalesce(q.quote_structure_type, '') = 'inspection_report')
  and coalesce(q.is_archived, false) = false
  and q.customer_id is not null
  and q.share_token is not null
  and not exists (
    select 1 from public.documents d
    where d.url = 'https://trussctr.614restore.com/?token=' || q.share_token
  );

notify pgrst, 'reload schema';
