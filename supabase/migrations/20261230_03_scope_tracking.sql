-- An uploaded insurance scope and the estimates built from it fill in Insurance Tracking,
-- Supplement Tracking and Projects. Done in the database so web and mobile get it alike.
-- auto_from_scope marks the records made here; records typed in by hand are never rewritten.

alter table public.insurance_claims add column if not exists auto_from_scope boolean not null default false;
alter table public.projects add column if not exists auto_from_scope boolean not null default false;
alter table public.supplements add column if not exists auto_from_scope boolean not null default false;
alter table public.supplements add column if not exists scope_estimate_id uuid references public.scope_estimates(id) on delete set null;

create or replace function public.sync_scope_tracking(p_company uuid, p_customer uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  cust public.customers%rowtype;
  scope public.insurance_scopes%rowtype;
  latest public.scope_estimates%rowtype;
  marked public.scope_estimates%rowtype;
  claim public.insurance_claims%rowtype;
  claim_no text;
  carrier_name text;
  loss date;
  carrier_amount numeric;
  approved numeric;
  pending numeric := 0;
  claimed numeric;
  note text;
begin
  -- One customer at a time, so two saves cannot make two claims.
  perform pg_advisory_xact_lock(hashtext('scope_tracking:' || p_customer::text));

  select * into cust from public.customers where id = p_customer and company_id = p_company;
  if not found then return; end if;

  select * into scope from public.insurance_scopes
    where customer_id = p_customer and company_id = p_company and status <> 'failed'
    order by created_at desc limit 1;
  if not found then return; end if;

  select * into latest from public.scope_estimates
    where customer_id = p_customer and company_id = p_company order by created_at desc limit 1;
  select * into marked from public.scope_estimates
    where customer_id = p_customer and company_id = p_company and status = 'approved' order by created_at desc limit 1;

  claim_no := coalesce(
    nullif(trim(scope.extracted->>'claim_number'), ''),
    nullif(trim(scope.extracted->'carrier_scope'->>'claimNumber'), ''),
    nullif(trim(cust.claim_number), ''));
  carrier_name := coalesce(
    nullif(trim(scope.extracted->>'carrier'), ''),
    nullif(trim(scope.extracted->'carrier_scope'->>'carrierName'), ''),
    nullif(trim(cust.insurance_company), ''));
  begin
    loss := coalesce(substring(scope.extracted->>'loss_date' from '^\d{4}-\d{2}-\d{2}')::date, cust.date_of_loss);
  exception when others then
    loss := cust.date_of_loss;
  end;

  -- The same figures the saved-estimates list shows.
  carrier_amount := coalesce(latest.carrier_total, scope.total_rcv);
  approved := coalesce(marked.total, carrier_amount);
  if latest.id is not null and latest.status = 'pending' then
    pending := greatest(0, round(latest.total - coalesce(approved, 0), 2));
  end if;
  claimed := coalesce(latest.total, carrier_amount);

  select * into claim from public.insurance_claims
    where contact_id = p_customer and company_id = p_company
      and (claim_no is null or coalesce(trim(claim_number), '') = '' or lower(trim(claim_number)) = lower(claim_no))
    order by created_at desc limit 1;

  if claim.id is null then
    insert into public.insurance_claims (
      company_id, contact_id, claim_number, insurance_company, carrier, adjuster_name, adjuster_phone,
      adjuster_email, claim_amount, approved_amount, amount, deductible, loss_date, status, auto_from_scope)
    values (
      p_company, p_customer, coalesce(claim_no, ''), coalesce(carrier_name, ''), carrier_name, cust.adjuster_name,
      cust.adjuster_phone, cust.adjuster_email, claimed, approved, claimed,
      coalesce(scope.deductible, cust.deductible), loss,
      case when pending > 0 then 'supplement_in_progress'
           when coalesce(approved, 0) > 0 then 'approved' else 'pending' end,
      true)
    returning * into claim;
  elsif claim.auto_from_scope then
    update public.insurance_claims set
      claim_number = coalesce(nullif(claim_number, ''), claim_no, ''),
      insurance_company = coalesce(nullif(insurance_company, ''), carrier_name, ''),
      claim_amount = claimed, amount = claimed, approved_amount = approved,
      deductible = coalesce(deductible, scope.deductible, cust.deductible),
      loss_date = coalesce(loss_date, loss),
      status = case
        when status not in ('pending', 'approved', 'supplement_in_progress') then status
        when pending > 0 then 'supplement_in_progress'
        when coalesce(approved, 0) > 0 then 'approved' else 'pending' end,
      updated_at = now()
    where id = claim.id;
  else
    update public.insurance_claims set
      claim_number = coalesce(nullif(claim_number, ''), claim_no, ''),
      insurance_company = coalesce(nullif(insurance_company, ''), carrier_name, ''),
      claim_amount = coalesce(nullif(claim_amount, 0), claimed),
      approved_amount = coalesce(nullif(approved_amount, 0), approved),
      deductible = coalesce(deductible, scope.deductible, cust.deductible),
      loss_date = coalesce(loss_date, loss),
      updated_at = now()
    where id = claim.id;
  end if;

  -- The supplement is what the newest estimate adds over what is approved.
  if latest.id is not null and latest.status = 'approved' then
    update public.supplements set status = 'approved', amount_approved = amount_requested,
      approved_date = now(), updated_at = now()
    where claim_id = claim.id and auto_from_scope and status in ('pending', 'submitted');
  elsif pending > 0 then
    note := 'From the saved estimate "' || latest.title || '".';
    -- An approval that was undone goes back to pending.
    update public.supplements set status = 'pending', amount_approved = null, approved_date = null, updated_at = now()
    where claim_id = claim.id and auto_from_scope and status = 'approved' and scope_estimate_id = latest.id;

    update public.supplements set amount_requested = pending, amount = pending, scope_estimate_id = latest.id,
      description = note, updated_at = now()
    where claim_id = claim.id and auto_from_scope and status = 'pending';

    -- Only one is made: not beside one typed in by hand, or one already sent on.
    if not exists (select 1 from public.supplements
                   where claim_id = claim.id and (not auto_from_scope or status <> 'approved')) then
      insert into public.supplements (
        company_id, contact_id, claim_id, supplement_number, description, amount, amount_requested,
        status, auto_from_scope, scope_estimate_id)
      values (
        p_company, p_customer, claim.id,
        'S-' || (1 + (select count(*) from public.supplements where claim_id = claim.id)),
        note, pending, pending, 'pending', true, latest.id);
    end if;
  else
    delete from public.supplements where claim_id = claim.id and auto_from_scope and status = 'pending';
  end if;

  if not exists (select 1 from public.projects
                 where company_id = p_company and (contact_id = p_customer or customer_id = p_customer)) then
    insert into public.projects (
      company_id, customer_id, contact_id, name, project_number, status, description,
      estimated_budget, value, address, city, state, zip, auto_from_scope)
    values (
      p_company, p_customer, p_customer,
      coalesce(nullif(trim(concat_ws(' ', cust.first_name, cust.last_name)), ''), 'Customer') || ' - Insurance claim',
      'PRJ-' || upper(substr(replace(p_customer::text, '-', ''), 1, 6)),
      'planning',
      concat_ws(', ', 'Insurance claim' || coalesce(' #' || claim_no, ''), carrier_name),
      coalesce(claimed, 0), coalesce(claimed, 0), cust.address, cust.city, cust.state, cust.zip, true);
  else
    update public.projects set estimated_budget = coalesce(claimed, 0), value = coalesce(claimed, 0), updated_at = now()
    where company_id = p_company and contact_id = p_customer and auto_from_scope and status = 'planning';
  end if;
end;
$$;

create or replace function public.scope_tracking_trigger()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  r record;
begin
  if tg_op = 'DELETE' then r := old; else r := new; end if;
  -- A problem here must never stop the scope or estimate from saving.
  begin
    perform public.sync_scope_tracking(r.company_id, r.customer_id);
  exception when others then
    raise warning 'scope tracking failed for customer %: %', r.customer_id, sqlerrm;
  end;
  return null;
end;
$$;

revoke all on function public.sync_scope_tracking(uuid, uuid) from public, anon, authenticated;
revoke all on function public.scope_tracking_trigger() from public, anon, authenticated;

drop trigger if exists trg_scope_tracking on public.insurance_scopes;
create trigger trg_scope_tracking
  after insert or update of extracted, total_rcv, deductible, status on public.insurance_scopes
  for each row execute function public.scope_tracking_trigger();

drop trigger if exists trg_estimate_tracking on public.scope_estimates;
create trigger trg_estimate_tracking
  after insert or delete or update of total, carrier_total, status on public.scope_estimates
  for each row execute function public.scope_tracking_trigger();

-- Fill in the customers whose scopes were uploaded before this.
select public.sync_scope_tracking(company_id, customer_id)
from (select distinct company_id, customer_id from public.insurance_scopes) s;
