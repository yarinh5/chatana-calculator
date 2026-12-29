-- Floor plans share the private bucket and cleanup worker, never document permissions.
-- Only metadata is referenced by the layouts. The object itself is immutable.
do $$
begin
  if not exists (select 1 from storage.buckets where id='wedding-documents' and not public
    and file_size_limit=10485760 and allowed_mime_types @> array['image/jpeg','image/png','image/webp'])
  then raise exception 'SEATING_PRIVATE_BUCKET_REQUIRED'; end if;
end;
$$;

create table private.seating_background_files (
  event_id uuid not null references public.events(id) on delete cascade,
  image_id uuid not null,
  object_path text not null unique check (object_path = event_id::text || '/seating/' || image_id::text),
  created_by uuid references public.profiles(id) on delete set null,
  published boolean not null default false,
  unlinked_at timestamptz default now(),
  primary key(event_id, image_id),
  check (published or unlinked_at is not null)
);
create index seating_background_creator_idx on private.seating_background_files(created_by);
create index seating_background_expiry_idx on private.seating_background_files(unlinked_at)
  where unlinked_at is not null;

create table private.seating_background_links (
  event_id uuid not null,
  layout_id uuid primary key,
  image_id uuid not null,
  fit text not null check (fit in ('contain','cover')),
  scale numeric not null check (scale between 0.5 and 2.5),
  opacity numeric not null check (opacity between 0.1 and 1),
  foreign key(event_id, layout_id) references public.seating_layouts(event_id, id) on delete cascade,
  foreign key(event_id, image_id) references private.seating_background_files(event_id, image_id) on delete cascade
);
create index seating_background_links_image_idx on private.seating_background_links(event_id, image_id);
alter table private.seating_background_files enable row level security;
alter table private.seating_background_links enable row level security;
revoke all on private.seating_background_files, private.seating_background_links from public, anon, authenticated;

create trigger seating_file_queue_cleanup after delete on private.seating_background_files
  for each row execute function private.queue_document_blob_cleanup();

-- A saved copy can still reference the old image. Start the grace period only on last unlink.
create function private.seating_background_unlinked() returns trigger
language plpgsql security definer set search_path = pg_catalog as $$
begin
  if tg_op = 'UPDATE' and new.image_id = old.image_id then return old; end if;
  update private.seating_background_files f set unlinked_at = now()
    where f.event_id = old.event_id and f.image_id = old.image_id
    and not exists (
      select 1 from private.seating_background_links b
      where b.event_id=f.event_id and b.image_id=f.image_id
    );
  return old;
end;
$$;
revoke all on function private.seating_background_unlinked() from public, anon, authenticated;
create trigger seating_background_check_links after delete or update of image_id on private.seating_background_links
  for each row execute function private.seating_background_unlinked();

-- true means a previous attempt already uploaded the object. No upserts or signed URLs.
create function public.begin_seating_background_upload(_event_id uuid, _image_id uuid)
returns boolean language plpgsql security definer set search_path = pg_catalog as $$
declare
  v_actor uuid := auth.uid();
  v_path text := _event_id::text || '/seating/' || _image_id::text;
  v_file private.seating_background_files%rowtype;
begin
  if v_actor is null or not private.has_event_capability(_event_id, 'seating_edit')
      or not private.can_edit_event(_event_id) then
    raise exception 'SEATING_EDIT_FORBIDDEN' using errcode = '42501';
  end if;
  if _image_id is null then raise exception 'SEATING_IMAGE_REQUIRED' using errcode = '22023'; end if;
  perform 1 from public.events where id=_event_id for update;
  select * into v_file from private.seating_background_files
    where event_id=_event_id and image_id=_image_id for update;
  if not found then
    insert into private.document_path_registry(object_path_hash) values (extensions.digest(v_path, 'sha256'));
    insert into private.seating_background_files(event_id, image_id, object_path, created_by)
      values (_event_id, _image_id, v_path, v_actor);
    return false;
  end if;
  if v_file.created_by is distinct from v_actor or v_file.unlinked_at < now() - interval '24 hours' then
    raise exception 'SEATING_UPLOAD_CONFLICT' using errcode = 'PT409';
  end if;
  if not v_file.published then
    update private.seating_background_files set unlinked_at=now()
      where event_id=_event_id and image_id=_image_id;
  end if;
  return exists(select 1 from storage.objects o where o.bucket_id='wedding-documents' and o.name=v_path);
