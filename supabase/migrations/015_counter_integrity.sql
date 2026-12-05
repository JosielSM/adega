begin;

create function public.adega_valid_suspended_sale(p_payload jsonb) returns boolean
language sql immutable strict security invoker set search_path='' as $$
 select case when jsonb_typeof(p_payload->'items') is distinct from 'array' then false
 else jsonb_array_length(p_payload->'items') between 1 and 100
  and not exists (
   select 1
   from jsonb_array_elements(p_payload->'items') as line(item)
   where jsonb_typeof(item) is distinct from 'object'
    or coalesce(item->>'id','') !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
    or coalesce(item->>'mode','') not in ('unit','pack')
    or case when jsonb_typeof(item->'quantity') = 'number' then
      (item->>'quantity')::numeric not between 1 and 2147483647
      or trunc((item->>'quantity')::numeric) <> (item->>'quantity')::numeric
     else true end
  )
 end;
$$;
revoke all on function public.adega_valid_suspended_sale(jsonb) from public,anon,authenticated;

-- Keep existing drafts accessible even if they predate these checks.
alter table public.adega_suspended_sales
 add constraint adega_suspended_sale_items_check check (public.adega_valid_suspended_sale(payload)) not valid;

create function public.adega_require_receivable_sale_id() returns trigger
language plpgsql security invoker set search_path='' as $$
begin
 if new.payment='A receber' and new.sale_id is null then
  raise exception 'Registre a venda a receber pelo caixa de vendas.';
 end if;
 return new;
end;
$$;
revoke all on function public.adega_require_receivable_sale_id() from public,anon,authenticated;

-- Legacy stock movements do not create a sale that can be received later.
-- Allow an owner to cancel or delete any older affected movement.
create trigger adega_require_receivable_sale_id
 before insert or update of payment,sale_id on public.adega_movements
 for each row execute function public.adega_require_receivable_sale_id();

commit;
