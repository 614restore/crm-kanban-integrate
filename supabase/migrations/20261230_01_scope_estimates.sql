-- Target: llamtjsquoqlejznmyjl (TrussCENTER / TrussCTR shared backend).
--
-- SAVED SCOPE ESTIMATES: the totals of an estimate built in the scope builder, next to its saved PDF.
-- Adds one table and changes no existing row. Safe to run more than once.
-- Deleting the PDF from the customer's Documents removes its estimate here too.

create table if not exists public.scope_estimates (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  customer_id uuid not null references public.customers(id) on delete cascade,
  document_id uuid not null references public.documents(id) on delete cascade,
  title text not null,
  total numeric not null check (total >= 0),
  carrier_total numeric,
  unpriced_lines integer not null default 0,
  status text not null default 'pending' check (status in ('pending', 'approved')),
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now()
);

create index if not exists scope_estimates_customer_idx on public.scope_estimates (customer_id, created_at desc);
create index if not exists scope_estimates_company_idx on public.scope_estimates (company_id);
create index if not exists scope_estimates_document_idx on public.scope_estimates (document_id);

alter table public.scope_estimates enable row level security;

-- Only the status can be changed after saving.
revoke all on public.scope_estimates from anon, authenticated;
grant select, insert, delete on public.scope_estimates to authenticated;
grant update (status) on public.scope_estimates to authenticated;

drop policy if exists scope_estimates_sel on public.scope_estimates;
create policy scope_estimates_sel on public.scope_estimates for select to authenticated
  using (company_id in (select public.get_my_company_ids()));

drop policy if exists scope_estimates_ins on public.scope_estimates;
create policy scope_estimates_ins on public.scope_estimates for insert to authenticated
  with check (
    company_id in (select public.get_my_company_ids())
    and exists (select 1 from public.customers c where c.id = customer_id and c.company_id = scope_estimates.company_id)
    and exists (select 1 from public.documents d where d.id = document_id and d.company_id = scope_estimates.company_id)
  );

drop policy if exists scope_estimates_upd on public.scope_estimates;
create policy scope_estimates_upd on public.scope_estimates for update to authenticated
  using (company_id in (select public.get_my_company_ids()))
  with check (company_id in (select public.get_my_company_ids()));

drop policy if exists scope_estimates_del on public.scope_estimates;
create policy scope_estimates_del on public.scope_estimates for delete to authenticated
  using (company_id in (select public.get_my_company_ids()));

notify pgrst, 'reload schema';
