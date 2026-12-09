begin;

alter table public.adega_movements
 drop constraint adega_movements_payment_check,
 add constraint adega_movements_payment_check check (
  payment in ('','Pix','Dinheiro','Cartão de débito','Cartão de crédito','A receber')
  or (payment='Dividido' and type='sale' and sale_id is not null)
 ),
 add column item_discount numeric(18,2) not null default 0 check(item_discount>=0),
 add column order_discount numeric(18,2) not null default 0 check(order_discount>=0);

create function public.adega_checkout_amount(p_value jsonb) returns numeric
language plpgsql immutable security invoker set search_path='' as $$
declare amount numeric;
begin
 if jsonb_typeof(p_value) is distinct from 'number' then
  raise exception 'Informe um valor monetário válido.';
 end if;
 amount:=p_value::numeric;
 if amount not between 0 and 999999999999.99 or amount<>round(amount,2) then
  raise exception 'Informe um valor monetário válido.';
 end if;
 return amount;
end;
$$;
revoke all on function public.adega_checkout_amount(jsonb) from public,anon,authenticated;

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
 'movements',coalesce((select jsonb_agg(jsonb_build_object('id',m.id,'paidAt',m.paid_at,'customerId',m.customer_id,'saleId',m.sale_id,'productId',m.product_id,'name',m.name,'type',m.type,'quantity',m.quantity,'price',m.price,'cost',m.cost,'party',m.party,'payment',m.payment,'date',m.created_at,'cancelledAt',m.cancelled_at,'packCount',m.pack_count,'packUnits',m.pack_units,'packLabel',m.pack_label,'lineTotal',m.line_total,'itemDiscount',m.item_discount,'orderDiscount',m.order_discount) order by m.created_at,m.id) from public.adega_movements m where m.owner_id=auth.uid() and m.deleted_at is null),'[]'::jsonb));
$$;

