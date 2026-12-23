-- Import only explicitly selected contacts. The guest, initial greeting and
-- existing request ledger commit together. A replay never edits an existing guest.
create function private.contact_phone_key(_phone text)
returns text
language sql
immutable strict
set search_path = pg_catalog
as $$
  select case
    when p like '00%' then '+' || substr(p, 3)
    when p like '972%' then '+' || p
    when p ~ '^0[2-9][0-9]{7,8}$' then '+972' || substr(p, 2)
    when p like '+%' then p
  end
  from (select regexp_replace(_phone, U&'[[:space:]\200e\200f\202a-\202e().-]', '', 'g') as p) v;
$$;
revoke all on function private.contact_phone_key(text) from public, anon, authenticated;

create function private.import_workspace_contacts(_event_id uuid, _contacts jsonb)
returns table(input_index integer, outcome text, imported_guest_id uuid)
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  actor uuid := auth.uid();
  entry jsonb;
  req uuid;
  name_value text;
  phone_value text;
  size_value integer;
  category_value text;
  side_value text;
  greeting text;
  phones text[];
  request_digest bytea;
  payload_digest bytea;
  previous public.guest_import_requests%rowtype;
begin
  if actor is null or private.has_event_capability(_event_id,'guests_view') is not true
     or private.has_event_capability(_event_id,'guests_edit') is not true
     or private.can_edit_event(_event_id) is not true then
    raise exception 'PERMISSION_DENIED' using errcode = '42501';
  end if;
  if jsonb_typeof(_contacts) is distinct from 'array' then
    raise exception 'INVALID_CONTACT_BATCH' using errcode = '22023';
  end if;
  if jsonb_array_length(_contacts) = 0 or exists (
    select 1 from jsonb_array_elements(_contacts) x
    group by lower(x->>'_request_id') having count(*) > 1
  ) then
    raise exception 'INVALID_CONTACT_BATCH' using errcode = '22023';
  end if;

  -- Serialize imports by event, including requests with different IDs or actors.
  -- Manual guest entry can still intentionally reuse a shared family phone.
  perform e.id from public.events e where e.id = _event_id for no key update;
  if not found or private.has_event_capability(_event_id,'guests_view') is not true
     or private.has_event_capability(_event_id,'guests_edit') is not true
     or private.can_edit_event(_event_id) is not true then
    raise exception 'PERMISSION_DENIED' using errcode = '42501';
  end if;
  select array_agg(private.contact_phone_key(g.phone)) into phones
  from public.guests g where g.event_id = _event_id and g.phone is not null;

  input_index := -1;
  for entry in select value from jsonb_array_elements(_contacts) loop
    input_index := input_index + 1;
    imported_guest_id := null;
    if jsonb_typeof(entry) is distinct from 'object'
       or entry->>'_event_id' is distinct from _event_id::text
       or coalesce(entry->>'_request_id','') !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
       or jsonb_typeof(entry->'_full_name') is distinct from 'string'
       or jsonb_typeof(entry->'_phone') is distinct from 'string'
       or jsonb_typeof(entry->'_group_size') is distinct from 'number'
       or jsonb_typeof(entry->'_group_category') not in ('string','null')
       or jsonb_typeof(entry->'_first_name') not in ('string','null') then
      raise exception 'INVALID_CONTACT_IMPORT' using errcode = '22023';
    end if;
    req := (entry->>'_request_id')::uuid;
    name_value := btrim(entry->>'_full_name');
    phone_value := btrim(entry->>'_phone');
    size_value := (entry->>'_group_size')::integer;
    category_value := nullif(btrim(entry->>'_group_category'),'');
    side_value := coalesce(nullif(btrim(entry->>'_side'),''),'משותף');
    greeting := entry->>'_first_name';
    if name_value = '' or size_value < 1 or char_length(category_value) > 60
       or phone_value !~ '^\+[1-9][0-9]{6,14}$' or phone_value like '+9720%'
       or side_value not in ('חתן','כלה','משותף')
       or (greeting is not null and (char_length(greeting) not between 1 and 40
           or greeting <> btrim(greeting) or greeting ~ '[[:cntrl:]0-9<>/$]')) then
      raise exception 'INVALID_CONTACT_IMPORT' using errcode = '22023';
    end if;

    request_digest := extensions.digest(req::text,'sha256');
    payload_digest := extensions.digest(req::text || ':' || jsonb_build_array(
      2, name_value, size_value, phone_value, category_value, side_value, greeting
    )::text, 'sha256');
    -- Old clients did not submit a greeting with the group. Keep the v1
    -- fingerprint for that path so a restored v1 draft can verify its group.
    if not (entry ? '_first_name') then
      payload_digest := extensions.digest(req::text || ':' || jsonb_build_array(
        1, name_value, size_value, phone_value, category_value, side_value
      )::text, 'sha256');
    end if;
    insert into public.guest_import_requests(event_id,actor_id,request_hash,payload_hash)
    values (_event_id,actor,request_digest,payload_digest)
    on conflict do nothing;
    if not found then
      select r.* into previous from public.guest_import_requests r
      where r.event_id = _event_id and r.actor_id = actor and r.request_hash = request_digest
      for update;
      if not found then raise exception 'IMPORT_REQUEST_UNAVAILABLE'; end if;
      if previous.payload_hash is null or previous.payload_expires_at <= now() then
        outcome := 'expired';
      elsif previous.payload_hash <> payload_digest and previous.payload_hash <>
        extensions.digest(req::text || ':' || jsonb_build_array(
          1, name_value, size_value, phone_value, category_value, side_value
        )::text, 'sha256') then
        raise exception 'IMPORT_REQUEST_PAYLOAD_MISMATCH' using errcode = 'PT409';
      elsif previous.guest_id is null then
        -- A deleted guest or previously skipped duplicate must stay absent on retry.
        outcome := 'unavailable';
      else
        -- V1 retries can verify the group, never infer or restore its greeting.
        imported_guest_id := previous.guest_id;
        outcome := 'replayed';
      end if;
    elsif phone_value = any(phones) then
      outcome := 'duplicate';
    else
      if category_value is not null and entry ? '_first_name' then
        perform c.id from public.guest_categories c
        where c.event_id = _event_id and c.name = category_value for share;
        if not found then
          raise exception 'IMPORT_CATEGORY_CHANGED' using errcode = 'PT409';
        end if;
      end if;
      insert into public.guests(event_id,full_name,group_size,phone,side,group_category)
        values (_event_id,name_value,size_value,phone_value,side_value,category_value)
        returning id into imported_guest_id;
      if greeting is not null then
        insert into public.guest_recipient_names(event_id,guest_id,phone_snapshot,first_name)
        values (_event_id,imported_guest_id,phone_value,greeting);
      end if;
      update public.guest_import_requests r set guest_id = imported_guest_id
      where r.event_id = _event_id and r.actor_id = actor and r.request_hash = request_digest;
      phones := array_append(phones,phone_value);
      outcome := 'created';
    end if;
    return next;
  end loop;
