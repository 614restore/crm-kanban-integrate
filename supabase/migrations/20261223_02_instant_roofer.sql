-- Target: llamtjsquoqlejznmyjl (TrussCENTER / TrussCTR shared backend).
--
-- INSTANT ROOFER MEASUREMENTS. Each company uses its own Instant Roofer API key and is billed by
-- Instant Roofer directly. Adds two tables; changes no existing row. Safe to run more than once.

-- The key and webhook token. No policies and no grants on purpose: only edge functions (service role)
-- read this, so no signed-in user can ever read a key back.
create table if not exists public.company_instant_roofer (
  company_id uuid primary key references public.companies(id) on delete cascade,
  api_key text not null,
  webhook_token text not null default (replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '')),
  updated_by uuid,
  updated_at timestamptz not null default now()
);
alter table public.company_instant_roofer enable row level security;
revoke all on public.company_instant_roofer from anon, authenticated;

create table if not exists public.roof_measurement_reports (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  quote_id uuid references public.quotes(id) on delete set null,
  customer_id uuid references public.customers(id) on delete set null,
  report_type text not null check (report_type in ('instant', 'human')),
  status text not null default 'queued' check (status in ('queued', 'completed', 'failed')),
  latitude double precision not null,
  longitude double precision not null,
  address text,
  request_id text,
  human_report_id text,
  measurements jsonb,
  report_url text,
  failure_reason text,
  requested_by uuid,
  created_at timestamptz not null default now(),
  completed_at timestamptz
);
create index if not exists roof_measurement_reports_company_idx
  on public.roof_measurement_reports (company_id, created_at desc);

alter table public.roof_measurement_reports enable row level security;
revoke all on public.roof_measurement_reports from anon, authenticated;
grant select on public.roof_measurement_reports to authenticated;

drop policy if exists roof_measurement_reports_select on public.roof_measurement_reports;
create policy roof_measurement_reports_select on public.roof_measurement_reports
  for select to authenticated
  using (exists (
    select 1 from public.team_members tm
     where tm.company_id = roof_measurement_reports.company_id
       and tm.user_id = auth.uid() and tm.is_active = true
  ));

notify pgrst, 'reload schema';