create or replace function public.adega_checkout_v17(p_payload jsonb,p_request_id uuid) returns jsonb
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
 item_discount numeric;
 order_discount numeric:=0;
 receipt jsonb;
 method text;
 methods text[]:='{}';
 received numeric:=0;
 portion numeric;
 cash_portion numeric:=0;
 receipts jsonb:=p_payload->'payments';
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
 if payment in ('Dinheiro','Dividido') then
  select id into shift_id from public.adega_cash_shifts where owner_id=actor and closed_at is null;
  if (p_payload?'cashShiftId' or payment='Dividido') and (shift_id is null or shift_id is distinct from (p_payload->>'cashShiftId')::uuid) then
   raise exception 'Abra ou confira o caixa antes de receber em dinheiro.';
  end if;
 end if;
 if customer_id is not null then
  select c.name into customer from public.adega_customers c where c.id=customer_id and c.owner_id=actor;
  if not found then raise exception 'Cliente não encontrado.'; end if;
 end if;
 if length(customer) not between 1 and 150 or payment not in ('Pix','Dinheiro','Cartão de débito','Cartão de crédito','A receber','Dividido') then
  raise exception 'Confira o nome do cliente e a forma de pagamento.';
 end if;
 if jsonb_typeof(p_payload->'items') is distinct from 'array' then raise exception 'Itens inválidos.'; end if;
 if jsonb_array_length(p_payload->'items') not between 1 and 100 then raise exception 'Inclua de 1 a 100 linhas na venda.'; end if;
 if suspended_id is not null and not exists(select 1 from public.adega_suspended_sales where id=suspended_id and owner_id=actor) then raise exception 'Pré-venda não encontrada.'; end if;
 if payment<>'Dividido' and receipts is not null then raise exception 'Confira a forma de pagamento.'; end if;
 if p_payload?'orderDiscount' then
  order_discount:=public.adega_checkout_amount(p_payload->'orderDiscount');
 end if;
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
  item_discount:=0;
  if item?'discount' then item_discount:=public.adega_checkout_amount(item->'discount'); end if;
  if item_discount>amount*unit_price then raise exception 'O desconto de % excede o subtotal do item.',product.name; end if;
  sale_total:=sale_total+amount*unit_price-item_discount;
  update public.adega_products set stock=stock-units::integer where id=product.id and owner_id=actor;
  insert into public.adega_movements(owner_id,product_id,name,type,quantity,price,cost,party,payment,pack_count,pack_units,pack_label,line_total,sale_id,customer_id,created_at,cash_shift_id,cash_scope_known,item_discount)
  values(actor,product.id,product.name,'sale',units::integer,unit_price/factor,product.cost,customer,payment,amount,factor,
    case when factor>1 then product.pack_name else 'Unidade' end,amount*unit_price-item_discount,p_request_id,customer_id,operation_at,shift_id,true,item_discount);
 end loop;
 if order_discount>=sale_total then raise exception 'O total da venda após os descontos deve ser maior que zero.'; end if;
 if order_discount>0 then
  -- Round cumulative shares so the allocated cents always add up to the discount.
  with line_shares as (
   select id,line_total,sum(line_total) over (order by id) as cumulative
   from public.adega_movements where owner_id=actor and sale_id=p_request_id
  ), allocated as (
   select id,
    round(cumulative*order_discount/sale_total,2)
     - round((cumulative-line_total)*order_discount/sale_total,2) as discount
   from line_shares
  )
  update public.adega_movements m
  set line_total=m.line_total-a.discount,order_discount=a.discount
  from allocated a where m.id=a.id;
 end if;
 sale_total:=sale_total-order_discount;
 if payment='Dividido' then
  if jsonb_typeof(receipts) is distinct from 'array' then raise exception 'Informe os pagamentos da venda.'; end if;
  if jsonb_array_length(receipts) not between 2 and 4 then raise exception 'Use de duas a quatro formas no pagamento dividido.'; end if;
  for receipt in select value from jsonb_array_elements(receipts)
  loop
   method:=coalesce(receipt->>'method','');
   portion:=public.adega_checkout_amount(receipt->'amount');
   if method not in ('Pix','Dinheiro','Cartão de débito','Cartão de crédito') or method=any(methods) or portion<=0 then
    raise exception 'Confira as formas e os valores do pagamento dividido.';
   end if;
   methods:=array_append(methods,method);
   received:=received+portion;
   if method='Dinheiro' then cash_portion:=portion; end if;
   insert into public.adega_sale_payments(id,owner_id,sale_id,amount,method,received_at,cash_shift_id,cash_scope_known)
   values(gen_random_uuid(),actor,p_request_id,portion,method,operation_at,shift_id,true);
  end loop;
  if received<>sale_total then raise exception 'A soma dos pagamentos deve ser igual ao total da venda.'; end if;
  if (cash_portion>0 and (tender is null or tender<cash_portion)) or (cash_portion=0 and tender is not null) then
   raise exception 'Confira o dinheiro recebido para o pagamento dividido.';
  end if;
 elsif tender is not null and (payment<>'Dinheiro' or tender<sale_total) then
  raise exception 'Confira o valor recebido em dinheiro.';
 end if;
 if tender is not null and (tender>=1000000000000 or tender<>round(tender,2)) then
  raise exception 'Confira o valor recebido em dinheiro.';
 end if;
 if suspended_id is not null then delete from public.adega_suspended_sales where id=suspended_id and owner_id=actor; end if;
 insert into public.adega_commands(owner_id,request_id,action,payload) values(actor,p_request_id,'checkout',p_payload);
 return public.adega_state();
end;
$$;

create or replace function public.adega_counter_command_v19(p_action text,p_payload jsonb,p_request_id uuid) returns jsonb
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
  item jsonb;
  item_subtotal numeric;
  note_total numeric:=0;
  discount numeric;
  order_discount numeric:=0;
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

  if p_payload?'orderDiscount' then
    order_discount:=public.adega_checkout_amount(p_payload->'orderDiscount');
  end if;
  for item in select value from jsonb_array_elements(items)
  loop
    item_subtotal:=(item->>'quantity')::numeric*coalesce((item->>'price')::numeric,0);
    discount:=0;
    if item?'discount' then
      discount:=public.adega_checkout_amount(item->'discount');
      if discount>item_subtotal then raise exception 'Confira o desconto de cada item da nota.'; end if;
    end if;
    note_total:=note_total+item_subtotal-discount;
  end loop;
  if order_discount>0 and order_discount>=note_total then
    raise exception 'O total da nota após os descontos deve ser maior que zero.';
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
  if payment not in ('Pix','Dinheiro','Cartão de débito','Cartão de crédito','A receber','Dividido') then
    raise exception 'Confira a forma de pagamento selecionada.';
  end if;

  snapshot:=jsonb_build_object('party',customer,'customerId',customer_id,'payment',payment,'items',items,'removedItems',removed_items);
  if order_discount>0 then snapshot:=snapshot||jsonb_build_object('orderDiscount',order_discount); end if;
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

create or replace function public.adega_schema_version() returns integer
language sql immutable security invoker set search_path='' as $$ select 21 $$;

commit;
