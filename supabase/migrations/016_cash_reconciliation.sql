begin;

alter table public.adega_movements
 add column cash_shift_id uuid references public.adega_cash_shifts(id) on delete set null,
 add column cash_scope_known boolean not null default false,
 add column cash_refund_required boolean not null default false;
alter table public.adega_sale_payments
 add column cash_shift_id uuid references public.adega_cash_shifts(id) on delete set null,
 add column cash_scope_known boolean not null default false;

create table public.adega_cash_entries (
 id uuid primary key,
 owner_id uuid not null references auth.users(id) on delete cascade,
 shift_id uuid not null references public.adega_cash_shifts(id) on delete cascade,
 kind text not null check(kind in ('deposit','withdrawal','refund')),
 amount numeric(14,2) not null check(amount>0),
 reason text not null check(length(trim(reason)) between 1 and 150),
 sale_ref uuid,
 created_at timestamptz not null,
 check((kind='refund')=(sale_ref is not null))
);
create index adega_cash_entries_shift on public.adega_cash_entries(owner_id,shift_id);
create index adega_cash_entries_sale on public.adega_cash_entries(owner_id,sale_ref) where sale_ref is not null;
alter table public.adega_cash_entries enable row level security;
revoke all on public.adega_cash_entries from public,anon,authenticated;
grant select on public.adega_cash_entries to authenticated;
create policy adega_cash_entries_read on public.adega_cash_entries for select to authenticated using(owner_id=auth.uid());

-- New cash events are tied to the drawer that was open while holding the
-- account lock. Earlier events retain their original date-based attribution.
-- Closed drawer totals are snapshots and are never recomputed.
create or replace function public.adega_cash_expected(p_opening numeric,p_opened_at timestamptz) returns numeric
language sql stable security invoker set search_path='' as $$
 with current_shift as (
  select id from public.adega_cash_shifts
  where owner_id=auth.uid() and opened_at=p_opened_at
  limit 1
 )
 select p_opening + coalesce((
  select sum(coalesce(m.line_total,m.quantity*m.price) * (
   (case
    when m.cash_scope_known and m.cash_shift_id=(select id from current_shift) then 1
    when not m.cash_scope_known and coalesce(m.paid_at,m.created_at)>=p_opened_at then 1
    else 0 end)
   - (case when not m.cash_refund_required and m.cancelled_at>=p_opened_at then 1 else 0 end)))
  from public.adega_movements m
  where m.owner_id=auth.uid() and m.type='sale' and m.payment='Dinheiro'
   and not exists(select 1 from public.adega_sale_payments p where p.owner_id=m.owner_id and p.sale_id=m.sale_id)
 ),0) + coalesce((
  select sum(p.amount * (
   (case
    when p.cash_scope_known and p.cash_shift_id=(select id from current_shift) then 1
    when not p.cash_scope_known and p.received_at>=p_opened_at then 1
    else 0 end)
   - (case when not s.cash_refund_required and s.cancelled_at>=p_opened_at then 1 else 0 end)))
  from public.adega_sale_payments p
  join lateral (
   select max(m.cancelled_at) as cancelled_at, bool_or(m.cash_refund_required) as cash_refund_required
   from public.adega_movements m where m.owner_id=p.owner_id and m.sale_id=p.sale_id
  ) s on true
  where p.owner_id=auth.uid() and p.method='Dinheiro'
 ),0) + coalesce((
  select sum(case when e.kind='deposit' then e.amount else -e.amount end)
  from public.adega_cash_entries e where e.owner_id=auth.uid() and e.shift_id=(select id from current_shift)
 ),0);
$$;

create function public.adega_pending_cash_refunds() returns table(id uuid, amount numeric, party text, date timestamptz)
language sql stable security invoker set search_path='' as $$
 with cancelled_sales as (
  select coalesce(m.sale_id,m.id) as ref, m.sale_id, max(m.party) as party, min(m.created_at) as date,
   coalesce(sum(coalesce(m.line_total,m.quantity*m.price)) filter(where m.payment='Dinheiro'),0) as cash_total
  from public.adega_movements m
  where m.owner_id=auth.uid() and m.type='sale' and m.cancelled_at is not null and m.cash_refund_required
  group by coalesce(m.sale_id,m.id),m.sale_id
 ), balances as (
  select s.ref, s.party, s.date,
   (select case when count(*)>0 then coalesce(sum(p.amount) filter(where p.method='Dinheiro'),0) else s.cash_total end
    from public.adega_sale_payments p where p.owner_id=auth.uid() and p.sale_id=s.sale_id)
   - coalesce((select sum(e.amount) from public.adega_cash_entries e
      where e.owner_id=auth.uid() and e.sale_ref=s.ref and e.kind='refund'),0) as remaining
  from cancelled_sales s
 )
 select b.ref,b.remaining,b.party,b.date from balances b where b.remaining>0;
