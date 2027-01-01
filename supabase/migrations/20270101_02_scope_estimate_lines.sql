-- The line items of a saved estimate (no prices), so a work order can be made from it.
alter table public.scope_estimates add column if not exists lines jsonb;