end;
$$;

create function public.import_workspace_contacts(_event_id uuid, _contacts jsonb)
returns table(input_index integer, outcome text, imported_guest_id uuid)
language sql
security invoker
set search_path = pg_catalog
as $$
  select * from private.import_workspace_contacts(_event_id,_contacts) order by input_index;
$$;

revoke all on function private.import_workspace_contacts(uuid,jsonb),
  public.import_workspace_contacts(uuid,jsonb) from public, anon, authenticated, service_role;
grant execute on function private.import_workspace_contacts(uuid,jsonb),
  public.import_workspace_contacts(uuid,jsonb) to authenticated;

-- Keep the existing single-contact signature, defaults, masked read and
-- error messages. A new key on an old client cannot silently duplicate a
-- contact or attach its subsequent greeting to somebody else's group.
create or replace function public.create_workspace_guest_from_contact(
  _event_id uuid,
  _request_id uuid,
  _full_name text,
  _group_size integer default 1,
  _phone text default null,
  _group_category text default null,
  _side text default 'משותף'
)
returns table (
  id uuid,
  event_id uuid,
  full_name text,
  group_size integer,
  phone text,
  email text,
  notes text,
  side text,
  arrived boolean,
  arrived_count integer,
  gift_amount numeric,
  payment_method text,
  created_at timestamptz,
  updated_at timestamptz,
  group_category text,
  relationship text,
  needs_transport boolean,
  pickup_location text,
  can_view_gifts boolean,
  can_view_attendance boolean
)
language plpgsql
security invoker
set search_path = pg_catalog
as $$
declare
  item record;
begin
  if _request_id is null then raise exception 'IMPORT_REQUEST_ID_REQUIRED'; end if;
  select * into item
  from private.import_workspace_contacts(_event_id, jsonb_build_array(jsonb_build_object(
    '_event_id', _event_id, '_request_id', _request_id, '_full_name', _full_name,
    '_group_size', _group_size, '_phone', _phone, '_group_category', _group_category,
    '_side', _side
  )));
  if item.outcome = 'expired' then raise exception 'IMPORT_REQUEST_EXPIRED'; end if;
  if item.outcome = 'unavailable' then raise exception 'IMPORT_GUEST_DELETED'; end if;
  if item.outcome = 'duplicate' then raise exception 'IMPORT_PHONE_EXISTS'; end if;

  return query select * from public.list_workspace_guests(_event_id) g
  where g.id = item.imported_guest_id;
  if not found then raise exception 'IMPORT_GUEST_UNAVAILABLE'; end if;
end;
$$;
