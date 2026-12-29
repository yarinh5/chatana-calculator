-- Run as one transaction locally first, then only on verified Wedding.
-- Three active non-admin profile IDs serve as FK references and SET LOCAL sub only.
-- Tests reservations and policy helpers. No files, Storage writes or simulated ready rows.
begin;
set local lock_timeout = '1s';
set local statement_timeout = '10s';

do $test$
declare
  actors uuid[];
  eid uuid := gen_random_uuid();
  label text := 'qa-wedding-165-' || eid;
  first_id uuid := gen_random_uuid();
  linked_id uuid := gen_random_uuid();
  first_path text := eid::text || '/' || first_id;
  linked_path text := eid::text || '/' || linked_id;
  manager uuid;
  supplier uuid;
  cost uuid;
  payment uuid;
  item record;
begin
  select array(select p.id from public.profiles p where p.is_active
    and not exists(select from public.user_roles r where r.user_id=p.id and r.role='admin')
    order by p.id limit 3) into actors;
  if cardinality(actors) <> 3 then raise exception 'Three non-admin test actors required'; end if;
  if exists(select from private.document_cleanup_jobs where object_path in (first_path, linked_path))
     or exists(select from storage.objects where bucket_id='wedding-documents'
               and name in (first_path, linked_path)) then
    raise exception 'Fixture requires unused paths';
  end if;

  begin
    insert into public.events(id, owner_id, event_name) values(eid, actors[1], label);
    insert into public.subscriptions(event_id) values(eid);
    insert into public.event_members(event_id, user_id, role, invited_by)
      values(eid, actors[2], 'event_manager', actors[1]) returning id into manager;

    set local role authenticated;
    perform set_config('request.jwt.claim.sub', actors[1]::text, true);
    if current_user <> 'authenticated' or auth.uid() is distinct from actors[1]
       or private.subscription_status(eid) is distinct from 'trial_active'
       or exists(select from public.list_event_documents(eid))
       or private.document_object_uploadable(first_path) is distinct from false then
      raise exception 'Expected a new empty Trial workspace';
    end if;

    -- The same request after a lost response must return its original reservation.
    for i in 1..2 loop
      select * into strict item from public.begin_event_document_upload(
        eid, first_id, label, 'contract', null, 'qa.pdf', 64, 'application/pdf', null, null, null);
      if item.id is distinct from first_id or item.object_path is distinct from first_path
         or item.state is distinct from 'pending' then raise exception 'Incorrect reservation'; end if;
    end loop;
    begin
      perform public.begin_event_document_upload(eid, first_id, label || ' changed',
        'contract', null, 'qa.pdf', 64, 'application/pdf', null, null, null);
      raise exception 'Conflicting reservation accepted';
    exception when unique_violation then
      if sqlerrm <> 'DOCUMENT_ID_CONFLICT' then raise; end if;
    end;
    if private.document_object_uploadable(first_path) is distinct from true
       or private.document_object_readable(first_path) is distinct from false
       or private.document_object_deletable(first_path) is distinct from false
       or public.finalize_event_document_upload(eid, first_id) is distinct from false then
      raise exception 'Unexpected permissions or completion without a file';
    end if;
    select * into strict item from public.list_event_documents(eid);
    if item.title is distinct from label or item.can_finalize is distinct from true
       or item.state is distinct from 'pending' then raise exception 'Changed pending metadata'; end if;

    insert into public.vendors(event_id, business_name, category) values(eid, label, 'QA')
      returning id into supplier;
    insert into public.expenses(event_id, name, category, price, vendor_id)
      values(eid, label, 'QA', 300, supplier) returning id into cost;
    begin
      perform public.begin_event_document_upload(eid, linked_id, label, 'receipt', null,
        'qa.pdf', 64, 'application/pdf', supplier, cost, gen_random_uuid());
      raise exception 'Trial accepted payment link';
    exception when insufficient_privilege then
      if sqlerrm <> 'DOCUMENT_PAYMENT_LINK_FORBIDDEN' then raise; end if;
    end;
    reset role;
    update public.subscriptions set plan='premium', premium_started_at=now(),
      premium_expires_at=now()+interval '1 month' where event_id=eid;
    set local role authenticated;
    perform set_config('request.jwt.claim.sub', actors[1]::text, true);
    insert into public.expense_payments(expense_id, amount) values(cost, 100) returning id into payment;
    perform public.begin_event_document_upload(eid, linked_id, label, 'receipt', null,
      'qa.pdf', 64, 'application/pdf', supplier, cost, payment);
    select * into strict item from public.list_event_documents(eid) where id=linked_id;
    if item.vendor_id is distinct from supplier or item.expense_id is distinct from cost
       or item.payment_id is distinct from payment or item.object_path is distinct from linked_path
       or private.document_object_uploadable(linked_path) is distinct from true then
      raise exception 'Premium document links or owner access missing';
    end if;
    select * into strict item from public.begin_event_document_delete(eid, first_id);
    if item.object_path is distinct from first_path
       or private.document_object_uploadable(first_path) is distinct from false
       or private.document_object_readable(first_path) is distinct from true
       or private.document_object_deletable(first_path) is distinct from true then
      raise exception 'Invalid deletion permissions';
    end if;

    -- The event manager sees both unfinished rows, with financial links masked.
    perform set_config('request.jwt.claim.sub', actors[2]::text, true);
    select * into strict item from public.list_event_documents(eid) where id=linked_id;
    if item.state is distinct from 'pending' or item.vendor_id is distinct from supplier
       or item.expense_id is not null or item.payment_id is not null
       or item.can_finalize is distinct from false
       or private.document_object_uploadable(linked_path) is distinct from false
       or not exists(select from public.list_event_documents(eid) where id=first_id and state='deleting') then
      raise exception 'Incorrect manager access';
    end if;
    begin
      perform public.finalize_event_document_upload(eid, linked_id);
      raise exception 'Manager allowed to finalize another creator upload';
    exception when insufficient_privilege then
      if sqlerrm <> 'DOCUMENT_CREATOR_REQUIRED' then raise; end if;
    end;

    -- Demote only the fixture membership. A viewer may list, an outsider may not.
    perform set_config('request.jwt.claim.sub', actors[1]::text, true);
    if public.update_event_member_role(manager, 'viewer') is distinct from true then
      raise exception 'Document viewer demotion failed';
    end if;
    for i in 2..3 loop
      perform set_config('request.jwt.claim.sub', actors[i]::text, true);
      if i=2 then
        if exists(select from public.list_event_documents(eid)) then
          raise exception 'Viewer saw pending or deleting metadata';
        end if;
      else
        begin
          perform public.list_event_documents(eid);
          raise exception 'Outsider listed documents';
        exception when insufficient_privilege then
          if sqlerrm <> 'DOCUMENT_VIEW_FORBIDDEN' then raise; end if;
        end;
      end if;
      if private.document_object_readable(first_path) is distinct from false
         or private.document_object_deletable(first_path) is distinct from false
         or private.document_object_uploadable(linked_path) is distinct from false
         or private.document_object_readable(linked_path) is distinct from false then
        raise exception 'Unexpected document path access';
      end if;
      begin
        perform public.begin_event_document_delete(eid, linked_id);
        raise exception 'Unauthorized document deletion';
      exception when insufficient_privilege then
        if sqlerrm <> 'DOCUMENT_EDIT_FORBIDDEN' then raise; end if;
      end;
    end loop;

    perform set_config('request.jwt.claim.sub', actors[1]::text, true);
    if public.finalize_event_document_delete(eid, first_id) is distinct from true then
      raise exception 'Empty reservation removal failed';
    end if;
    reset role;
    if exists(select from private.document_cleanup_jobs where object_path=first_path)
       or (select count(*) from private.document_path_registry where object_path_hash in
          (extensions.digest(first_path,'sha256'), extensions.digest(linked_path,'sha256'))) <> 2 then
      raise exception 'Deleted reservation left a cleanup job or lost a path digest';
    end if;

    update public.subscriptions set premium_started_at=now()-interval '2 months',
      premium_expires_at=now()-interval '1 day' where event_id=eid;
    set local role authenticated;
    perform set_config('request.jwt.claim.sub', actors[1]::text, true);
    select * into strict item from public.list_event_documents(eid);
    if item.id is distinct from linked_id or item.state is distinct from 'pending'
       or item.expense_id is distinct from cost or item.payment_id is not null
       or private.document_object_uploadable(linked_path) is distinct from false then
      raise exception 'Incorrect access after expiry';
    end if;
    begin
      perform public.begin_event_document_upload(eid, gen_random_uuid(), label, 'quote', null,
        'qa.pdf', 64, 'application/pdf', null, null, null);
      raise exception 'Expired owner reserved a new upload';
    exception when insufficient_privilege then
      if sqlerrm <> 'DOCUMENT_EDIT_FORBIDDEN' then raise; end if;
    end;
    begin
      perform public.begin_event_document_delete(eid, linked_id);
      raise exception 'Expired owner started deleting a document';
    exception when insufficient_privilege then
      if sqlerrm <> 'DOCUMENT_EDIT_FORBIDDEN' then raise; end if;
    end;
    reset role;
    if (select payment_id from public.event_documents where id=linked_id and event_id=eid)
       is distinct from payment then raise exception 'Masking changed the payment link'; end if;

    raise exception 'Discard all QA changes' using errcode='Z0165';
  exception when sqlstate 'Z0165' then
    if sqlerrm <> 'Discard all QA changes' then raise; end if;
  end;

  if exists(select from public.events where id=eid)
     or exists(select from public.event_members where event_id=eid)
     or exists(select from public.workspace_permission_events where event_id=eid)
     or exists(select from public.subscriptions where event_id=eid)
     or exists(select from public.vendors where event_id=eid)
     or exists(select from public.expenses where event_id=eid)
     or exists(select from public.expense_payments where expense_id=cost)
     or exists(select from public.event_documents where event_id=eid)
     or exists(select from private.document_cleanup_jobs where object_path in (first_path, linked_path))
     or exists(select from private.document_path_registry where object_path_hash in
          (extensions.digest(first_path,'sha256'), extensions.digest(linked_path,'sha256')))
    then raise exception 'Unexpected document fixture rows after subtransaction'; end if;
  perform set_config('qa.documents_result','verified',true);
end
$test$;

select current_setting('qa.documents_result') as documents_qa;
rollback;
