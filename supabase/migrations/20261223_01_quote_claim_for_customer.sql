-- Target: llamtjsquoqlejznmyjl (TrussCENTER / TrussCTR shared backend).
--
-- THE CUSTOMER'S QUOTE LINK SHOWS THEIR CLAIM DETAILS. Read-only; changes no row. Safe to run more than once.
-- Returns the claim fields of the customer on the one quote matching the share token, like the other
-- get_quote_*_for_customer functions. Until it is applied the quote link simply shows no claim block.

create or replace function public.get_quote_claim_for_customer(share_token text)
returns table (
  insurance_company text,
  policy_number text,
  claim_number text,
  date_of_loss text,
  adjuster_name text,
  adjuster_phone text
)
language sql security definer set search_path = public stable
as $$
  select c.insurance_company::text, c.policy_number::text, c.claim_number::text,
         c.date_of_loss::text, c.adjuster_name::text, c.adjuster_phone::text
  from public.quotes q
  join public.customers c on c.id = q.customer_id
  where q.share_token = get_quote_claim_for_customer.share_token
    and q.share_token is not null;
$$;

revoke all on function public.get_quote_claim_for_customer(text) from public;
grant execute on function public.get_quote_claim_for_customer(text) to anon, authenticated;

notify pgrst, 'reload schema';
