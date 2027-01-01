-- The Material Orders page saves fields the table never had, so no order could be saved.
-- Additive only: rows the phone writes (one per quote line) are unchanged.
alter table public.material_orders
  add column if not exists supplier_id uuid references public.suppliers(id) on delete set null,
  add column if not exists contact_id uuid references public.customers(id) on delete set null,
  add column if not exists job_id uuid,
  add column if not exists order_number text,
  add column if not exists expected_delivery_date date,
  add column if not exists actual_delivery_date date,
  add column if not exists subtotal numeric not null default 0,
  add column if not exists tax numeric not null default 0,
  add column if not exists shipping numeric not null default 0,
  add column if not exists total numeric not null default 0,
  add column if not exists notes text,
  add column if not exists items jsonb not null default '[]'::jsonb,
  add column if not exists attachments jsonb not null default '[]'::jsonb,
  add column if not exists created_by uuid;

-- An order does not have to come from a quote.
alter table public.material_orders alter column quote_id drop not null;
alter table public.material_orders alter column description set default '';

alter table public.material_orders drop constraint if exists material_orders_status_check;
alter table public.material_orders add constraint material_orders_status_check
  check (status in ('pending', 'ordered', 'partial', 'backordered', 'received', 'delivered', 'cancelled'));
