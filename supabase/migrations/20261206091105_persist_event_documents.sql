-- Wedding documents are private. The metadata row reserves a deterministic object path.
-- Blob cleanup cannot be transactional with a database cascade. Retain paths in
-- a private outbox until a trusted worker confirms Storage deletion.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'wedding-documents',
  'wedding-documents',
  false,
  10485760,
  array['application/pdf', 'image/jpeg', 'image/png', 'image/webp']
)
on conflict (id) do nothing;

do $$
begin
  if not exists (
    select 1 from storage.buckets b
    where b.id = 'wedding-documents'
      and b.name = 'wedding-documents'
      and not b.public
      and b.file_size_limit = 10485760
      and b.allowed_mime_types @> array['application/pdf', 'image/jpeg', 'image/png', 'image/webp']
      and cardinality(b.allowed_mime_types) = 4
  ) then
    raise exception 'DOCUMENT_BUCKET_CONFIGURATION_CONFLICT' using errcode = '22023';
  end if;
end;
$$;

create table private.document_cleanup_jobs (
  object_path text primary key,
  queued_at timestamptz not null default now(),
  attempts integer not null default 0
);
revoke all on private.document_cleanup_jobs from public, anon, authenticated;

-- A path is never reused. Retain only its SHA-256 digest after blob cleanup;
-- the plaintext path in the outbox is removed once cleanup succeeds.
create table private.document_path_registry (
  object_path_hash bytea primary key,
  reserved_at timestamptz not null default now()
);
revoke all on private.document_path_registry from public, anon, authenticated;

create table public.event_documents (
  id uuid primary key,
  event_id uuid not null references public.events(id) on delete cascade,
  vendor_id uuid references public.vendors(id) on delete set null,
  expense_id uuid references public.expenses(id) on delete set null,
  payment_id uuid references public.expense_payments(id) on delete set null,
  created_by uuid references public.profiles(id) on delete set null,
  title text not null,
  category text not null,
  note text,
  file_name text not null,
  file_size bigint not null,
  mime_type text not null,
  object_path text not null unique,
  state text not null default 'pending',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint event_documents_title_length check (char_length(btrim(title)) between 1 and 160),
  constraint event_documents_note_length check (note is null or char_length(note) <= 2000),
  constraint event_documents_file_name_length check (char_length(btrim(file_name)) between 1 and 255),
  constraint event_documents_file_size_check check (file_size between 1 and 10485760),
  constraint event_documents_category_check check (
    category in ('contract', 'quote', 'invoice', 'receipt', 'payment_confirmation', 'other')
  ),
  constraint event_documents_mime_check check (
    mime_type in ('application/pdf', 'image/jpeg', 'image/png', 'image/webp')
  ),
  constraint event_documents_state_check check (state in ('pending', 'ready', 'deleting')),
  constraint event_documents_path_check check (object_path = event_id::text || '/' || id::text)
);

create index event_documents_event_id_id_idx on public.event_documents (event_id, id);
create index event_documents_vendor_id_idx on public.event_documents (vendor_id);
create index event_documents_expense_id_idx on public.event_documents (expense_id);
create index event_documents_payment_id_idx on public.event_documents (payment_id);
create index event_documents_created_by_idx on public.event_documents (created_by);
create trigger event_documents_updated_at before update on public.event_documents
for each row execute function public.update_updated_at_column();

create or replace function private.queue_document_blob_cleanup()
returns trigger
language plpgsql security definer
set search_path = pg_catalog, public, private
as $$
begin
  insert into private.document_cleanup_jobs (object_path)
  values (old.object_path) on conflict do nothing;
  return old;
end;
$$;
revoke all on function private.queue_document_blob_cleanup() from public, anon, authenticated;
create trigger event_documents_queue_blob_cleanup
after delete on public.event_documents for each row
execute function private.queue_document_blob_cleanup();

alter table public.event_documents enable row level security;
revoke all on public.event_documents from public, anon, authenticated;
grant select, insert, update, delete on public.event_documents to service_role;

create or replace function private.document_object_readable(_path text)
returns boolean
language sql stable security definer
set search_path = pg_catalog, public
as $$
  select exists (
    select 1 from public.event_documents d
    -- Storage delete needs to see the object after begin_delete marks it deleting.
    where d.object_path = _path
      and (
        (d.state = 'ready' and private.has_event_capability(d.event_id, 'documents_view'))
        or (d.state = 'deleting' and private.has_event_capability(d.event_id, 'documents_edit'))
      )
  )
