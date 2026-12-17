-- Target: llamtjsquoqlejznmyjl (TrussCENTER / TrussCTR shared backend).
--
-- ONLY AN OWNER CAN ADD, CHANGE OR REMOVE THE LINE ITEMS ON A SIGNED QUOTE.
--
-- DRAFT. Not applied. Rehearse it first (see the end of this file), then apply it only when told to.
--
-- Before: the quote_line_items insert / update / delete policies (20261003_06_follow_web_roles.sql) refuse
-- any change once a quote is 'viewed' or 'signed', for everyone, owners included. The web app and the phone
-- app now let an owner edit a signed quote's line items and press Save, so without this change that save is
-- refused by the database and the owner sees an error.
--
-- After: the rule lives in one function, can_edit_quote_line_items(quote_id), and the three policies call it.
-- A person may change a quote's line items when they are an active member of the quote's company and either
--   a) the quote is not 'viewed' or 'signed' and they created it or hold a manager-type role (exactly as
--      before), or
--   b) the quote is 'signed' and their role is 'owner'.
-- Nobody else can touch a signed quote's line items, whatever the app does. A 'viewed' quote stays locked
-- for everyone, as before.
--
-- Unchanged on purpose: reading line items; the customer's shared view; the "total cannot be set to zero"
-- guard on signed quotes (20261003_13_signed_quote_total_guard.sql), which still applies to owners; service
-- role and edge functions, which bypass row-level security as they always have.
--
-- Not included: a record of who changed what. An owner's edit is not logged anywhere yet.
--
-- Safe to run more than once. Changes no row.

create or replace function public.can_edit_quote_line_items(p_quote_id uuid)
 returns boolean
 language sql
 stable
 security definer
 set search_path to 'public'
as $function$
  select exists (
    select 1
      from public.quotes q
      join public.team_members tm on tm.company_id = q.company_id
     where q.id = p_quote_id
       and tm.user_id = auth.uid()
       and tm.is_active = true
       and (
            (q.status <> all (array['viewed', 'signed'])
              and (q.created_by = tm.id or public.is_manager_role(tm.role)))
         or (q.status = 'signed' and tm.role = 'owner')
       )
  );
$function$;

revoke all on function public.can_edit_quote_line_items(uuid) from public, anon;
grant execute on function public.can_edit_quote_line_items(uuid) to authenticated;

drop policy if exists quote_line_items_insert on public.quote_line_items;
create policy quote_line_items_insert on public.quote_line_items
  for insert
  with check (public.can_edit_quote_line_items(quote_id));

drop policy if exists quote_line_items_update on public.quote_line_items;
create policy quote_line_items_update on public.quote_line_items
  for update
  using (public.can_edit_quote_line_items(quote_id))
  with check (public.can_edit_quote_line_items(quote_id));

drop policy if exists quote_line_items_delete on public.quote_line_items;
create policy quote_line_items_delete on public.quote_line_items
  for delete
  using (public.can_edit_quote_line_items(quote_id));

notify pgrst, 'reload schema';

-- ------------------------------------------------------------------------------------------------------
-- REHEARSAL (run this block on its own, never as part of the migration; it ends in ROLLBACK so nothing is
-- saved). Replace the three ids: a signed quote, an owner of that quote's company, and a non-owner
-- (for example a sales rep) of the same company.
--
--   begin;
--   -- the migration above goes here when rehearsing
--
--   -- as the owner: should return true, and an update should change 1 row
--   select set_config('request.jwt.claim.sub', '<OWNER_USER_ID>', true);
--   set local role authenticated;
--   select public.can_edit_quote_line_items('<SIGNED_QUOTE_ID>');                       -- expect true
--   update public.quote_line_items set quantity = quantity where quote_id = '<SIGNED_QUOTE_ID>';  -- expect UPDATE n, n > 0
--
--   -- as a non-owner: should return false, and an update should change 0 rows
--   reset role;
--   select set_config('request.jwt.claim.sub', '<NON_OWNER_USER_ID>', true);
--   set local role authenticated;
--   select public.can_edit_quote_line_items('<SIGNED_QUOTE_ID>');                       -- expect false
--   update public.quote_line_items set quantity = quantity where quote_id = '<SIGNED_QUOTE_ID>';  -- expect UPDATE 0
--
--   rollback;
-- ------------------------------------------------------------------------------------------------------
