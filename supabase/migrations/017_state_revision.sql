begin;

do $$
begin
  if to_regprocedure('public.adega_valid_suspended_sale(jsonb)') is null
     or to_regclass('public.adega_cash_entries') is null then
    raise exception 'Aplique as migrações 015 e 016 antes da 017.';
  end if;
end;
$$;

create sequence public.adega_command_revisions as bigint;
alter table public.adega_commands add column revision bigint;
alter table public.adega_commands alter column revision set default nextval('public.adega_command_revisions');
create index adega_command_rev_by_owner on public.adega_commands(owner_id,revision desc) where revision is not null;

create function public.adega_state_revision() returns jsonb
language sql stable security definer set search_path='' as $$
  select jsonb_build_object('revision',coalesce((
    select c.revision
    from public.adega_commands c
    where c.owner_id=auth.uid() and c.revision is not null
    order by c.revision desc limit 1
  ),0)::text);
$$;
revoke all on function public.adega_state_revision() from public,anon;
grant execute on function public.adega_state_revision() to authenticated;

-- Public release capability marker. It exposes no account or operational data.
create function public.adega_schema_version() returns integer
language sql immutable security invoker set search_path='' as $$ select 17 $$;
revoke all on function public.adega_schema_version() from public;
grant execute on function public.adega_schema_version() to anon,authenticated;

commit;
