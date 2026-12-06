begin;

do $$
begin
  if to_regprocedure('public.adega_schema_version()') is null then
    raise exception 'Aplique a migração 017 antes da 018.';
  end if;
end;
$$;

alter table public.adega_suspended_sales
  add column version uuid,
  add column updated_at timestamptz;

-- Legacy drafts keep a null version and their original creation date.
alter table public.adega_suspended_sales
  drop constraint adega_suspended_sale_items_check,
  add constraint adega_suspended_sale_items_check check (
    public.adega_valid_suspended_sale(payload)
    or (version is not null and payload->'items' = '[]'::jsonb)
  ) not valid;

create function public.adega_valid_open_note_lines(p_lines jsonb,p_maximum integer) returns boolean
language sql immutable security invoker set search_path='' as $$
  select case when jsonb_typeof(p_lines) is distinct from 'array' then false
    else jsonb_array_length(p_lines)<=p_maximum and not exists (
      select 1 from jsonb_array_elements(p_lines) line(item)
      where jsonb_typeof(item) is distinct from 'object'
        or coalesce(item->>'id','') !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
        or coalesce(item->>'mode','') not in ('unit','pack')
        or case when jsonb_typeof(item->'quantity')='number' then
          (item->>'quantity')::numeric not between 1 and 2147483647
          or trunc((item->>'quantity')::numeric)<>(item->>'quantity')::numeric
          else true end
        or case
          when not item?'price' then false
          when jsonb_typeof(item->'price')='number' then
            (item->>'price')::numeric not between 0 and 999999999999.99
            or round((item->>'price')::numeric,2)<>(item->>'price')::numeric
          else true end
        or case
          when not item?'packSize' then false
          when jsonb_typeof(item->'packSize')='number' then
            (item->>'packSize')::numeric not between 1 and 10000
            or trunc((item->>'packSize')::numeric)<>(item->>'packSize')::numeric
          else true end
        or (item?'name' and (jsonb_typeof(item->'name')<>'string' or length(item->>'name')>150))
        or (item?'packLabel' and (jsonb_typeof(item->'packLabel')<>'string' or length(item->>'packLabel')>40))
    ) end;
$$;
revoke all on function public.adega_valid_open_note_lines(jsonb,integer) from public,anon,authenticated;

-- Called while the account transaction lock is held. A null version only
-- matches a legacy draft, allowing older tabs to finish their original drafts.
create function public.adega_require_open_note(p_id uuid,p_version uuid) returns public.adega_suspended_sales
language plpgsql security invoker set search_path='' as $$
declare note public.adega_suspended_sales%rowtype;
begin
  select * into note from public.adega_suspended_sales where id=p_id and owner_id=auth.uid();
  if not found then raise exception 'Nota em aberto não encontrada.'; end if;
  if note.version is distinct from p_version then
    raise exception 'A nota em aberto mudou. Reabra a nota antes de continuar.';
  end if;
  return note;
end;
$$;
revoke all on function public.adega_require_open_note(uuid,uuid) from public,anon,authenticated;

-- Keep the established accounting and stock operations behind the guarded RPCs.
alter function public.adega_counter_command(text,jsonb,uuid) rename to adega_counter_command_v17;
alter function public.adega_checkout(jsonb,uuid) rename to adega_checkout_v17;
revoke all on function public.adega_counter_command_v17(text,jsonb,uuid) from public,anon,authenticated;
revoke all on function public.adega_checkout_v17(jsonb,uuid) from public,anon,authenticated;

