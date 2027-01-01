-- One transaction, in isolated QA first and then only on verified Wedding.
-- Use three existing non-admin IDs as transient FK references. Only a new
-- event is exercised. No Auth changes, RSVP links or outbound messages.
begin;
set local lock_timeout = '1s';
set local statement_timeout = '10s';

do $qa$
declare
  actors uuid[];
  eid uuid := gen_random_uuid();
  pending_id uuid := gen_random_uuid();
  replied_id uuid := gen_random_uuid();
  ack record;
  observed record;
  expected jsonb;
begin
  select array(select p.id from public.profiles p where p.is_active
    and not exists(select from public.user_roles r where r.user_id=p.id and r.role='admin')
    order by p.id limit 3) into actors;
  if cardinality(actors) <> 3 then raise exception 'Three active non-admin profiles required'; end if;

  if has_function_privilege('anon','public.mark_guest_rsvp_contact(uuid,text)','execute')
    then raise exception 'Unexpected anonymous contact permission'; end if;

  begin
    insert into public.events(id,owner_id,event_name) values(eid,actors[1],'qa-rsvp-marks-313-'||eid);
    insert into public.subscriptions(event_id) values(eid);
    insert into public.event_members(event_id,user_id,role,invited_by)
      values(eid,actors[2],'guest_manager',actors[1]);
    insert into public.guests(id,event_id,full_name,group_size)
      values(pending_id,eid,'QA pending',2),(replied_id,eid,'QA replied',4);
    -- Historical times must differ from now(), which is fixed throughout the transaction.
    insert into public.guest_rsvps(guest_id,status,confirmed_count,note,dietary_notes,
      sent_at,responded_at,last_contact_at,last_reminder_at)
      values(replied_id,'partially_confirmed',2,'QA arrival','QA meal',
        now()-interval '5 days',now()-interval '1 day',now()-interval '2 days',now()-interval '3 days');
    expected := jsonb_build_object('status','partially_confirmed','confirmed_count',2,
      'note','QA arrival','dietary_notes','QA meal','sent_at',now()-interval '5 days',
      'responded_at',now()-interval '1 day','last_contact_at',now(),'last_reminder_at',now());

    set local role authenticated;
    perform set_config('request.jwt.claim.sub',actors[3]::text,true);
    if current_user <> 'authenticated' or auth.uid() is distinct from actors[3]
      then raise exception 'Missing outsider context'; end if;
    begin
      perform public.mark_guest_rsvp_contact(replied_id,'reminder');
      raise exception 'Nonmember reminder allowed';
    exception when raise_exception then
      if sqlerrm <> 'ACCESS_DENIED' then raise; end if;
    end;
    reset role;
    insert into public.event_members(event_id,user_id,role,invited_by)
      values(eid,actors[3],'viewer',actors[1]);

    set local role authenticated;
    perform set_config('request.jwt.claim.sub',actors[1]::text,true);
    select * into strict ack from public.mark_guest_rsvp_contact(pending_id,'contact');
    if ack.guest_id is distinct from pending_id or ack.last_contact_at is distinct from now()
       or ack.last_reminder_at is not null then raise exception 'Invalid first contact receipt'; end if;

    perform set_config('request.jwt.claim.sub',actors[2]::text,true);
    select * into strict observed from public.list_workspace_rsvps_with_link_id(eid) where guest_id=pending_id;
    if observed.status is distinct from 'awaiting_response' or observed.sent_at is distinct from now()
       or observed.last_contact_at is distinct from ack.last_contact_at or observed.last_reminder_at is not null
       or observed.responded_at is not null or observed.confirmed_count is not null
      then raise exception 'First contact not visible to manager or invented reply'; end if;
    select * into strict ack from public.mark_guest_rsvp_contact(replied_id,'reminder');
    if ack.guest_id is distinct from replied_id or ack.last_contact_at is distinct from now()
       or ack.last_reminder_at is distinct from now() then raise exception 'Invalid reminder receipt'; end if;

    perform set_config('request.jwt.claim.sub',actors[3]::text,true);
    select * into strict observed from public.list_workspace_rsvps_with_link_id(eid) where guest_id=replied_id;
    if (to_jsonb(observed) @> expected) is not true then raise exception 'Viewer saw changed reply or stale times'; end if;
    begin
      perform public.mark_guest_rsvp_contact(pending_id,'reminder');
      raise exception 'Read-only viewer reminder allowed';
    exception when raise_exception then
      if sqlerrm <> 'ACCESS_DENIED' then raise; end if;
    end;
    reset role;

    update public.subscriptions set trial_started_at=now()-interval '22 days',
      trial_expires_at=now()-interval '1 day' where event_id=eid;
    set local role authenticated;
    perform set_config('request.jwt.claim.sub',actors[1]::text,true);
    begin
      perform public.mark_guest_rsvp_contact(pending_id,'reminder');
      raise exception 'Expired trial reminder allowed';
    exception when raise_exception then
      if sqlerrm <> 'RSVP_READ_ONLY' then raise; end if;
    end;
    select * into strict observed from public.list_workspace_rsvps_with_link_id(eid) where guest_id=replied_id;
    if (to_jsonb(observed) @> expected) is not true then raise exception 'Expired owner lost reply'; end if;
    reset role;

    if (select count(*) from public.guest_rsvp_events where event_id=eid) <> 2
       or not exists(select from public.guest_rsvp_events where event_id=eid and guest_id=pending_id
         and action='contact_marked' and actor_id=actors[1] and new_status='awaiting_response')
       or not exists(select from public.guest_rsvp_events where event_id=eid and guest_id=replied_id
         and action='reminder_marked' and actor_id=actors[2] and previous_confirmed_count=2
         and new_confirmed_count=2 and details='{}'::jsonb)
       or exists(select from public.guest_rsvps where guest_id=pending_id and last_reminder_at is not null)
      then raise exception 'Unexpected contact history'; end if;

    raise exception 'Discard QA fixture' using errcode='Z0313';
  exception when sqlstate 'Z0313' then
    if sqlerrm <> 'Discard QA fixture' then raise; end if;
  end;
  if exists(select from public.events where id=eid)
     or exists(select from public.event_members where event_id=eid)
     or exists(select from public.subscriptions where event_id=eid)
     or exists(select from public.guests where event_id=eid)
     or exists(select from public.guest_rsvps where guest_id in (pending_id,replied_id))
     or exists(select from public.guest_rsvp_events where event_id=eid)
    then raise exception 'Fixture cleanup failed'; end if;
  perform set_config('qa.rsvp_contact_marks','verified',true);
end
$qa$;
select current_setting('qa.rsvp_contact_marks') as rsvp_contact_marks;
rollback;
