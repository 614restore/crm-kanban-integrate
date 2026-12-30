-- An uploaded insurance scope is also listed in Documents, on the web and on mobile.
create or replace function public.scope_to_document() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  base constant text := 'https://llamtjsquoqlejznmyjl.supabase.co/storage/v1/object/public/documents/';
begin
  if tg_op = 'DELETE' then
    delete from public.documents where customer_id = old.customer_id and url = base || old.file_path;
    return old;
  end if;
  insert into public.documents (company_id, customer_id, contact_id, name, type, url, size, created_at)
  values (new.company_id, new.customer_id, new.customer_id, new.file_name, 'insurance', base || new.file_path, new.file_size, new.created_at);
  return new;
end;
$$;

revoke all on function public.scope_to_document() from public, anon, authenticated;

drop trigger if exists trg_scope_to_document on public.insurance_scopes;
create trigger trg_scope_to_document after insert or delete on public.insurance_scopes
  for each row execute function public.scope_to_document();

-- The scopes uploaded before this.
insert into public.documents (company_id, customer_id, contact_id, name, type, url, size, created_at)
select s.company_id, s.customer_id, s.customer_id, s.file_name, 'insurance',
  'https://llamtjsquoqlejznmyjl.supabase.co/storage/v1/object/public/documents/' || s.file_path, s.file_size, s.created_at
from public.insurance_scopes s
where not exists (select 1 from public.documents d where position(s.file_path in d.url) > 0);
