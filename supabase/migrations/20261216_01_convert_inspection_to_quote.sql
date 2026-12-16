-- Turn a finished inspection report into a retail quote, photos and all.
--
-- An inspection report is a quotes row with quote_structure_type and project_type both
-- set to 'inspection_report'. Once the rep has walked the roof and the report is done
-- -- signed or not -- the next step is to price the work, and everything the report
-- already holds (above all the elevation photos) belongs on that quote.
--
-- duplicate_quote already does the hard part: it copies quote_photos, quote_options,
-- quote_line_items, quote_upgrades and quote_financing, and it already drops the
-- signatures, the sent/viewed history, payments, customer selections and job stage.
-- The copied photo rows carry the same photo_url, so nothing is re-uploaded and the
-- bucket does not grow. This builds on it rather than repeating 80 lines of column
-- surgery that would then have to be kept in step with it.
--
-- What duplicate_quote cannot know is that this copy is meant to stop being an
-- inspection report:
--
--   * quote_structure_type / project_type -- the quotes_set_is_inspection_report
--     trigger derives is_inspection_report from these two on INSERT and UPDATE, so
--     setting them here is what makes the copy a real quote everywhere that flag is
--     read (the ops dashboard filters on it, the mobile app lists reports by it).
--   * contingency_enabled -- every inspection report in the account has it on. It is
--     the insurance contingency agreement; a retail quote is the non-insurance path,
--     so it goes off.
--   * quote_number -- duplicate_quote takes the prefix from the source, so the copy
--     would stay IC-. Retail quotes are QT-. next_quote_number is not deployed on this
--     backend (the app falls back to a clock-based number), so this mirrors
--     duplicate_quote's own retry loop rather than calling a function that is absent.
--   * cover_page_title -- duplicate_quote prefixes it with 'Copy of ', which on an
--     inspection report reads 'Copy of Inspection Report'. Cleared, so the new quote
--     falls back to the normal default.
--
-- Draft reports convert too, on purpose: a report is finished when the rep says it is,
-- and most in the account are still drafts.
--
-- SECURITY INVOKER, exactly like duplicate_quote: the caller's RLS decides which quotes
-- they may read and write, so this grants nobody access they did not already have.

create or replace function public.convert_inspection_to_quote(p_quote_id uuid)
returns uuid
language plpgsql
set search_path to 'public'
as $function$
declare
  v_src    public.quotes;
  v_new    uuid;
  v_number text;
begin
  select * into v_src from public.quotes where id = p_quote_id;
  if not found then
    raise exception 'Quote % not found', p_quote_id
      using hint = 'It may have been deleted. Refresh and try again.';
  end if;

  if coalesce(v_src.project_type, '') <> 'inspection_report'
     and coalesce(v_src.quote_structure_type, '') <> 'inspection_report' then
    raise exception 'Quote % is not an inspection report', v_src.quote_number
      using hint = 'Use Duplicate to copy a quote.';
  end if;

  -- Copies the photos, options, line items, upgrades and financing; strips the
  -- signatures, sends, payments and selections; returns a draft.
  v_new := public.duplicate_quote(p_quote_id);

  loop
    v_number := 'QT-' || extract(year from now())::int || '-'
                || lpad((floor(random() * 10000))::int::text, 4, '0');
    exit when not exists (select 1 from public.quotes where quote_number = v_number);
  end loop;

  update public.quotes
  set quote_structure_type = 'tiered',
      project_type         = 'exterior',
      contingency_enabled  = false,
      quote_number         = v_number,
      cover_page_title     = null,
      updated_at           = now()
  where id = v_new;

  return v_new;
end;
$function$;

comment on function public.convert_inspection_to_quote(uuid) is
  'Creates a retail (tiered) draft quote from an inspection report, carrying its photos over. Raises if the source is not an inspection report.';

-- Signed-in users and the service role for jobs; not anon, not PUBLIC.
--
-- The revoke from anon is not redundant. This backend carries ALTER DEFAULT PRIVILEGES
-- on schema public granting EXECUTE to anon on every function created there, so a new
-- function arrives callable by the customer-portal role unless it is taken away by
-- name -- revoking from PUBLIC does not reach a direct grant. Nothing is exposed either
-- way, since SECURITY INVOKER means an anon caller's RLS hides every quote and the
-- lookup just raises 'not found', but the customer portal has no business calling this.
revoke all on function public.convert_inspection_to_quote(uuid) from public;
revoke all on function public.convert_inspection_to_quote(uuid) from anon;
grant execute on function public.convert_inspection_to_quote(uuid) to authenticated, service_role;

notify pgrst, 'reload schema';
