-- An edition applies to the whole service. A workspace controls who can read it,
-- never which values are written to someone else's budget. No initial prices.
create table private.market_catalog_revisions (
  revision bigint generated always as identity primary key,
  catalog jsonb not null,
  version text generated always as (catalog ->> 'version') stored not null unique,
  published_at timestamptz not null default clock_timestamp(),
  published_by uuid references public.profiles(id) on delete set null,
  constraint market_catalog_document check (
    jsonb_typeof(catalog) = 'object' and catalog ->> 'format' = 'range-v2'
  )
);
create index market_catalog_publisher_idx on private.market_catalog_revisions (published_by);
alter table private.market_catalog_revisions enable row level security;
revoke all on private.market_catalog_revisions from public, anon, authenticated;
revoke all on sequence private.market_catalog_revisions_revision_seq from public, anon, authenticated;

create function private.current_market_catalog(_event_id uuid, _revision bigint)
returns table (revision bigint, catalog jsonb, published_at timestamptz)
language plpgsql stable security definer set search_path = pg_catalog
as $$
begin
  if (select auth.uid()) is null or not coalesce(
    case when _event_id is null then private.has_role((select auth.uid()), 'admin')
         else _revision is null and private.has_event_capability(_event_id, 'budget_view')
    end, false
  ) then
    raise exception 'MARKET_ACCESS_DENIED' using errcode = '42501';
  end if;
  return query select c.revision, c.catalog, c.published_at
    from private.market_catalog_revisions c
    where _revision is null or c.revision = _revision
    order by c.revision desc limit 1;
end;
$$;

create function private.market_catalog_history()
returns table (revision bigint, version text, source text, effective_date date,
               published_at timestamptz, item_count integer)
language plpgsql stable security definer set search_path = pg_catalog
as $$
begin
  if (select auth.uid()) is null or private.has_role((select auth.uid()), 'admin') is not true then
    raise exception 'MARKET_ADMIN_REQUIRED' using errcode = '42501';
  end if;
  return query
    select c.revision, c.version, c.catalog ->> 'source', (c.catalog ->> 'effectiveDate')::date,
           c.published_at, jsonb_array_length(c.catalog -> 'items')
    from private.market_catalog_revisions c order by c.revision desc limit 20;
end;
$$;

-- Strict validation at the write boundary, including requests that bypass the file picker.
create function private.publish_market_catalog(_expected_revision bigint, _catalog jsonb)
returns bigint
language plpgsql security definer set search_path = pg_catalog
as $$
declare
  item jsonb;
  amount numeric;
  field text;
  today date := (now() at time zone 'Asia/Jerusalem')::date;
  current_revision bigint;
  new_revision bigint;