create function public.adega_counter_command(p_action text,p_payload jsonb,p_request_id uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  actor uuid:=auth.uid();
  previous public.adega_commands%rowtype;
  note public.adega_suspended_sales%rowtype;
  note_id uuid;
  note_version uuid;
  customer_id uuid;
  customer text;
  payment text;
  items jsonb;
  removed_items jsonb;
  snapshot jsonb;
  saved_at timestamptz;
begin
  if p_action not in ('save_open_note','discard_suspended') then
    return public.adega_counter_command_v17(p_action,p_payload,p_request_id);
  end if;
  if actor is null or p_request_id is null or jsonb_typeof(p_payload) is distinct from 'object' then
    raise exception 'Operação inválida.';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(actor::text,0));
  select * into previous from public.adega_commands where owner_id=actor and request_id=p_request_id;
  if found then
    if previous.action<>p_action or previous.payload<>p_payload then
      raise exception 'Identificador de operação já utilizado.';
    end if;
    return public.adega_state();
  end if;

  note_id:=nullif(p_payload->>'id','')::uuid;
  note_version:=nullif(p_payload->>'version','')::uuid;
  if p_action='discard_suspended' then
    perform public.adega_require_open_note(note_id,note_version);
    return public.adega_counter_command_v17(p_action,p_payload,p_request_id);
  end if;
  if note_id is not null then
    note:=public.adega_require_open_note(note_id,note_version);
  elsif note_version is not null then
    raise exception 'Operação inválida.';
  end if;

  items:=p_payload->'items';
  removed_items:=coalesce(p_payload->'removedItems','[]'::jsonb);
  if octet_length(p_payload::text)>160000
    or not public.adega_valid_open_note_lines(items,100)
    or not public.adega_valid_open_note_lines(removed_items,200) then
    raise exception 'Confira os itens da nota. O limite é de 100 linhas ativas e 200 retiradas.';
  end if;
  if jsonb_array_length(items)+jsonb_array_length(removed_items)=0 then
    raise exception 'Inclua ao menos um produto na nota.';
  end if;
  if note.version is not null and exists (
    select 1 from jsonb_array_elements(note.payload->'removedItems') with ordinality as old(item,position)
    where old.item is distinct from removed_items->(old.position::integer-1)
  ) then
    raise exception 'A nota deve manter o histórico dos itens retirados.';
  end if;

  customer_id:=nullif(p_payload->>'customerId','')::uuid;
  if customer_id is not null then
    select c.name into customer from public.adega_customers c where c.id=customer_id and c.owner_id=actor;
    if not found then raise exception 'Cliente não encontrado.'; end if;
  elsif jsonb_typeof(p_payload->'party')='string' then
    customer:=trim(p_payload->>'party');
  end if;
  if customer is null or length(customer) not between 1 and 150 then
    raise exception 'Informe o nome do cliente para deixar a nota em aberto.';
  end if;
  payment:=coalesce(p_payload->>'payment','Pix');
  if payment not in ('Pix','Dinheiro','Cartão de débito','Cartão de crédito','A receber') then
    raise exception 'Confira a forma de pagamento selecionada.';
  end if;

  snapshot:=jsonb_build_object('party',customer,'customerId',customer_id,'payment',payment,'items',items,'removedItems',removed_items);
  saved_at:=clock_timestamp();
  if note_id is null then
    insert into public.adega_suspended_sales(id,owner_id,payload,created_at,version,updated_at)
    values(p_request_id,actor,snapshot,saved_at,p_request_id,saved_at);
  else
    update public.adega_suspended_sales set payload=snapshot,version=p_request_id,updated_at=saved_at
    where id=note_id and owner_id=actor;
  end if;
  insert into public.adega_commands(owner_id,request_id,action,payload)
  values(actor,p_request_id,p_action,p_payload);
  return public.adega_state();
end;
$$;
revoke all on function public.adega_counter_command(text,jsonb,uuid) from public,anon,authenticated;
grant execute on function public.adega_counter_command(text,jsonb,uuid) to authenticated;

create function public.adega_checkout(p_payload jsonb,p_request_id uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  actor uuid:=auth.uid();
  note_id uuid:=nullif(p_payload->>'suspendedId','')::uuid;
begin
  if note_id is not null then
    if actor is null or p_request_id is null then raise exception 'Operação inválida.'; end if;
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(actor::text,0));
    if not exists(select 1 from public.adega_commands where owner_id=actor and request_id=p_request_id) then
      perform public.adega_require_open_note(note_id,nullif(p_payload->>'suspendedVersion','')::uuid);
    end if;
  end if;
  return public.adega_checkout_v17(p_payload,p_request_id);
end;
$$;
revoke all on function public.adega_checkout(jsonb,uuid) from public,anon,authenticated;
grant execute on function public.adega_checkout(jsonb,uuid) to authenticated;

create or replace function public.adega_schema_version() returns integer
language sql immutable security invoker set search_path='' as $$ select 18 $$;

commit;
