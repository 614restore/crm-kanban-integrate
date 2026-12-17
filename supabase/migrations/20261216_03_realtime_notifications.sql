-- Let the notification bell update without a page reload.
--
-- The bell (src/hooks/useNotificationFeed.ts) and the Notifications page both
-- subscribe to postgres_changes on public.notifications, but this database has
-- no supabase_realtime publication at all, so neither subscription ever
-- receives anything: a customer could open and sign a quote while the
-- salesperson watched the screen and the bell would not move.
--
-- 20260225152000_launch_hardening.sql carries the same publication idiom but
-- was never run here, and does not cover notifications. This migration adds
-- only the one table the bell needs; it deliberately leaves the rest alone, so
-- the other dead subscriptions in the app stay dead until someone decides each
-- is worth the replication traffic.

do $$
begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    create publication supabase_realtime;
  end if;
end $$;

do $$
begin
  if not exists (
    select 1
    from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'notifications'
  ) then
    alter publication supabase_realtime add table public.notifications;
  end if;
end $$;

-- Realtime needs the old row to build the payload for an update or delete.
alter table public.notifications replica identity full;

notify pgrst, 'reload schema';