$$;

create or replace function private.document_object_uploadable(_path text)
returns boolean
language sql stable security definer
set search_path = pg_catalog, public
as $$
  select exists (
    select 1 from public.event_documents d
    where d.object_path = _path and d.state = 'pending'
      and d.created_by = (select auth.uid())
      and private.has_event_capability(d.event_id, 'documents_edit')
      and private.can_edit_event(d.event_id)
  )
$$;

create or replace function private.document_object_deletable(_path text)
returns boolean
language sql stable security definer
set search_path = pg_catalog, public
as $$
  select exists (
    select 1 from public.event_documents d
    where d.object_path = _path and d.state = 'deleting'
      and private.has_event_capability(d.event_id, 'documents_edit')
  )
$$;

revoke all on function private.document_object_readable(text) from public, anon;
revoke all on function private.document_object_uploadable(text) from public, anon;
revoke all on function private.document_object_deletable(text) from public, anon;
grant execute on function private.document_object_readable(text) to authenticated, service_role;
grant execute on function private.document_object_uploadable(text) to authenticated, service_role;
grant execute on function private.document_object_deletable(text) to authenticated, service_role;

create policy "wedding_documents_read" on storage.objects for select to authenticated
using (bucket_id = 'wedding-documents' and private.document_object_readable(name));
create policy "wedding_documents_upload" on storage.objects for insert to authenticated
with check (bucket_id = 'wedding-documents' and private.document_object_uploadable(name));
create policy "wedding_documents_delete" on storage.objects for delete to authenticated
using (bucket_id = 'wedding-documents' and private.document_object_deletable(name));

create or replace function public.list_event_documents(_event_id uuid)
returns table (
  id uuid, event_id uuid, vendor_id uuid, expense_id uuid, payment_id uuid,
  title text, category text, note text, file_name text, file_size bigint,
  mime_type text, object_path text, state text, created_at timestamptz,
  can_finalize boolean
)
language plpgsql stable security definer
set search_path = pg_catalog, public
as $$
declare
  v_can_edit boolean;
  v_can_vendor boolean;
  v_can_expense boolean;
  v_can_payment boolean;
begin
  if (select auth.uid()) is null or not private.has_event_capability(_event_id, 'documents_view') then
    raise exception 'DOCUMENT_VIEW_FORBIDDEN' using errcode = '42501';
  end if;
  v_can_edit := private.has_event_capability(_event_id, 'documents_edit');
  v_can_vendor := private.has_event_capability(_event_id, 'vendors_view');
  v_can_expense := private.has_event_capability(_event_id, 'expenses_view');
  v_can_payment := private.has_event_capability(_event_id, 'payments_view')
                   and private.is_premium_event(_event_id);

  return query
  select d.id, d.event_id,
         case when v_can_vendor then d.vendor_id else null::uuid end,
         case when v_can_expense then d.expense_id else null::uuid end,
         case when v_can_payment then d.payment_id else null::uuid end,
         d.title, d.category, d.note, d.file_name, d.file_size,
         d.mime_type, d.object_path, d.state, d.created_at,
         (d.state = 'pending' and d.created_by = (select auth.uid()))
  from public.event_documents d
  where d.event_id = _event_id and (d.state = 'ready' or v_can_edit)
  order by d.id;
end;
$$;

create or replace function public.begin_event_document_upload(
  _event_id uuid, _document_id uuid, _title text, _category text, _note text,
  _file_name text, _file_size bigint, _mime_type text,
  _vendor_id uuid, _expense_id uuid, _payment_id uuid
)
returns table (id uuid, object_path text, state text)
language plpgsql security definer
set search_path = pg_catalog, public
as $$
declare
  v_existing public.event_documents%rowtype;
  v_path text;
