begin;

-- Report the selected operating period in Brasília time. Drawer openings and
-- closings are snapshots, so shifts crossing midnight keep both timestamps.
create function public.adega_cash_report(p_start date,p_end date) returns jsonb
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
  ), entries as (
   select e.kind,sum(e.amount) as amount from public.adega_cash_entries e
   where e.owner_id=actor and e.created_at>=starts_at and e.created_at<ends_at
   group by e.kind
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
   'shifts',coalesce((select jsonb_agg(to_jsonb(c) order by c.opened_at desc) from shifts c),'[]'::jsonb)
  )
 );
end;
$$;
revoke all on function public.adega_cash_report(date,date) from public,anon,authenticated;
grant execute on function public.adega_cash_report(date,date) to authenticated;

-- Recent clients specify the open shift with every checkout. Validate it
-- under the same account lock as register close and keep retries idempotent.
create or replace function public.adega_checkout(p_payload jsonb,p_request_id uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
 actor uuid:=auth.uid();
 note_id uuid:=nullif(p_payload->>'suspendedId','')::uuid;
 active_shift uuid;
begin
 if note_id is not null or p_payload?'cashShiftId' then
  if actor is null or p_request_id is null then raise exception 'Operação inválida.'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(actor::text,0));
  if not exists(select 1 from public.adega_commands where owner_id=actor and request_id=p_request_id) then
   if p_payload?'cashShiftId' then
    select id into active_shift from public.adega_cash_shifts where owner_id=actor and closed_at is null;
    if active_shift is null or active_shift is distinct from nullif(p_payload->>'cashShiftId','')::uuid then
     raise exception 'Abra ou confira o caixa antes de finalizar a venda.';
    end if;
   end if;
   if note_id is not null then
    perform public.adega_require_open_note(note_id,nullif(p_payload->>'suspendedVersion','')::uuid);
   end if;
  end if;
 end if;
 return public.adega_checkout_v17(p_payload,p_request_id);
end;
$$;

create or replace function public.adega_schema_version() returns integer
language sql immutable security invoker set search_path='' as $$ select 19 $$;

commit;
