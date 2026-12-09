begin;

alter table public.adega_cash_entries add column purpose text
 check(purpose is null or (kind='withdrawal' and purpose in ('expense','transfer','other')));

-- Validate a withdrawal against the same account lock used by sales and close.
alter function public.adega_counter_command(text,jsonb,uuid) rename to adega_counter_command_v19;
revoke all on function public.adega_counter_command_v19(text,jsonb,uuid) from public,anon,authenticated;

create function public.adega_counter_command(p_action text,p_payload jsonb,p_request_id uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
 actor uuid:=auth.uid();
 previous public.adega_commands%rowtype;
 shift public.adega_cash_shifts%rowtype;
 amount numeric;
 reason text;
 purpose text;
begin
 if p_action is distinct from 'cash_adjustment' or p_payload->>'kind' is distinct from 'withdrawal' then
  return public.adega_counter_command_v19(p_action,p_payload,p_request_id);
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

 select * into shift from public.adega_cash_shifts where owner_id=actor and closed_at is null;
 if shift.id is null or shift.id is distinct from (p_payload->>'shiftId')::uuid then
  raise exception 'O caixa está fechado ou mudou. Confira o turno atual.';
 end if;
 amount:=(p_payload->>'amount')::numeric;
 reason:=trim(coalesce(p_payload->>'reason',''));
 purpose:=coalesce(p_payload->>'purpose','other');
 if amount is null or amount not between 0.01 and 999999999999.99 or amount<>round(amount,2) then
  raise exception 'Informe um valor de sangria válido.';
 end if;
 if length(reason) not between 1 and 150 or purpose not in ('expense','transfer','other') then
  raise exception 'Confira a categoria e o motivo da sangria.';
 end if;
 if amount>public.adega_cash_expected(shift.opening,shift.opened_at) then
  raise exception 'A sangria excede o dinheiro esperado na gaveta.';
 end if;

 insert into public.adega_cash_entries(id,owner_id,shift_id,kind,amount,reason,purpose,created_at)
 values(p_request_id,actor,shift.id,'withdrawal',amount,reason,purpose,clock_timestamp());
 insert into public.adega_commands(owner_id,request_id,action,payload) values(actor,p_request_id,p_action,p_payload);
 return public.adega_state();
end;
$$;
revoke all on function public.adega_counter_command(text,jsonb,uuid) from public,anon,authenticated;
grant execute on function public.adega_counter_command(text,jsonb,uuid) to authenticated;

create or replace function public.adega_cash_report(p_start date,p_end date) returns jsonb
language plpgsql stable security invoker set search_path='' as $$
declare
 actor uuid:=auth.uid();
 starts_at timestamptz;
 ends_at timestamptz;
begin
 if actor is null then raise exception 'Entre para consultar o caixa.'; end if;
 if p_start is null or p_end is null or not isfinite(p_start) or not isfinite(p_end)
    or p_end-p_start not between 1 and 31 then
  raise exception 'Selecione um dia ou mês válido.';
 end if;
 starts_at:=p_start::timestamp at time zone 'America/Sao_Paulo';
 ends_at:=p_end::timestamp at time zone 'America/Sao_Paulo';
 return (
  with valid_sales as (
   select m.* from public.adega_movements m
   where m.owner_id=actor and m.type='sale' and m.cancelled_at is null and m.deleted_at is null
  ), payment_lines as (
   select p.method,p.amount from public.adega_sale_payments p
   where p.owner_id=actor and p.received_at>=starts_at and p.received_at<ends_at
    and exists(select 1 from valid_sales m where m.sale_id=p.sale_id)
   union all
   select m.payment,coalesce(m.line_total,m.quantity*m.price)
   from valid_sales m
   where coalesce(m.paid_at,m.created_at)>=starts_at and coalesce(m.paid_at,m.created_at)<ends_at
    and m.payment in ('Dinheiro','Pix','Cartão de débito','Cartão de crédito')
    and not exists(select 1 from public.adega_sale_payments p where p.owner_id=actor and p.sale_id=m.sale_id)
  ), receipts as (
   select method,sum(amount) as amount from payment_lines group by method
  ), period_entries as (
   select e.id,e.kind,e.amount,e.reason,e.purpose,e.created_at from public.adega_cash_entries e
   where e.owner_id=actor and e.created_at>=starts_at and e.created_at<ends_at
  ), entries as (
   select kind,sum(amount) as amount from period_entries group by kind
  ), shifts as (
   select c.id,c.opening,c.opened_at,c.closed_at,c.counted,
    case when c.closed_at is null then public.adega_cash_expected(c.opening,c.opened_at) else c.expected end as expected
   from public.adega_cash_shifts c
   where c.owner_id=actor and c.opened_at<ends_at and (c.closed_at is null or c.closed_at>=starts_at)
  )
  select jsonb_build_object(
   'sales',(select jsonb_build_object('count',count(distinct coalesce(m.sale_id,m.id)),
    'total',coalesce(sum(coalesce(m.line_total,m.quantity*m.price)),0),
    'grossProfit',round(coalesce(sum(coalesce(m.line_total,m.quantity*m.price)-m.quantity*m.cost),0),2))
    from valid_sales m where m.created_at>=starts_at and m.created_at<ends_at),
   'receipts',coalesce((select jsonb_agg(to_jsonb(r) order by r.method) from receipts r),'[]'::jsonb),
   'entries',coalesce((select jsonb_agg(to_jsonb(e) order by e.kind) from entries e),'[]'::jsonb),
   'withdrawals',coalesce((select jsonb_agg(jsonb_build_object(
    'amount',e.amount,'reason',e.reason,'purpose',e.purpose,'created_at',e.created_at
   ) order by e.created_at desc,e.id) from period_entries e where e.kind='withdrawal'),'[]'::jsonb),
   'shifts',coalesce((select jsonb_agg(to_jsonb(c) order by c.opened_at desc) from shifts c),'[]'::jsonb)
  )
 );
end;
$$;

create or replace function public.adega_schema_version() returns integer
language sql immutable security invoker set search_path='' as $$ select 20 $$;

commit;