end;
$$;
revoke all on function public.begin_seating_background_upload(uuid,uuid) from public,anon;
grant execute on function public.begin_seating_background_upload(uuid,uuid) to authenticated,service_role;

-- Only the reserving user can upload. Reads require a currently referenced layout.
create function private.seating_background_access(_path text, _upload boolean)
returns boolean language sql stable security definer set search_path = pg_catalog as $$
  select (select auth.uid()) is not null and exists(
    select 1 from private.seating_background_files f
    where f.object_path=_path and case when _upload then
      not f.published and f.created_by=(select auth.uid()) and f.unlinked_at > now()-interval '1 hour'
      and private.has_event_capability(f.event_id,'seating_edit') and private.can_edit_event(f.event_id)
    else
      f.published and f.unlinked_at is null and private.has_event_capability(f.event_id,'seating_view')
      and exists(select 1 from private.seating_background_links b
        where b.event_id=f.event_id and b.image_id=f.image_id)
    end
  )
$$;
revoke all on function private.seating_background_access(text,boolean) from public,anon;
grant execute on function private.seating_background_access(text,boolean) to authenticated;

create policy seating_background_read on storage.objects for select to authenticated
  using (bucket_id='wedding-documents' and private.seating_background_access(name,false));
create policy seating_background_insert on storage.objects for insert to authenticated
  with check (bucket_id='wedding-documents' and private.seating_background_access(name,true)
    -- The initial Storage permission probe can omit metadata. The actual object is also
    -- checked on attachment, before an image is ever visible to a seating viewer.
    and (metadata->>'mimetype' is null or metadata->>'mimetype' in ('image/jpeg','image/webp','image/png')));

-- Called only from save_seating_layout after the event lock, capability and version checks.
create function private.save_seating_background(_event uuid, _layout uuid, _background jsonb)
returns void language plpgsql security invoker set search_path = pg_catalog as $$
declare
  v_file private.seating_background_files%rowtype;
  v_id uuid;
begin
  if _background='null'::jsonb then
    delete from private.seating_background_links where layout_id=_layout and event_id=_event;
    return;
  end if;
  if jsonb_typeof(_background) is distinct from 'object'
     or jsonb_typeof(_background->'id') is distinct from 'string'
     or jsonb_typeof(_background->'fit') is distinct from 'string'
     or jsonb_typeof(_background->'opacity') is distinct from 'number'
     or jsonb_typeof(_background->'scale') is distinct from 'number' then
    raise exception 'SEATING_INVALID_BACKGROUND' using errcode = '22023';
  end if;
  v_id := (_background->>'id')::uuid;
  select * into v_file from private.seating_background_files
    where event_id=_event and image_id=v_id for update;
  if not found or (not v_file.published and v_file.created_by is distinct from auth.uid())
      or v_file.unlinked_at < now()-interval '24 hours'
      or not exists(
        select 1 from storage.objects o where o.bucket_id='wedding-documents' and o.name=v_file.object_path
          and o.metadata->>'mimetype' in ('image/png','image/jpeg','image/webp')
          and (o.metadata->>'size')::bigint between 1 and 10485760
      ) then
    raise exception 'SEATING_BACKGROUND_UNAVAILABLE' using errcode = '22023';
  end if;
  update private.seating_background_files set published=true, unlinked_at=null
    where event_id=_event and image_id=v_id and unlinked_at is not null;
  insert into private.seating_background_links(event_id,layout_id,image_id,fit,scale,opacity)
    values(_event,_layout,v_id,_background->>'fit',(_background->>'scale')::numeric,(_background->>'opacity')::numeric)
    on conflict (layout_id) do update set image_id=excluded.image_id, fit=excluded.fit,
      scale=excluded.scale, opacity=excluded.opacity;
end;
$$;
revoke all on function private.save_seating_background(uuid,uuid,jsonb) from public,anon,authenticated;

-- Extend the existing transaction without duplicating the seating authorization, assignment,
-- version and activation logic. Abort on a missing or ambiguous insertion point.
do $migration$
declare
  v_def text := pg_get_functiondef('public.save_seating_layout(uuid,uuid,bigint,text,jsonb,boolean)'::regprocedure);
  v_anchor text := '  return query select l.id, l.version';
