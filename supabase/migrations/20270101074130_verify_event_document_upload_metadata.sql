-- Verify the private Storage object's recorded size and media type before publication.
-- This does not inspect the contents or modify the Storage schema.
create or replace function public.finalize_event_document_upload(_event_id uuid, _document_id uuid)
returns boolean
language plpgsql security definer
set search_path = pg_catalog
as $$
declare
  v_doc public.event_documents%rowtype;
  v_metadata jsonb;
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
  select o.metadata into v_metadata from storage.objects o
  where o.bucket_id = 'wedding-documents' and o.name = v_doc.object_path;
  if not found then return false; end if;
  if (v_metadata->>'size') is distinct from v_doc.file_size::text
     or lower(btrim(split_part(v_metadata->>'mimetype', ';', 1))) is distinct from v_doc.mime_type then
    raise exception 'DOCUMENT_FILE_MISMATCH' using errcode = '22023';
  end if;
  update public.event_documents d set state = 'ready' where d.id = _document_id;
  return true;
end;
$$;
