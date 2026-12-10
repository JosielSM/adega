begin;

alter table public.adega_profiles
 drop constraint adega_profiles_logo_check,
 add constraint adega_profiles_logo_check check (
  length(logo) <= 65536 and (
   logo = '' or logo ~ '^data:image/(png;base64,iVBORw0KGgo|webp;base64,UklGR[A-Za-z0-9+/]{6}XRUJQ)[A-Za-z0-9+/]*={0,2}$'
  )
 );

create or replace function public.adega_schema_version() returns integer
language sql immutable security invoker set search_path='' as $$ select 22 $$;

commit;
