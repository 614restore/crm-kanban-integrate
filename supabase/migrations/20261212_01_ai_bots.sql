-- AI bots: a Pipeline Watchdog and a Lead Content / Lead Capture assistant.
-- Target: llamtjsquoqlejznmyjl (shared by TrussCTR and TrussCENTER).
--
-- Pipeline Watchdog: once a day, finds customers whose pipeline has gone quiet and writes a nudge for
--   the assigned rep (why it looks stuck, the next step, and an AI-drafted follow-up). It never sends
--   anything to a customer and never moves a customer between stages.
-- Lead content: drafts social posts, review requests and reply templates for the company to approve
--   and post themselves. Nothing is posted by the bot.
-- Lead capture: a company-specific secret link that web forms and Facebook/Google lead-form connectors
--   (Zapier, Make, ...) post to, so inbound leads land in the app.
--
-- Everything is off until an owner or admin turns it on. Safe to run more than once.

-- ── Settings (one row per company) ────────────────────────────────────────────
create table if not exists public.ai_bot_settings (
  company_id           uuid primary key references public.companies(id) on delete cascade,
  pipeline_bot_enabled boolean not null default false,
  draft_followups      boolean not null default true,
  -- Days quiet before a nudge; null = use the per-stage defaults.
  pipeline_stale_days  integer check (pipeline_stale_days is null or pipeline_stale_days between 1 and 60),
  lead_bot_enabled     boolean not null default false,
  lead_posts_per_week  integer not null default 3 check (lead_posts_per_week between 1 and 14),
  service_notes        text,   -- what the company does and where, in their words, to steer the drafts
  last_content_at      timestamptz,
  updated_at           timestamptz not null default now()
);

alter table public.ai_bot_settings enable row level security;

drop policy if exists ai_bot_settings_sel on public.ai_bot_settings;
create policy ai_bot_settings_sel on public.ai_bot_settings
  for select to authenticated using (company_id in (select get_my_company_ids()));

-- Writes go through the function below, which checks the caller is an owner or admin.
revoke all on public.ai_bot_settings from anon, public;
grant select on public.ai_bot_settings to authenticated;

-- ── The lead-capture secret, readable only by owners and admins ───────────────
create table if not exists public.ai_bot_secrets (
  company_id          uuid primary key references public.companies(id) on delete cascade,
  lead_capture_token  text not null,
  rotated_at          timestamptz not null default now()
);

alter table public.ai_bot_secrets enable row level security;

drop policy if exists ai_bot_secrets_sel on public.ai_bot_secrets;
create policy ai_bot_secrets_sel on public.ai_bot_secrets
  for select to authenticated using (public.is_company_admin(company_id));

revoke all on public.ai_bot_secrets from anon, public;
grant select on public.ai_bot_secrets to authenticated;

-- ── Nudges from the Pipeline Watchdog ─────────────────────────────────────────
create table if not exists public.pipeline_nudges (
  id               uuid primary key default gen_random_uuid(),
  company_id       uuid not null references public.companies(id) on delete cascade,
  customer_id      uuid not null references public.customers(id) on delete cascade,
  assigned_to      uuid,            -- team_members.id of the rep who owns the customer, if any
  stage            text,
  days_idle        integer not null,
  reason           text not null,
  suggested_action text,
  drafted_message  text,
  draft_channel    text check (draft_channel in ('sms', 'email')),
  status           text not null default 'open' check (status in ('open', 'done', 'dismissed')),
  created_at       timestamptz not null default now(),
  resolved_at      timestamptz,
  resolved_by      uuid
);

-- One open nudge per customer: a new run refreshes it instead of piling up copies.
create unique index if not exists pipeline_nudges_one_open
  on public.pipeline_nudges (customer_id) where status = 'open';
create index if not exists pipeline_nudges_company_status on public.pipeline_nudges (company_id, status, created_at desc);

alter table public.pipeline_nudges enable row level security;

drop policy if exists pipeline_nudges_sel on public.pipeline_nudges;
create policy pipeline_nudges_sel on public.pipeline_nudges
  for select to authenticated using (company_id in (select get_my_company_ids()));

-- A rep marks a nudge done or dismissed; nothing else on the row can be changed from the app.
drop policy if exists pipeline_nudges_upd on public.pipeline_nudges;
create policy pipeline_nudges_upd on public.pipeline_nudges
  for update to authenticated
  using (company_id in (select get_my_company_ids()))
  with check (company_id in (select get_my_company_ids()));

revoke all on public.pipeline_nudges from anon, public;
grant select on public.pipeline_nudges to authenticated;
grant update (status, resolved_at, resolved_by) on public.pipeline_nudges to authenticated;

-- ── Lead-content drafts ───────────────────────────────────────────────────────
create table if not exists public.lead_content_drafts (
  id          uuid primary key default gen_random_uuid(),
  company_id  uuid not null references public.companies(id) on delete cascade,
  channel     text not null check (channel in ('facebook', 'instagram', 'google_business', 'nextdoor', 'any')),
  kind        text not null check (kind in ('post', 'review_request', 'reply_template', 'storm_post')),
  title       text not null,
  body        text not null,
  status      text not null default 'draft' check (status in ('draft', 'approved', 'rejected', 'posted')),
  created_at  timestamptz not null default now(),
  reviewed_by uuid,
  reviewed_at timestamptz
);

create index if not exists lead_content_drafts_company on public.lead_content_drafts (company_id, status, created_at desc);

alter table public.lead_content_drafts enable row level security;