begin
  if (select auth.uid()) is null or private.has_role((select auth.uid()), 'admin') is not true then
    raise exception 'MARKET_ADMIN_REQUIRED' using errcode = '42501';
  end if;
  if jsonb_typeof(_catalog) is distinct from 'object' then
    raise exception 'MARKET_INVALID_CATALOG' using errcode = '22023';
  end if;
  if _catalog - array['format','version','source','effectiveDate','currency','items'] <> '{}'::jsonb
     or _catalog ->> 'format' is distinct from 'range-v2'
     or _catalog ->> 'currency' is distinct from 'ILS'
     or jsonb_typeof(_catalog -> 'version') is distinct from 'string'
     or jsonb_typeof(_catalog -> 'source') is distinct from 'string'
     or length(_catalog ->> 'version') not between 1 and 64
     or length(_catalog ->> 'source') not between 1 and 160
     or (_catalog ->> 'version') ~ '^[[:space:]]|[[:space:]]$'
     or (_catalog ->> 'source') ~ '^[[:space:]]|[[:space:]]$'
     or jsonb_typeof(_catalog -> 'items') is distinct from 'array'
     or coalesce(_catalog ->> 'effectiveDate','') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
    raise exception 'MARKET_INVALID_CATALOG' using errcode = '22023';
  end if;
  if (_catalog ->> 'effectiveDate')::date > today
     or jsonb_array_length(_catalog -> 'items') not between 1 and 500 then
    raise exception 'MARKET_INVALID_CATALOG' using errcode = '22023';
  end if;
  for item in select value from jsonb_array_elements(_catalog -> 'items') loop
    if jsonb_typeof(item) <> 'object' then
      raise exception 'MARKET_INVALID_ITEM' using errcode = '22023';
    end if;
    if item - array['id','name','category','pricingModel','region','source','updatedAt',
                    'min','typical','max','legacyUnit'] <> '{}'::jsonb
       or (item ? 'legacyUnit' and item -> 'legacyUnit' <> 'null'::jsonb)
       or exists (
         select 1 from unnest(array['id','name','source','region','updatedAt']) as fields(k)
         where jsonb_typeof(item -> k) is distinct from 'string' or item ->> k = ''
            or (item ->> k) ~ '^[[:space:]]|[[:space:]]$'
       )
       or (item ->> 'id') !~ '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$'
       or length(item ->> 'name') > 160 or length(item ->> 'source') > 160
       or length(item ->> 'region') > 100
       or coalesce(item ->> 'category','') not in
          ('venue','photo','music','flowers','attire','invites','rings','transport','attractions','misc')
       or coalesce(item ->> 'pricingModel','') not in ('event','guest','meal','table','hour','package')
       or (item ->> 'updatedAt') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
       or (item ->> 'updatedAt')::date > today then
      raise exception 'MARKET_INVALID_ITEM' using errcode = '22023';
    end if;
    foreach field in array array['min','typical','max'] loop
      if jsonb_typeof(item -> field) is distinct from 'number' then
        raise exception 'MARKET_INVALID_PRICE' using errcode = '22023';
      end if;
      amount := (item ->> field)::numeric;
      if amount <= 0 or amount > 1000000000 or amount <> round(amount, 2) then
        raise exception 'MARKET_INVALID_PRICE' using errcode = '22023';
      end if;
    end loop;
    if (item ->> 'min')::numeric > (item ->> 'typical')::numeric
       or (item ->> 'typical')::numeric > (item ->> 'max')::numeric then
      raise exception 'MARKET_INVALID_RANGE' using errcode = '22023';
    end if;
  end loop;
  if exists (select 1 from jsonb_array_elements(_catalog -> 'items') as items(i)
             group by i ->> 'id' having count(*) > 1) then
    raise exception 'MARKET_DUPLICATE_ITEM' using errcode = '22023';
  end if;

  -- Serialize only publications, including the first one while the table is empty.
  lock table private.market_catalog_revisions in share row exclusive mode;
  select coalesce(max(c.revision), 0) into current_revision from private.market_catalog_revisions c;
  if _expected_revision is distinct from current_revision then
    raise exception 'MARKET_REVISION_CONFLICT' using errcode = 'PT409';
  end if;
  insert into private.market_catalog_revisions (catalog, published_by)
    values (_catalog, (select auth.uid())) returning revision into new_revision;
  return new_revision;
exception
  when datetime_field_overflow or invalid_datetime_format then
    raise exception 'MARKET_INVALID_DATE' using errcode = '22023';
  when unique_violation then
    raise exception 'MARKET_VERSION_EXISTS' using errcode = 'PT409';
end;
$$;

create function public.get_market_catalog(_event_id uuid default null, _revision bigint default null)
returns table (revision bigint, catalog jsonb, published_at timestamptz)
language sql stable security invoker set search_path = pg_catalog
as $$ select * from private.current_market_catalog(_event_id, _revision) $$;

create function public.admin_market_catalog_history()
returns table (revision bigint, version text, source text, effective_date date,
               published_at timestamptz, item_count integer)
language sql stable security invoker set search_path = pg_catalog
as $$ select * from private.market_catalog_history() $$;

create function public.admin_publish_market_catalog(_expected_revision bigint, _catalog jsonb)
returns bigint language sql security invoker set search_path = pg_catalog
as $$ select private.publish_market_catalog(_expected_revision, _catalog) $$;

revoke all on function private.current_market_catalog(uuid,bigint),
  private.market_catalog_history(), private.publish_market_catalog(bigint,jsonb),
  public.get_market_catalog(uuid,bigint), public.admin_market_catalog_history(),
  public.admin_publish_market_catalog(bigint,jsonb) from public, anon;
grant execute on function private.current_market_catalog(uuid,bigint),
  private.market_catalog_history(), private.publish_market_catalog(bigint,jsonb),
  public.get_market_catalog(uuid,bigint), public.admin_market_catalog_history(),
  public.admin_publish_market_catalog(bigint,jsonb) to authenticated, service_role;
