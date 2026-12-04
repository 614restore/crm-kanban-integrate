-- When each photo was added, for the dashboard's "Photos uploaded today". Existing photos stay null (unknown).
alter table public.quote_photos add column if not exists created_at timestamptz;
alter table public.quote_photos alter column created_at set default now();
create index if not exists quote_photos_created_at_idx on public.quote_photos (created_at);
