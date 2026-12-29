-- Only for an empty, isolated local Supabase stack. No Storage API calls or persistent changes.
-- Run with ON_ERROR_STOP after applying all migrations. The outbox worker is service-only.
begin;
do $check$
declare
  owner_id_value uuid:=gen_random_uuid();
  uploader uuid:=gen_random_uuid();
  eid uuid;
  layout uuid:=gen_random_uuid();
  a uuid:=gen_random_uuid();
  b uuid:=gen_random_uuid();
  c uuid:=gen_random_uuid();
  item uuid;
  prefix text;
begin
  if exists(select 1 from auth.users) or exists(select 1 from public.events) or exists(select 1 from storage.objects) then
    raise exception 'REQUIRES_EMPTY_LOCAL_QA';
  end if;
  insert into auth.users (id,email) values(owner_id_value,owner_id_value::text||'@example.test'),(uploader,uploader::text||'@example.test');
  select id into strict eid from public.events where owner_id=owner_id_value;
  prefix:=eid::text||'/seating/';
  insert into public.seating_layouts(id,event_id,name) values(layout,eid,'fixture');
  foreach item in array array[a,b,c] loop
    insert into private.seating_background_files(event_id,image_id,object_path,created_by,published,unlinked_at)
      values(eid,item,prefix||item::text,uploader,item<>b,case when item=a then null when item=b then now()-interval '25 hours' else now()-interval '23 hours' end);
  end loop;
  insert into private.seating_background_links(event_id,layout_id,image_id,fit,scale,opacity) values(eid,layout,a,'contain',1,1);
  delete from auth.users where id=uploader;
  if (select count(*) from private.seating_background_files where event_id=eid and created_by is null)<>3 then raise exception 'creator deletion';end if;
  perform * from public.list_pending_document_cleanup(100);
  if not exists(select 1 from private.document_cleanup_jobs where object_path=prefix||b::text) then raise exception 'abandoned object not queued';end if;
  if (select count(*) from private.seating_background_files where event_id=eid)<>2 then raise exception 'grace period or linked image lost';end if;
  update private.seating_background_files set unlinked_at=now()-interval '25 hours' where event_id=eid and image_id=c;
  perform * from public.list_pending_document_cleanup(100);
  if not exists(select 1 from private.document_cleanup_jobs where object_path=prefix||c::text) or not exists(select 1 from private.seating_background_links where layout_id=layout) then raise exception 'age test failed';end if;
end;
$check$;
rollback;
