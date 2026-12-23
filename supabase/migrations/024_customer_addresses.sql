begin;

alter table public.adega_customers
 add column neighborhood text not null default '' check (length(neighborhood)<=100),
 add column street text not null default '' check (length(street)<=150),
 add column street_number text not null default '' check (length(street_number)<=20);

alter table public.adega_movements add column customer_address jsonb;

-- Store the address at the time of sale so reprints are independent of later edits.
create function public.adega_snapshot_customer_address() returns trigger
language plpgsql security invoker set search_path='' as $$
begin
 if new.type='sale' and new.customer_id is not null then
  select jsonb_build_object('neighborhood',c.neighborhood,'street',c.street,'street_number',c.street_number)
  into new.customer_address
  from public.adega_customers c
  where c.id=new.customer_id and c.owner_id=new.owner_id
    and (c.neighborhood<>'' or c.street<>'' or c.street_number<>'');
 end if;
 return new;
end;
$$;
revoke all on function public.adega_snapshot_customer_address() from public,anon,authenticated;
create trigger adega_snapshot_customer_address before insert on public.adega_movements
 for each row execute function public.adega_snapshot_customer_address();

create or replace function public.adega_customer_save(p_payload jsonb,p_request_id uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
 actor uuid:=auth.uid();
 previous public.adega_commands%rowtype;
 customer_id uuid;
 customer_name text;
 customer_phone text;
 customer_neighborhood text;
 customer_street text;
 customer_number text;
begin
 if actor is null or p_request_id is null or jsonb_typeof(p_payload) is distinct from 'object' then
  raise exception 'Operação inválida.';
 end if;
 if p_payload?'id' then
  if coalesce(p_payload->>'id','') !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then
   raise exception 'Cliente inválido.';
  end if;
  customer_id:=(p_payload->>'id')::uuid;
 end if;
 customer_name:=trim(coalesce(p_payload->>'name',''));
 customer_phone:=trim(coalesce(p_payload->>'phone',''));
 customer_neighborhood:=trim(coalesce(p_payload->>'neighborhood',''));
 customer_street:=trim(coalesce(p_payload->>'street',''));
 customer_number:=trim(coalesce(p_payload->>'street_number',''));
 if jsonb_typeof(p_payload->'name') is distinct from 'string' or length(customer_name) not between 1 and 150 then
  raise exception 'Informe um nome de cliente com até 150 caracteres.';
 end if;
 if coalesce(jsonb_typeof(p_payload->'phone'),'null') not in ('null','string') or length(customer_phone)>30 then
  raise exception 'Informe um telefone com até 30 caracteres.';
 end if;
 if coalesce(jsonb_typeof(p_payload->'neighborhood'),'null') not in ('null','string') or length(customer_neighborhood)>100
    or coalesce(jsonb_typeof(p_payload->'street'),'null') not in ('null','string') or length(customer_street)>150
    or coalesce(jsonb_typeof(p_payload->'street_number'),'null') not in ('null','string') or length(customer_number)>20 then
  raise exception 'Confira o bairro, a rua e o número do endereço.';
 end if;

 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(actor::text,0));
 select * into previous from public.adega_commands where owner_id=actor and request_id=p_request_id;
 if found then
  if previous.action<>'customer_save' or previous.payload<>p_payload then raise exception 'Identificador de operação já utilizado.'; end if;
  return public.adega_state();
 end if;

 if customer_id is null then
  insert into public.adega_customers(owner_id,name,phone,neighborhood,street,street_number)
   values(actor,customer_name,customer_phone,customer_neighborhood,customer_street,customer_number);
 else
  update public.adega_customers set name=customer_name,phone=customer_phone,
   neighborhood=case when p_payload?'neighborhood' then customer_neighborhood else neighborhood end,
   street=case when p_payload?'street' then customer_street else street end,
   street_number=case when p_payload?'street_number' then customer_number else street_number end
  where id=customer_id and owner_id=actor;
  if not found then raise exception 'Cliente não encontrado.'; end if;
 end if;
 insert into public.adega_commands(owner_id,request_id,action,payload) values(actor,p_request_id,'customer_save',p_payload);
 return public.adega_state();
end;
$$;

create or replace function public.adega_state() returns jsonb
language sql stable security invoker set search_path='' as $$
 select jsonb_build_object(
 'accountId',auth.uid(),
 'cashEntries',coalesce((select jsonb_agg(to_jsonb(e)-'owner_id' order by e.created_at desc,e.id) from public.adega_cash_entries e where e.owner_id=auth.uid()),'[]'::jsonb),
 'cashRefunds',coalesce((select jsonb_agg(to_jsonb(r) order by r.date,r.id) from public.adega_pending_cash_refunds() r),'[]'::jsonb),
 'cashShifts',coalesce((select jsonb_agg(to_jsonb(c)-'owner_id' order by c.opened_at desc) from (select * from public.adega_cash_shifts where owner_id=auth.uid() order by opened_at desc limit 30) c),'[]'::jsonb),
 'cashExpected',(select public.adega_cash_expected(opening,opened_at) from public.adega_cash_shifts where owner_id=auth.uid() and closed_at is null),
 'payments',coalesce((select jsonb_agg(to_jsonb(p)-'owner_id' order by p.received_at,p.id) from public.adega_sale_payments p where p.owner_id=auth.uid()),'[]'::jsonb),
 'suspended',coalesce((select jsonb_agg(to_jsonb(s)-'owner_id' order by s.created_at desc) from public.adega_suspended_sales s where s.owner_id=auth.uid()),'[]'::jsonb),
 'customers',coalesce((select jsonb_agg(jsonb_build_object('id',c.id,'name',c.name,'phone',c.phone,'neighborhood',c.neighborhood,'street',c.street,'street_number',c.street_number) order by c.name,c.id) from public.adega_customers c where c.owner_id=auth.uid()),'[]'::jsonb),
 'products',coalesce((select jsonb_agg((to_jsonb(p)-'owner_id'-'created_at'-'unit_image'-'pack_image')||jsonb_build_object('has_unit_image',p.unit_image<>'','has_pack_image',p.pack_image<>'') order by p.created_at,p.id) from public.adega_products p where p.owner_id=auth.uid() and p.deleted_at is null),'[]'::jsonb),
 'movements',coalesce((select jsonb_agg(jsonb_build_object('id',m.id,'paidAt',m.paid_at,'customerId',coalesce(m.customer_id,m.historical_customer_id),'customerAddress',m.customer_address,'saleId',m.sale_id,'productId',m.product_id,'name',m.name,'type',m.type,'quantity',m.quantity,'price',m.price,'cost',m.cost,'party',m.party,'payment',m.payment,'date',m.created_at,'cancelledAt',m.cancelled_at,'packCount',m.pack_count,'packUnits',m.pack_units,'packLabel',m.pack_label,'lineTotal',m.line_total,'itemDiscount',m.item_discount,'orderDiscount',m.order_discount) order by m.created_at,m.id) from public.adega_movements m where m.owner_id=auth.uid() and m.deleted_at is null),'[]'::jsonb));
$$;

create or replace function public.adega_schema_version() returns integer
language sql immutable security invoker set search_path='' as $$ select 24 $$;

commit;