$$;
revoke all on function public.adega_pending_cash_refunds() from public,anon;
grant execute on function public.adega_pending_cash_refunds() to authenticated;

create or replace function public.adega_counter_command(p_action text,p_payload jsonb,p_request_id uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare actor uuid:=auth.uid(); previous public.adega_commands%rowtype;
 shift public.adega_cash_shifts%rowtype;
 amount numeric;
 ticket uuid;
 method text;
 balance numeric;
 reason text;
 kind text;
 operation_at timestamptz;
begin
 if actor is null or p_request_id is null or p_payload is null then raise exception 'Operação inválida.'; end if;
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(actor::text,0));
 select * into previous from public.adega_commands where owner_id=actor and request_id=p_request_id;
 if found then
  if previous.action<>p_action or previous.payload<>p_payload then raise exception 'Identificador de operação já utilizado.'; end if;
  return public.adega_state();
 end if;
 operation_at:=clock_timestamp();
 select * into shift from public.adega_cash_shifts where owner_id=actor and closed_at is null;
 case p_action
 when 'cash_open','cash_close' then
  amount:=(p_payload->>'amount')::numeric;
  if amount is null or amount<0 or amount>=1000000000000 or amount<>round(amount,2) then raise exception 'Informe um valor em reais válido.'; end if;
  if p_action='cash_open' then
   if shift.id is not null then raise exception 'Já existe um caixa aberto.'; end if;
   insert into public.adega_cash_shifts(owner_id,opening,opened_at) values(actor,amount,operation_at);
  else
   if shift.id is null or shift.id is distinct from (p_payload->>'id')::uuid then raise exception 'O caixa mudou. Atualize a tela.'; end if;
   update public.adega_cash_shifts set counted=amount,expected=public.adega_cash_expected(shift.opening,shift.opened_at),closed_at=operation_at where id=shift.id;
  end if;
 when 'cash_adjustment','cash_refund' then
  if shift.id is null or shift.id is distinct from (p_payload->>'shiftId')::uuid then
   raise exception 'O caixa está fechado ou mudou. Confira o turno atual.';
  end if;
  amount:=(p_payload->>'amount')::numeric;
  if amount is null or amount not between 0.01 and 999999999999.99 or amount<>round(amount,2) then
   raise exception 'Informe um valor em reais válido.';
  end if;
  if p_action='cash_adjustment' then
   kind:=coalesce(p_payload->>'kind','');
   reason:=trim(coalesce(p_payload->>'reason',''));
   if kind not in ('deposit','withdrawal') or length(reason) not between 1 and 150 then
    raise exception 'Confira o tipo e o motivo do movimento de caixa.';
   end if;
  else
   kind:='refund';
   reason:='Estorno em dinheiro';
   ticket:=(p_payload->>'id')::uuid;
   select r.amount into balance from public.adega_pending_cash_refunds() r where r.id=ticket;
   if balance is null or amount>balance then raise exception 'O estorno excede o valor em dinheiro pendente.'; end if;
  end if;
  insert into public.adega_cash_entries(id,owner_id,shift_id,kind,amount,reason,sale_ref,created_at)
  values(p_request_id,actor,shift.id,kind,amount,reason,ticket,operation_at);
 when 'suspend_sale' then
  if jsonb_typeof(p_payload->'items') is distinct from 'array' then raise exception 'Confira os itens da pré-venda.'; end if;
  if jsonb_array_length(p_payload->'items') not between 1 and 100 then raise exception 'Confira os itens da pré-venda.'; end if;
  insert into public.adega_suspended_sales(id,owner_id,payload,created_at) values(p_request_id,actor,p_payload,operation_at);
 when 'discard_suspended' then
  delete from public.adega_suspended_sales where id=(p_payload->>'id')::uuid and owner_id=actor;
  if not found then raise exception 'Pré-venda não encontrada.'; end if;
 when 'receive_sale' then
  ticket:=(p_payload->>'id')::uuid;
  method:=p_payload->>'payment';
  if method is null or method not in ('Pix','Dinheiro','Cartão de débito','Cartão de crédito') then raise exception 'Confira a forma de pagamento.'; end if;
  if method='Dinheiro' and p_payload?'cashShiftId'
    and (shift.id is null or shift.id is distinct from (p_payload->>'cashShiftId')::uuid) then
   raise exception 'Abra ou confira o caixa antes de receber em dinheiro.';
  end if;
  select sum(line_total) into balance from public.adega_movements where owner_id=actor and sale_id=ticket and payment='A receber' and cancelled_at is null and deleted_at is null;
  if balance is null then raise exception 'Venda em aberto não encontrada ou já recebida.'; end if;
  balance:=balance-coalesce((select sum(p.amount) from public.adega_sale_payments p where p.owner_id=actor and p.sale_id=ticket),0);
  amount:=coalesce((p_payload->>'amount')::numeric,balance);
  if amount<=0 or amount>balance or amount<>round(amount,2) then raise exception 'Informe um valor positivo até o saldo em aberto.'; end if;
  insert into public.adega_sale_payments(id,owner_id,sale_id,amount,method,received_at,cash_shift_id,cash_scope_known)
  values(p_request_id,actor,ticket,amount,method,operation_at,case when method='Dinheiro' then shift.id end,true);
  if amount=balance then
   update public.adega_movements m set payment=method,paid_at=operation_at where m.owner_id=actor and m.sale_id=ticket;
  end if;
 else raise exception 'Operação inválida.';
 end case;
 insert into public.adega_commands(owner_id,request_id,action,payload) values(actor,p_request_id,p_action,p_payload);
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
 'customers',coalesce((select jsonb_agg(jsonb_build_object('id',c.id,'name',c.name,'phone',c.phone) order by c.name,c.id) from public.adega_customers c where c.owner_id=auth.uid()),'[]'::jsonb),
 'products',coalesce((select jsonb_agg((to_jsonb(p)-'owner_id'-'created_at'-'unit_image'-'pack_image')||jsonb_build_object('has_unit_image',p.unit_image<>'','has_pack_image',p.pack_image<>'') order by p.created_at,p.id) from public.adega_products p where p.owner_id=auth.uid() and p.deleted_at is null),'[]'::jsonb),
 'movements',coalesce((select jsonb_agg(jsonb_build_object('id',m.id,'paidAt',m.paid_at,'customerId',m.customer_id,'saleId',m.sale_id,'productId',m.product_id,'name',m.name,'type',m.type,'quantity',m.quantity,'price',m.price,'cost',m.cost,'party',m.party,'payment',m.payment,'date',m.created_at,'cancelledAt',m.cancelled_at,'packCount',m.pack_count,'packUnits',m.pack_units,'packLabel',m.pack_label,'lineTotal',m.line_total) order by m.created_at,m.id) from public.adega_movements m where m.owner_id=auth.uid() and m.deleted_at is null),'[]'::jsonb));
