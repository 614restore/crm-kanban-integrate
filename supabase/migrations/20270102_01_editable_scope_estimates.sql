-- A saved estimate can be reopened in the scope builder and changed: rows added or
-- removed, descriptions, quantities and prices edited. Saving then rewrites the
-- estimate in place instead of leaving a second copy, so the columns a rebuild
-- touches have to be updatable. Until now only `status` was
-- (20261230_01_scope_estimates.sql), which is why editing one was impossible.
--
-- `built` keeps everything the builder needs to reopen the estimate exactly as it
-- was saved: the line items with their codes and carrier figures, the header
-- details, and the visit notes and photos. It is only ever read when someone
-- clicks Edit, never by the list, so the heavier rows cost the customer page
-- nothing.
alter table public.scope_estimates add column if not exists built jsonb;
alter table public.scope_estimates add column if not exists updated_at timestamptz;

-- The row-level policy already allows a company's own estimates to be updated
-- (scope_estimates_upd); it was the column grant that stopped at status.
grant update (status, title, total, carrier_total, unpriced_lines, lines, built, document_id, updated_at)
  on public.scope_estimates to authenticated;

notify pgrst, 'reload schema';