begin
  if length(v_def)-length(replace(v_def,v_anchor,'')) <> length(v_anchor)
     or position('SEATING_VERSION_CONFLICT' in v_def)=0
     or position('SEATING_EDIT_FORBIDDEN' in v_def)=0 then
    raise exception 'SEATING_SAVE_DEFINITION_DRIFT';
  end if;
  execute replace(v_def, v_anchor, $patch$
  -- A missing key means an older client saved an unrelated change. JSON null explicitly detaches.
  if _plan ? 'background' then
    perform private.save_seating_background(_event_id, v_layout_id, _plan->'background');
  end if;

$patch$ || v_anchor);
end;
$migration$;

create or replace function public.list_seating_layouts(_event_id uuid)
returns table (
  id uuid,
  event_id uuid,
  name text,
  is_active boolean,
  version bigint,
  plan jsonb,
  updated_at timestamptz
)
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $$
begin
  if (select auth.uid()) is null
     or not private.has_event_capability(_event_id, 'seating_view') then
    raise exception 'SEATING_VIEW_FORBIDDEN' using errcode = '42501';
  end if;

  return query
  select l.id, l.event_id, l.name, l.is_active, l.version,
    jsonb_build_object(
      'hall', jsonb_build_object(
        'widthMeters', l.hall_width_m,
        'lengthMeters', l.hall_length_m,
        'unit', l.hall_unit,
        'shape', l.hall_shape
      ),
      'tables', coalesce((
        select jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
          'id', t.id, 'number', t.table_number, 'name', t.name,
          'shape', t.shape, 'capacity', t.capacity,
          'x', t.x, 'y', t.y, 'rotation', t.rotation, 'locked', t.locked,
          'widthMeters', t.width_m, 'depthMeters', t.depth_m,
          'zone', t.zone, 'notes', t.notes
        )) order by t.table_number, t.id)
        from public.seating_tables t where t.layout_id = l.id
      ), '[]'::jsonb),
      'objects', coalesce((
        select jsonb_agg(jsonb_build_object(
          'id', o.id, 'kind', o.kind, 'label', o.label,
          'x', o.x, 'y', o.y, 'width', o.width, 'height', o.height,
          'rotation', o.rotation, 'locked', o.locked
        ) order by o.id)
        from public.seating_objects o where o.layout_id = l.id
      ), '[]'::jsonb),
      'assignments', coalesce((
        select jsonb_agg(jsonb_build_object(
          'id', a.id, 'tableId', a.table_id, 'guestId', a.guest_id,
          'memberId', a.member_id, 'count', a.guest_count,
          'seatNumber', a.seat_number
        ) order by a.id)
        from public.seating_assignments a where a.layout_id = l.id
      ), '[]'::jsonb)
    ) || case when b.image_id is null then '{}'::jsonb else
      jsonb_build_object('background',jsonb_build_object(
        'id',b.image_id,'fit',b.fit,'scale',b.scale,'opacity',b.opacity
      )) end as plan,
    l.updated_at
  from public.seating_layouts l
  left join private.seating_background_links b on b.layout_id=l.id and b.event_id=l.event_id
  where l.event_id = _event_id
  order by l.is_active desc, l.created_at, l.id;
end;
$$;

-- The existing service-only worker removes blobs through Storage and confirms deletion.
-- Pending uploads and unreferenced files can be retried or restored via Undo for 24 hours.
create or replace function public.list_pending_document_cleanup(_limit integer default 100)
returns table (object_path text)
language plpgsql security definer set search_path = pg_catalog, private as $$
declare
  v_limit integer := greatest(1, least(coalesce(_limit, 100), 100));
begin
  delete from private.seating_background_files f
  where (f.event_id, f.image_id) in (
    select p.event_id, p.image_id from private.seating_background_files p
    where p.unlinked_at < now()-interval '24 hours'
      and not exists (select 1 from private.seating_background_links b
        where b.event_id=p.event_id and b.image_id=p.image_id)
    order by p.unlinked_at limit v_limit for update skip locked
  );
  return query select j.object_path from private.document_cleanup_jobs j
    order by j.queued_at, j.object_path limit v_limit;
end;
$$;
revoke all on function public.list_pending_document_cleanup(integer) from public,anon,authenticated;
grant execute on function public.list_pending_document_cleanup(integer) to service_role;