$$;

create or replace function public.adega_checkout(p_payload jsonb,p_request_id uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
 actor uuid:=auth.uid();
 previous public.adega_commands%rowtype;
 product public.adega_products%rowtype;
 item jsonb;
 customer text:=trim(coalesce(p_payload->>'party',''));
 payment text:=coalesce(p_payload->>'payment','');
 customer_id uuid:=nullif(p_payload->>'customerId','')::uuid;
 mode text;
 amount integer;
 factor integer;
 suspended_id uuid:=nullif(p_payload->>'suspendedId','')::uuid;
 tender numeric:=nullif(p_payload->>'tender','')::numeric;
 sale_total numeric:=0;
 units bigint;
 unit_price numeric;
 shift_id uuid;
 operation_at timestamptz;
begin
 if actor is null or p_request_id is null then raise exception 'Operação inválida.'; end if;
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(actor::text,0));
 select * into previous from public.adega_commands where owner_id=actor and request_id=p_request_id;
 if found then
  if previous.action<>'checkout' or previous.payload<>p_payload then raise exception 'Identificador de operação já utilizado.'; end if;
  return public.adega_state();
 end if;
 operation_at:=clock_timestamp();
 if payment='Dinheiro' then
  select id into shift_id from public.adega_cash_shifts where owner_id=actor and closed_at is null;
  if p_payload?'cashShiftId' and (shift_id is null or shift_id is distinct from (p_payload->>'cashShiftId')::uuid) then
   raise exception 'Abra ou confira o caixa antes de receber em dinheiro.';
  end if;
 end if;
 if customer_id is not null then
  select c.name into customer from public.adega_customers c where c.id=customer_id and c.owner_id=actor;
  if not found then raise exception 'Cliente não encontrado.'; end if;
 end if;
 if length(customer) not between 1 and 150 or payment not in ('Pix','Dinheiro','Cartão de débito','Cartão de crédito','A receber') then
  raise exception 'Confira o nome do cliente e a forma de pagamento.';
 end if;
 if jsonb_typeof(p_payload->'items') is distinct from 'array' then raise exception 'Itens inválidos.'; end if;
 if jsonb_array_length(p_payload->'items') not between 1 and 100 then raise exception 'Inclua de 1 a 100 linhas na venda.'; end if;
 if suspended_id is not null and not exists(select 1 from public.adega_suspended_sales where id=suspended_id and owner_id=actor) then raise exception 'Pré-venda não encontrada.'; end if;
 for item in select value from jsonb_array_elements(p_payload->'items')
 loop
  select * into product from public.adega_products
  where id=(item->>'id')::uuid and owner_id=actor and active and deleted_at is null for update;
  if not found then raise exception 'Produto indisponível.'; end if;
  mode:=coalesce(item->>'mode','');
  if mode not in ('unit','pack') or (mode='pack' and product.pack_size<=1) then raise exception 'Embalagem inválida.'; end if;
  factor:=case when mode='pack' then product.pack_size else 1 end;
  if mode='pack' and item?'packSize' and factor is distinct from (item->>'packSize')::integer then
   raise exception 'Confira a quantidade atual por embalagem de %.',product.name;
  end if;
  amount:=(item->>'quantity')::integer;
  units:=amount::bigint*factor;
  if units is null or units<1 or units>product.stock then raise exception 'Estoque insuficiente para %.',product.name; end if;
  unit_price:=case when mode='pack' then product.pack_price else product.price end;
  if unit_price is null or unit_price<=0 or unit_price is distinct from (item->>'price')::numeric then
   raise exception 'Confira o preço atualizado de %.',product.name;
  end if;
  sale_total:=sale_total+amount*unit_price;
  update public.adega_products set stock=stock-units::integer where id=product.id and owner_id=actor;
  insert into public.adega_movements(owner_id,product_id,name,type,quantity,price,cost,party,payment,pack_count,pack_units,pack_label,line_total,sale_id,customer_id,created_at,cash_shift_id,cash_scope_known)
  values(actor,product.id,product.name,'sale',units::integer,unit_price/factor,product.cost,customer,payment,amount,factor,
    case when factor>1 then product.pack_name else 'Unidade' end,amount*unit_price,p_request_id,customer_id,operation_at,shift_id,true);
 end loop;
 if tender is not null and (payment<>'Dinheiro' or tender<sale_total or tender>=1000000000000 or tender<>round(tender,2)) then raise exception 'Confira o valor recebido em dinheiro.'; end if;
 if suspended_id is not null then delete from public.adega_suspended_sales where id=suspended_id and owner_id=actor; end if;
 insert into public.adega_commands(owner_id,request_id,action,payload) values(actor,p_request_id,'checkout',p_payload);
 return public.adega_state();