begin
  if (select auth.uid()) is null
     or not private.has_event_capability(_event_id, 'documents_edit')
     or not private.can_edit_event(_event_id) then
    raise exception 'DOCUMENT_EDIT_FORBIDDEN' using errcode = '42501';
  end if;
  if _document_id is null then
    raise exception 'DOCUMENT_ID_REQUIRED' using errcode = '22023';
  end if;
  if _vendor_id is not null and not private.has_event_capability(_event_id, 'vendors_view') then
    raise exception 'DOCUMENT_VENDOR_LINK_FORBIDDEN' using errcode = '42501';
  end if;
  if _expense_id is not null and not private.has_event_capability(_event_id, 'expenses_view') then
    raise exception 'DOCUMENT_EXPENSE_LINK_FORBIDDEN' using errcode = '42501';
  end if;
  if _payment_id is not null and (
    _expense_id is null
    or not private.has_event_capability(_event_id, 'payments_view')
    or not private.is_premium_event(_event_id)
  ) then
    raise exception 'DOCUMENT_PAYMENT_LINK_FORBIDDEN' using errcode = '42501';
  end if;
  if _vendor_id is not null and not exists (
    select 1 from public.vendors v where v.id = _vendor_id and v.event_id = _event_id
  ) then
    raise exception 'DOCUMENT_VENDOR_OUTSIDE_EVENT' using errcode = '22023';
  end if;
  if _expense_id is not null and not exists (
    select 1 from public.expenses e where e.id = _expense_id and e.event_id = _event_id
  ) then
    raise exception 'DOCUMENT_EXPENSE_OUTSIDE_EVENT' using errcode = '22023';
  end if;
  if _payment_id is not null and not exists (
    select 1 from public.expense_payments p
    where p.id = _payment_id and p.expense_id = _expense_id
  ) then
    raise exception 'DOCUMENT_PAYMENT_OUTSIDE_EXPENSE' using errcode = '22023';
  end if;
  v_path := _event_id::text || '/' || _document_id::text;
  select d.* into v_existing from public.event_documents d where d.id = _document_id for update;
  if found then
    if v_existing.event_id <> _event_id
       or v_existing.created_by is distinct from (select auth.uid())
       or v_existing.title is distinct from btrim(_title)
       or v_existing.category is distinct from _category
       or v_existing.note is distinct from nullif(btrim(_note), '')
       or v_existing.file_name is distinct from btrim(_file_name)
       or v_existing.file_size is distinct from _file_size
       or v_existing.mime_type is distinct from _mime_type
       or v_existing.vendor_id is distinct from _vendor_id
       or v_existing.expense_id is distinct from _expense_id
       or v_existing.payment_id is distinct from _payment_id
       or v_existing.state = 'deleting' then
      raise exception 'DOCUMENT_ID_CONFLICT' using errcode = '23505';
    end if;
  else
    insert into private.document_path_registry (object_path_hash)
    values (extensions.digest(v_path, 'sha256'));
    insert into public.event_documents (
      id, event_id, vendor_id, expense_id, payment_id, created_by,
      title, category, note, file_name, file_size, mime_type, object_path
    ) values (
      _document_id, _event_id, _vendor_id, _expense_id, _payment_id, (select auth.uid()),
      btrim(_title), _category, nullif(btrim(_note), ''), btrim(_file_name),
      _file_size, _mime_type, v_path
    );
  end if;
  return query select d.id, d.object_path, d.state
    from public.event_documents d where d.id = _document_id;
end;
$$;

create or replace function public.finalize_event_document_upload(_event_id uuid, _document_id uuid)
returns boolean
language plpgsql security definer
set search_path = pg_catalog, public, storage
as $$
declare
  v_doc public.event_documents%rowtype;
begin
  if (select auth.uid()) is null
     or not private.has_event_capability(_event_id, 'documents_edit') then
    raise exception 'DOCUMENT_EDIT_FORBIDDEN' using errcode = '42501';
  end if;
  select d.* into v_doc from public.event_documents d
  where d.id = _document_id and d.event_id = _event_id for update;
  if not found then return false; end if;
  if v_doc.created_by is distinct from (select auth.uid()) then
    raise exception 'DOCUMENT_CREATOR_REQUIRED' using errcode = '42501';
  end if;
  if v_doc.state = 'ready' then return true; end if;
  if v_doc.state <> 'pending' then return false; end if;
  if not exists (
    select 1 from storage.objects o
    where o.bucket_id = 'wedding-documents' and o.name = v_doc.object_path
  ) then return false; end if;
  update public.event_documents d set state = 'ready' where d.id = _document_id;
  return true;
end;
$$;