drop policy if exists lead_content_drafts_sel on public.lead_content_drafts;
create policy lead_content_drafts_sel on public.lead_content_drafts
  for select to authenticated using (company_id in (select get_my_company_ids()));

drop policy if exists lead_content_drafts_upd on public.lead_content_drafts;
create policy lead_content_drafts_upd on public.lead_content_drafts
  for update to authenticated
  using (company_id in (select get_my_company_ids()))
  with check (company_id in (select get_my_company_ids()));

revoke all on public.lead_content_drafts from anon, public;
grant select on public.lead_content_drafts to authenticated;
grant update (status, reviewed_by, reviewed_at) on public.lead_content_drafts to authenticated;

-- ── Run log ───────────────────────────────────────────────────────────────────
create table if not exists public.ai_bot_runs (
  id          uuid primary key default gen_random_uuid(),
  company_id  uuid not null references public.companies(id) on delete cascade,
  bot         text not null check (bot in ('pipeline', 'lead_content')),
  checked     integer not null default 0,
  created     integer not null default 0,
  ai_used     boolean not null default false,
  error       text,
  created_at  timestamptz not null default now()
);

create index if not exists ai_bot_runs_company on public.ai_bot_runs (company_id, created_at desc);

alter table public.ai_bot_runs enable row level security;

drop policy if exists ai_bot_runs_sel on public.ai_bot_runs;
create policy ai_bot_runs_sel on public.ai_bot_runs
  for select to authenticated using (company_id in (select get_my_company_ids()));

revoke all on public.ai_bot_runs from anon, public;
grant select on public.ai_bot_runs to authenticated;

-- ── Settings changes: owners and admins only ──────────────────────────────────
create or replace function public.update_my_ai_bot_settings(
  p_company_id          uuid,
  p_pipeline_enabled    boolean,
  p_draft_followups     boolean,
  p_stale_days          integer,
  p_lead_enabled        boolean,
  p_posts_per_week      integer,
  p_service_notes       text
) returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public.is_company_admin(p_company_id) then
    raise exception 'Only an owner or admin can change the AI bot settings.' using errcode = '42501';
  end if;
  insert into public.ai_bot_settings as s
    (company_id, pipeline_bot_enabled, draft_followups, pipeline_stale_days, lead_bot_enabled, lead_posts_per_week, service_notes, updated_at)
  values
    (p_company_id, coalesce(p_pipeline_enabled, false), coalesce(p_draft_followups, true), p_stale_days,
     coalesce(p_lead_enabled, false), coalesce(p_posts_per_week, 3), nullif(btrim(coalesce(p_service_notes, '')), ''), now())
  on conflict (company_id) do update set
    pipeline_bot_enabled = excluded.pipeline_bot_enabled,
    draft_followups      = excluded.draft_followups,
    pipeline_stale_days  = excluded.pipeline_stale_days,
    lead_bot_enabled     = excluded.lead_bot_enabled,
    lead_posts_per_week  = excluded.lead_posts_per_week,
    service_notes        = excluded.service_notes,
    updated_at           = now();
end;
$$;

revoke all on function public.update_my_ai_bot_settings(uuid, boolean, boolean, integer, boolean, integer, text) from public, anon;
grant execute on function public.update_my_ai_bot_settings(uuid, boolean, boolean, integer, boolean, integer, text) to authenticated;

-- Makes (or replaces) the company's lead-capture link secret. Replacing it stops the old link working.
create or replace function public.rotate_lead_capture_token(p_company_id uuid)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_token text := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
begin
  if not public.is_company_admin(p_company_id) then
    raise exception 'Only an owner or admin can change the lead capture link.' using errcode = '42501';
  end if;
  insert into public.ai_bot_secrets (company_id, lead_capture_token, rotated_at)
  values (p_company_id, v_token, now())
  on conflict (company_id) do update set lead_capture_token = excluded.lead_capture_token, rotated_at = now();
  return v_token;
end;
$$;

revoke all on function public.rotate_lead_capture_token(uuid) from public, anon;
grant execute on function public.rotate_lead_capture_token(uuid) to authenticated;

-- ── Daily schedule ────────────────────────────────────────────────────────────
-- Same pattern as storm-alerts: pg_cron calls the ai-bots Edge Function with a random secret kept in
-- Vault. The function does nothing for a company until an owner or admin turns a bot on.
create extension if not exists pg_cron;
create extension if not exists pg_net;

do $$
begin
  if not exists (select 1 from vault.secrets where name = 'ai_bots_cron_secret') then
    perform vault.create_secret(
      replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
      'ai_bots_cron_secret',
      'Sent by the ai-bots cron job so only it can run the ai-bots function'
    );
  end if;
end $$;

create or replace function public.ai_bots_secret_matches(p_secret text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from vault.decrypted_secrets
     where name = 'ai_bots_cron_secret'
       and decrypted_secret = p_secret
  );
$$;

revoke all on function public.ai_bots_secret_matches(text) from public, anon, authenticated;
grant execute on function public.ai_bots_secret_matches(text) to service_role;

select cron.unschedule(jobid) from cron.job where jobname = 'ai-bots-daily';

-- 13:00 UTC: early morning in the US, so reps see their nudges at the start of the day.
select cron.schedule(
  'ai-bots-daily',
  '0 13 * * *',
  $cron$
    select net.http_post(
      url := 'https://llamtjsquoqlejznmyjl.supabase.co/functions/v1/ai-bots',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-ai-bots-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'ai_bots_cron_secret')
      ),
      body := '{}'::jsonb,
      timeout_milliseconds := 120000
    );
  $cron$
);

notify pgrst, 'reload schema';