end;
$$;

create or replace function public.adega_command(p_action text, p_payload jsonb, p_request_id uuid) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  product public.adega_products%rowtype;
  previous public.adega_commands%rowtype;
  qty integer;
  unit numeric;
  movement_type text;
  factor integer;
  amount integer;
  packaging integer;
  box_price numeric;
  history_payload jsonb := p_payload;
  shift_id uuid;
  operation_at timestamptz;
begin
  if actor is null then raise exception 'Autenticação obrigatória.'; end if;
  if p_request_id is null or p_payload is null then raise exception 'Operação inválida.'; end if;
  if p_action in ('create_product','update_product') then
    if p_payload?'unit_image' then
      if jsonb_typeof(p_payload->'unit_image')<>'string' or length(p_payload->>'unit_image')>65536 or ((p_payload->>'unit_image')<>'' and (p_payload->>'unit_image')!~'^data:image/jpeg;base64,/9j/[A-Za-z0-9+/]*={0,2}$') then raise exception 'Imagem da unidade inválida.'; end if;
      history_payload:=history_payload||jsonb_build_object('unit_image','md5:'||md5(p_payload->>'unit_image'));
    end if;
    if p_payload?'pack_image' then
      if jsonb_typeof(p_payload->'pack_image')<>'string' or length(p_payload->>'pack_image')>65536 or ((p_payload->>'pack_image')<>'' and (p_payload->>'pack_image')!~'^data:image/jpeg;base64,/9j/[A-Za-z0-9+/]*={0,2}$') then raise exception 'Imagem da embalagem inválida.'; end if;
      history_payload:=history_payload||jsonb_build_object('pack_image','md5:'||md5(p_payload->>'pack_image'));
    end if;
  end if;
  -- Serialize this account's commands, including duplicate requests.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(actor::text, 0));
  select * into previous from public.adega_commands where owner_id = actor and request_id = p_request_id;
  if found then
    if previous.action <> p_action or previous.payload <> history_payload then raise exception 'Identificador de operação já utilizado.'; end if;
    return public.adega_state();
  end if;

  operation_at:=clock_timestamp();
  packaging:=coalesce((p_payload->>'pack_size')::integer,1);
  box_price:=nullif(p_payload->>'pack_price','')::numeric;
  if packaging<1 or packaging>10000 or (box_price is not null and (box_price<=0 or box_price>=10000000000)) then raise exception 'Embalagem ou preço inválido.'; end if;
  if p_action = 'create_product' then
    insert into public.adega_products(owner_id,name,brand,code,category,cost,price,stock,min,pack_size,pack_price,pack_name,unit_image,pack_image)
    values(actor,trim(p_payload->>'name'),coalesce(trim(p_payload->>'brand'),''),coalesce(trim(p_payload->>'code'),''),
      p_payload->>'category',(p_payload->>'cost')::numeric,(p_payload->>'price')::numeric,
      (p_payload->>'stock')::integer * case when p_payload->>'stock_mode'='pack' then packaging else 1 end,(p_payload->>'min')::integer,packaging,box_price,coalesce(nullif(trim(p_payload->>'pack_name'),''),'Caixa'),coalesce(p_payload->>'unit_image',''),coalesce(p_payload->>'pack_image',''))
    returning * into product;
    if product.stock > 0 then
      insert into public.adega_movements(owner_id,product_id,name,type,quantity,price,cost)
      values(actor,product.id,product.name,'opening',product.stock,product.cost,product.cost);
    end if;
  elsif p_action in ('update_product','set_active','movement') then
    select * into product from public.adega_products where id = (p_payload->>'id')::uuid and owner_id = actor and deleted_at is null for update;
    if not found then raise exception 'Produto não encontrado.'; end if;
    if p_action = 'update_product' then
      if p_payload?'expectedCost' and product.cost is distinct from (p_payload->>'expectedCost')::numeric then
        raise exception 'O custo de estoque mudou. Atualize o produto antes de editar o custo.';
      end if;
      update public.adega_products set name=trim(p_payload->>'name'),brand=coalesce(trim(p_payload->>'brand'),''),
        code=coalesce(trim(p_payload->>'code'),''),category=p_payload->>'category',
        cost=case when p_payload?'cost' then (p_payload->>'cost')::numeric else product.cost end,price=(p_payload->>'price')::numeric,min=(p_payload->>'min')::integer,pack_size=case when p_payload?'pack_size' then packaging else product.pack_size end,pack_price=case when p_payload?'pack_price' then box_price else product.pack_price end,pack_name=case when p_payload?'pack_name' then coalesce(nullif(trim(p_payload->>'pack_name'),''),'Caixa') else product.pack_name end,unit_image=case when p_payload?'unit_image' then p_payload->>'unit_image' else product.unit_image end,pack_image=case when p_payload?'pack_image' then p_payload->>'pack_image' else product.pack_image end,image_version=image_version+case when p_payload?'unit_image' or p_payload?'pack_image' then 1 else 0 end
      where id=product.id and owner_id=actor;
    elsif p_action = 'set_active' then
      update public.adega_products set active=(p_payload->>'active')::boolean where id=product.id and owner_id=actor;
    else
      if not product.active then raise exception 'Este produto está inativo.'; end if;
      if coalesce(p_payload->>'mode','unit') not in ('unit','pack') then raise exception 'Forma de movimentação inválida.'; end if;
      factor:=case when p_payload->>'mode'='pack' then product.pack_size else 1 end;
      if p_payload->>'mode'='pack' and factor<=1 then raise exception 'Configure as unidades por embalagem.'; end if;
      if p_payload->>'mode'='pack' and p_payload?'packSize' and factor is distinct from (p_payload->>'packSize')::integer then
        raise exception 'Confira a quantidade atual por embalagem de %.',product.name;
      end if;
      amount := (p_payload->>'quantity')::integer;
      qty := amount*factor;
      unit := (p_payload->>'price')::numeric;
      movement_type := p_payload->>'type';
      if qty is null or qty <= 0 or unit is null or unit <= 0 or unit >= 10000000000 or movement_type is null or movement_type not in ('sale','purchase') then
        raise exception 'Quantidade ou preço inválidos.';
      end if;
      if movement_type='sale' and product.stock < qty then raise exception 'Estoque insuficiente. Atualize e confira o saldo disponível.'; end if;
      if movement_type='purchase' and p_payload?'cashShiftId' then
        select id into shift_id from public.adega_cash_shifts where owner_id=actor and closed_at is null;
        if shift_id is null or shift_id is distinct from (p_payload->>'cashShiftId')::uuid then
          raise exception 'Abra ou confira o caixa antes de registrar a reposição em dinheiro.';
        end if;
        insert into public.adega_cash_entries(id,owner_id,shift_id,kind,amount,reason,created_at)
        values(p_request_id,actor,shift_id,'withdrawal',round(amount*unit,2),left('Reposição: '||product.name,150),operation_at);
        shift_id:=null;
      elsif movement_type='sale' and p_payload->>'payment'='Dinheiro' then
        select id into shift_id from public.adega_cash_shifts where owner_id=actor and closed_at is null;
        if p_payload?'cashShiftId' and (shift_id is null or shift_id is distinct from (p_payload->>'cashShiftId')::uuid) then
          raise exception 'Abra ou confira o caixa antes de receber em dinheiro.';
        end if;
      end if;
      if movement_type='purchase' then
        update public.adega_products set cost=(stock*cost+amount*unit)/(stock+qty),stock=stock+qty where id=product.id and owner_id=actor;
      else
        update public.adega_products set stock=stock-qty where id=product.id and owner_id=actor;
      end if;
      insert into public.adega_movements(owner_id,product_id,name,type,quantity,price,cost,party,payment,pack_count,pack_units,pack_label,line_total,created_at,cash_shift_id,cash_scope_known)
      values(actor,product.id,product.name,movement_type,qty,unit/factor,product.cost,coalesce(p_payload->>'party',''),
        case when movement_type='sale' then coalesce(p_payload->>'payment','') else '' end,amount,factor,case when factor>1 then product.pack_name else 'Unidade' end,amount*unit,operation_at,shift_id,true);
    end if;
  else raise exception 'Operação inválida.';
  end if;
  insert into public.adega_commands(owner_id,request_id,action,payload) values(actor,p_request_id,p_action,history_payload);
  return public.adega_state();
