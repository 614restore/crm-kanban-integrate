-- Win-Back Bot: finds customers who never went ahead with a project (lost, declined, retail quotes that
-- were not signed, and current customers who have gone quiet for months) and writes a follow-up email
-- offering to finish their project, with an optional win-back discount set by an owner or manager.
-- Target: llamtjsquoqlejznmyjl (shared by TrussCTR and TrussCENTER).
--
-- Off until an owner, admin or manager turns it on. By default every email waits for a person to read
-- and send it; "send automatically" is a separate switch. Every email carries an unsubscribe link, and a
-- customer who unsubscribes is never emailed by the bot again. Safe to run more than once.

-- ── Settings, on the existing per-company bot settings row ────────────────────
alter table public.ai_bot_settings
  add column if not exists winback_enabled         boolean not null default false,
  add column if not exists winback_discount_pct    numeric(5,2) not null default 0,
  add column if not exists winback_after_days      integer not null default 90,
  add column if not exists winback_offer_days      integer not null default 30,
  add column if not exists winback_repeat_days     integer not null default 180,
  add column if not exists winback_include_stalled boolean not null default true,
  add column if not exists winback_auto_send       boolean not null default false,
  add column if not exists winback_max_per_run     integer not null default 25;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'ai_bot_settings_winback_ranges') then
    alter table public.ai_bot_settings add constraint ai_bot_settings_winback_ranges check (
      winback_discount_pct between 0 and 50
      and winback_after_days between 30 and 730
      and winback_offer_days between 7 and 120
      and winback_repeat_days between 30 and 730
      and winback_max_per_run between 1 and 100
    );
  end if;
end $$;

-- ── Customers can opt out of follow-up emails ─────────────────────────────────
alter table public.customers
  add column if not exists email_opt_out    boolean not null default false,
  add column if not exists email_opt_out_at timestamptz;

-- ── The outreach queue ────────────────────────────────────────────────────────
create table if not exists public.winback_outreach (
  id                 uuid primary key default gen_random_uuid(),
  company_id         uuid not null references public.companies(id) on delete cascade,
  customer_id        uuid not null references public.customers(id) on delete cascade,
  assigned_to        uuid,             -- team_members.id of the customer's rep, if any
  reason             text not null check (reason in ('lost', 'declined', 'claim_denied', 'no_project', 'stalled')),
  reason_detail      text,
  days_quiet         integer not null default 0,
  email_to           text not null,
  subject            text not null,
  body               text not null,    -- plain text; the email's HTML is built from it when sent
  discount_pct       numeric(5,2) not null default 0,
  offer_expires_at   timestamptz,
  status             text not null default 'draft'
                       check (status in ('draft', 'sent', 'skipped', 'failed', 'recovered')),
  error              text,
  unsubscribe_token  text not null unique default replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
  created_at         timestamptz not null default now(),
  sent_at            timestamptz,
  sent_by            uuid,             -- team_members.id, or null when the bot sent it
  recovered_at       timestamptz,
  recovered_quote_id uuid,
  recovered_value    numeric
);

-- One draft per customer at a time: a new run never piles up copies.
create unique index if not exists winback_outreach_one_draft on public.winback_outreach (customer_id) where status = 'draft';
create index if not exists winback_outreach_company on public.winback_outreach (company_id, status, created_at desc);
create index if not exists winback_outreach_customer on public.winback_outreach (customer_id, created_at desc);

alter table public.winback_outreach enable row level security;

drop policy if exists winback_outreach_sel on public.winback_outreach;
create policy winback_outreach_sel on public.winback_outreach
  for select to authenticated using (company_id in (select get_my_company_ids()));

-- People may edit a draft's wording or skip it; sending goes through the winback function.
drop policy if exists winback_outreach_upd on public.winback_outreach;
create policy winback_outreach_upd on public.winback_outreach
  for update to authenticated
  using (company_id in (select get_my_company_ids()) and status = 'draft')
  with check (company_id in (select get_my_company_ids()) and status in ('draft', 'skipped'));

revoke all on public.winback_outreach from anon, public;
grant select on public.winback_outreach to authenticated;
grant update (subject, body, status) on public.winback_outreach to authenticated;

-- ── Run log accepts the new bot ───────────────────────────────────────────────
alter table public.ai_bot_runs drop constraint if exists ai_bot_runs_bot_check;
alter table public.ai_bot_runs add constraint ai_bot_runs_bot_check check (bot in ('pipeline', 'lead_content', 'winback'));

-- ── Who may change the win-back settings: owners, admins and managers ────────
create or replace function public.is_company_manager(check_company_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.team_members
     where company_id = check_company_id
       and user_id = auth.uid()
       and is_active = true
       and role in ('owner', 'admin', 'manager', 'sales_manager', 'production_manager')
  );
$$;

revoke all on function public.is_company_manager(uuid) from public, anon;
grant execute on function public.is_company_manager(uuid) to authenticated;

create or replace function public.update_my_winback_settings(
  p_company_id       uuid,
  p_enabled          boolean,
  p_discount_pct     numeric,
  p_after_days       integer,
  p_offer_days       integer,
  p_repeat_days      integer,
  p_include_stalled  boolean,
  p_auto_send        boolean,
  p_max_per_run      integer
) returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_company_manager(p_company_id) then
    raise exception 'Only an owner, admin or manager can change the Win-Back Bot.' using errcode = '42501';
  end if;
  insert into public.ai_bot_settings as s
    (company_id, winback_enabled, winback_discount_pct, winback_after_days, winback_offer_days,
     winback_repeat_days, winback_include_stalled, winback_auto_send, winback_max_per_run, updated_at)
  values
    (p_company_id, coalesce(p_enabled, false), round(coalesce(p_discount_pct, 0), 2), coalesce(p_after_days, 90),
     coalesce(p_offer_days, 30), coalesce(p_repeat_days, 180), coalesce(p_include_stalled, true),
     coalesce(p_auto_send, false), coalesce(p_max_per_run, 25), now())
  on conflict (company_id) do update set
    winback_enabled         = excluded.winback_enabled,
    winback_discount_pct    = excluded.winback_discount_pct,
    winback_after_days      = excluded.winback_after_days,
    winback_offer_days      = excluded.winback_offer_days,
    winback_repeat_days     = excluded.winback_repeat_days,
    winback_include_stalled = excluded.winback_include_stalled,
    winback_auto_send       = excluded.winback_auto_send,
    winback_max_per_run     = excluded.winback_max_per_run,
    updated_at              = now();
end;
$$;

revoke all on function public.update_my_winback_settings(uuid, boolean, numeric, integer, integer, integer, boolean, boolean, integer) from public, anon;
grant execute on function public.update_my_winback_settings(uuid, boolean, numeric, integer, integer, integer, boolean, boolean, integer) to authenticated;

-- ── Daily schedule ────────────────────────────────────────────────────────────
-- 15:00 UTC (10:00 Eastern): emails sent automatically arrive mid-morning. Uses the same Vault secret as
-- the other bots.
select cron.unschedule(jobid) from cron.job where jobname = 'winback-daily';

select cron.schedule(
  'winback-daily',
  '0 15 * * *',
  $cron$
    select net.http_post(
      url := 'https://llamtjsquoqlejznmyjl.supabase.co/functions/v1/winback',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-ai-bots-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'ai_bots_cron_secret')
      ),
      body := '{"action":"run"}'::jsonb,
      timeout_milliseconds := 150000
    );
  $cron$
);

notify pgrst, 'reload schema';