create or replace function public.begin_event_document_delete(_event_id uuid, _document_id uuid)
returns table (id uuid, object_path text)
language plpgsql security definer
set search_path = pg_catalog, public
as $$
declare
  v_doc public.event_documents%rowtype;
begin
  if (select auth.uid()) is null
     or not private.has_event_capability(_event_id, 'documents_edit')
     or not private.can_edit_event(_event_id) then
    raise exception 'DOCUMENT_EDIT_FORBIDDEN' using errcode = '42501';
  end if;
  select d.* into v_doc from public.event_documents d
  where d.id = _document_id and d.event_id = _event_id for update;
  if not found then return; end if;
  if v_doc.state <> 'deleting' then
    update public.event_documents d set state = 'deleting' where d.id = _document_id;
  end if;
  return query select v_doc.id, v_doc.object_path;
end;
$$;

create or replace function public.finalize_event_document_delete(_event_id uuid, _document_id uuid)
returns boolean
language plpgsql security definer
set search_path = pg_catalog, public, storage
as $$
declare
  v_doc public.event_documents%rowtype;
begin
  if (select auth.uid()) is null
     or not private.has_event_capability(_event_id, 'documents_edit') then
    raise exception 'DOCUMENT_EDIT_FORBIDDEN' using errcode = '42501';
  end if;
  select d.* into v_doc from public.event_documents d
  where d.id = _document_id and d.event_id = _event_id for update;
  if not found then return true; end if;
  if v_doc.state <> 'deleting' then return false; end if;
  if exists (
    select 1 from storage.objects o
    where o.bucket_id = 'wedding-documents' and o.name = v_doc.object_path
  ) then return false; end if;
  delete from public.event_documents d where d.id = _document_id;
  -- The Storage row was already removed; only the hashed path registry remains.
  delete from private.document_cleanup_jobs j where j.object_path = v_doc.object_path;
  return true;
end;
$$;

create or replace function public.list_pending_document_cleanup(_limit integer default 100)
returns table (object_path text)
language sql security definer
set search_path = pg_catalog, private
as $$
  select j.object_path from private.document_cleanup_jobs j
  order by j.queued_at, j.object_path
  limit greatest(1, least(coalesce(_limit, 100), 100))
$$;

create or replace function public.complete_document_cleanup(_object_path text)
returns boolean
language plpgsql security definer
set search_path = pg_catalog, private, storage
as $$
begin
  if exists (
    select 1 from storage.objects o
    where o.bucket_id = 'wedding-documents' and o.name = _object_path
  ) then return false; end if;
  delete from private.document_cleanup_jobs j where j.object_path = _object_path;
  return true;
end;
$$;

create or replace function public.record_document_cleanup_failure(_object_path text)
returns void
language plpgsql security definer
set search_path = pg_catalog, private
as $$
begin
  update private.document_cleanup_jobs j
  set attempts = attempts + 1
  where j.object_path = _object_path;
end;
$$;

revoke all on function public.list_event_documents(uuid) from public, anon, authenticated;
revoke all on function public.begin_event_document_upload(uuid, uuid, text, text, text, text, bigint, text, uuid, uuid, uuid)
  from public, anon, authenticated;
revoke all on function public.finalize_event_document_upload(uuid, uuid)
  from public, anon, authenticated;
revoke all on function public.begin_event_document_delete(uuid, uuid)
  from public, anon, authenticated;
revoke all on function public.finalize_event_document_delete(uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.list_event_documents(uuid) to authenticated, service_role;
grant execute on function public.begin_event_document_upload(uuid, uuid, text, text, text, text, bigint, text, uuid, uuid, uuid)
  to authenticated, service_role;
grant execute on function public.finalize_event_document_upload(uuid, uuid)
  to authenticated, service_role;
grant execute on function public.begin_event_document_delete(uuid, uuid)
  to authenticated, service_role;
grant execute on function public.finalize_event_document_delete(uuid, uuid)
  to authenticated, service_role;
revoke all on function public.list_pending_document_cleanup(integer)
  from public, anon, authenticated;
revoke all on function public.complete_document_cleanup(text)
  from public, anon, authenticated;
revoke all on function public.record_document_cleanup_failure(text)
  from public, anon, authenticated;
grant execute on function public.list_pending_document_cleanup(integer) to service_role;
grant execute on function public.complete_document_cleanup(text) to service_role;
grant execute on function public.record_document_cleanup_failure(text) to service_role;