end;
$$;

create or replace function public.adega_cancel_sale(p_id uuid,p_request_id uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare actor uuid:=auth.uid(); sale public.adega_movements%rowtype; previous public.adega_commands%rowtype; line public.adega_movements%rowtype; operation_at timestamptz;
begin
 if actor is null or p_request_id is null then raise exception 'Autenticação obrigatória.'; end if;
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(actor::text,0));
 select * into previous from public.adega_commands where owner_id=actor and request_id=p_request_id;
 if found then
  if previous.action<>'cancel_sale' or previous.payload<>jsonb_build_object('id',p_id) then raise exception 'Identificador de operação já utilizado.'; end if;
  return public.adega_state();
 end if;
 select * into sale from public.adega_movements where id=p_id and owner_id=actor for update;
 if not found then raise exception 'Venda não encontrada.'; end if;
 if sale.type<>'sale' then raise exception 'Somente vendas podem ser canceladas.'; end if;
 if sale.cancelled_at is not null then raise exception 'Esta venda já foi cancelada.'; end if;
 operation_at:=clock_timestamp();
 for line in
  select * from public.adega_movements m
  where m.owner_id=actor and m.cancelled_at is null
    and (m.id=p_id or (sale.sale_id is not null and m.sale_id=sale.sale_id))
 loop
  update public.adega_products set cost=(stock*cost+line.quantity*line.cost)/(stock+line.quantity),stock=stock+line.quantity
  where id=line.product_id and owner_id=actor;
  update public.adega_movements set cancelled_at=operation_at,cash_refund_required=true where id=line.id and owner_id=actor;
 end loop;
 insert into public.adega_commands(owner_id,request_id,action,payload) values(actor,p_request_id,'cancel_sale',jsonb_build_object('id',p_id));
 return public.adega_state();
end;
$$;

create or replace function public.adega_delete_movement(p_id uuid,p_request_id uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare actor uuid:=auth.uid(); movement public.adega_movements%rowtype; product public.adega_products%rowtype; previous public.adega_commands%rowtype;
begin
 if actor is null or p_request_id is null then raise exception 'Autenticação obrigatória.'; end if;
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(actor::text,0));
 select * into previous from public.adega_commands where owner_id=actor and request_id=p_request_id;
 if found then
  if previous.action<>'delete_movement' or previous.payload<>jsonb_build_object('id',p_id) then raise exception 'Identificador de operação já utilizado.'; end if;
  return public.adega_state();
 end if;
 select * into movement from public.adega_movements where id=p_id and owner_id=actor and deleted_at is null for update;
 if not found then raise exception 'Movimentação não encontrada.'; end if;
 if movement.sale_id is not null then raise exception 'Cancele a venda completa pelo histórico.'; end if;
 select * into product from public.adega_products where id=movement.product_id and owner_id=actor for update;
 if not found then raise exception 'Produto não encontrado.'; end if;
 if movement.cancelled_at is null then
  if movement.type='sale' then
   -- Same historical-cost reversal as cancelling a sale. Mark cancelled too so
   -- an older browser cannot restore the units again through cancel_sale.
   update public.adega_products set cost=(stock*cost+movement.quantity*movement.cost)/(stock+movement.quantity),stock=stock+movement.quantity where id=product.id and owner_id=actor;
   update public.adega_movements set cancelled_at=clock_timestamp(),cash_refund_required=true where id=p_id and owner_id=actor;
  else
   -- Reversing an old receipt after subsequent consumption changes historical
   -- costs. Require undoing later operations first instead of rewriting sales.
   if exists(select 1 from public.adega_movements m where m.owner_id=actor and m.product_id=product.id and m.id<>p_id and m.deleted_at is null and ((m.cancelled_at is null and (m.created_at,m.id)>(movement.created_at,movement.id)) or m.cancelled_at>movement.created_at)) then
    raise exception 'Esta entrada possui movimentações posteriores. Exclua primeiro as movimentações posteriores deste produto.';
   end if;
   if product.stock<movement.quantity then raise exception 'Estoque insuficiente para excluir esta entrada.'; end if;
   if abs(product.cost-((product.stock-movement.quantity)*movement.cost+coalesce(movement.line_total,movement.quantity*movement.price))/product.stock)>0.00001 then
    raise exception 'O custo deste produto foi alterado após esta entrada. Confira os custos antes de excluir.';
   end if;
   update public.adega_products set stock=stock-movement.quantity,cost=movement.cost where id=product.id and owner_id=actor;
  end if;
 end if;
 update public.adega_movements set deleted_at=clock_timestamp() where id=p_id and owner_id=actor;
 insert into public.adega_commands(owner_id,request_id,action,payload) values(actor,p_request_id,'delete_movement',jsonb_build_object('id',p_id));
 return public.adega_state();
end;
$$;

commit;
