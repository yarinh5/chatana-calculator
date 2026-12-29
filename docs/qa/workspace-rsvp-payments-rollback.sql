-- Run as a single transaction, first in isolated QA, then only on verified Wedding.
-- Requires three active non-admin profiles. Their IDs are transient FK references only.
-- No existing event, profile, auth user, role, or subscription is edited.
-- No emails, messages, tokens, profile IDs or guest details in the result.
begin;
set local lock_timeout = '1s';
set local statement_timeout = '10s';

do $test$
declare
  actors uuid[];
  eid uuid := gen_random_uuid();
  fixture text := 'qa-wedding-128-' || eid;
  collaborator uuid;
  gid uuid;
  guest_member uuid;
  supplier uuid;
  cost uuid;
  additional_cost uuid;
  payment uuid;
  link text;
  answer record;
  draft jsonb := '{"selectionKind":"awaiting_only","category":"","side":"משותף","manualGuestIds":[],"senderSource":"couple","template":"שלום $שם_פרטי $קישור"}';
begin
  select array(select p.id from public.profiles p where p.is_active
    and not exists (select from public.user_roles r where r.user_id=p.id and r.role='admin')
    order by p.id limit 3) into actors;
  if cardinality(actors) <> 3 then raise exception 'Three non-admin test actors required'; end if;

  -- Roll back this block even if a client fails to include the outer rollback.
  begin
    insert into public.events(id, owner_id, event_name) values(eid, actors[1], fixture);
    insert into public.guest_settings(event_id) values(eid);
    insert into public.subscriptions(event_id) values(eid);
    insert into public.event_members(event_id, user_id, role, invited_by)
      values(eid, actors[2], 'guest_manager', actors[1]) returning id into collaborator;

    set local role authenticated;
    perform set_config('request.jwt.claim.sub',actors[1]::text,true);
    if current_user <> 'authenticated' or auth.uid() is distinct from actors[1] then
      raise exception 'Owner context missing';
    end if;
    select id into strict gid from public.create_workspace_guest(
      _event_id => eid, _full_name => fixture, _group_size => 3);
    select * into strict answer from public.update_workspace_guest_gift(
      _guest_id => gid, _gift_amount => 150, _payment_method => 'מזומן');
    if answer.gift_amount is distinct from 150 then raise exception 'Trial gift write failed'; end if;
    begin
      perform public.update_workspace_guest_attendance(gid,true,1);
      raise exception 'Trial allowed attendance';
    exception when raise_exception then
      if sqlerrm <> 'PREMIUM_REQUIRED_ATTENDANCE' then raise; end if;
    end;

    insert into public.vendors(event_id,business_name,category,is_required)
      values (eid,fixture,'QA',true) returning id into supplier;
    insert into public.expenses(event_id,name,category,price,vendor_id)
      values (eid,fixture,'QA',1200,supplier) returning id into cost;
    begin
      update public.expenses set requires_deposit=true where id=cost;
      raise exception 'Trial allowed deposit';
    exception when raise_exception then
      if sqlerrm not like 'PREMIUM_REQUIRED_PAYMENTS:%' then raise; end if;
    end;
    begin
      insert into public.expense_payments(expense_id,amount) values (cost,100);
      raise exception 'Trial allowed payment';
    exception when insufficient_privilege then null;
    end;
    for i in 2..5 loop
      insert into public.expenses(event_id,name,category) values(eid,fixture||i,'QA');
    end loop;
    begin
      insert into public.expenses(event_id,name,category) values(eid,fixture||6,'QA');
      raise exception 'Trial allowed sixth expense';
    exception when raise_exception then
      if sqlerrm not like 'TRIAL_EXPENSE_LIMIT:%' then raise; end if;
    end;

    -- A guest manager can edit guests and RSVP without access to finances.
    perform set_config('request.jwt.claim.sub',actors[2]::text,true);
    select * into strict answer from public.list_workspace_guests(eid) where id=gid;
    if answer.gift_amount is not null or answer.can_view_gifts is distinct from false
       or exists(select from public.expenses where id=cost)
       or exists(select from public.vendors where id=supplier) then
      raise exception 'Unexpected guest manager financial access';
    end if;
    insert into public.guest_members(guest_id,full_name) values(gid,fixture) returning id into guest_member;
    update public.guest_members set age_group='adult' where id=guest_member;
    if not found then raise exception 'Member edit missing'; end if;
    perform public.set_workspace_rsvp_settings(eid,true);
    perform public.save_workspace_rsvp_campaign_draft(eid,null,draft);
    if (select d.draft->>'selectionKind' from public.get_workspace_rsvp_campaign_draft(eid) d)
       is distinct from 'awaiting_only' then raise exception 'Draft filter missing'; end if;
    select token into strict link from public.issue_guest_rsvp_link(gid);
    if link is null then raise exception 'Missing RSVP link'; end if;

    perform set_config('request.jwt.claim.sub','',true);
    set local role anon;
    if auth.uid() is not null then raise exception 'Public context retained user'; end if;
    select * into strict answer from public.submit_public_rsvp(link,2,'QA','QA dietary');
    if answer.status is distinct from 'partially_confirmed' or answer.confirmed_count is distinct from 2 then
      raise exception 'Partial reply missing';
    end if;
    if (select dietary_notes from public.get_public_rsvp(link)) is distinct from 'QA dietary' then
      raise exception 'Enabled prefill missing';
    end if;
    set local role authenticated;
    perform set_config('request.jwt.claim.sub',actors[2]::text,true);
    perform public.set_workspace_rsvp_settings(eid,false);
    perform set_config('request.jwt.claim.sub','',true);
    set local role anon;
    select * into strict answer from public.get_public_rsvp(link);
    if answer.dietary_notes is not null or answer.rsvp_collect_dietary is distinct from false
       or answer.note is distinct from 'QA' then raise exception 'Disabled dietary note not masked'; end if;
    reset role;
    if (select dietary_notes from public.guest_rsvps where guest_id=gid) is distinct from 'QA dietary'
      then raise exception 'Changing collection removed the existing response'; end if;
    -- Expired Trial retains read access and blocks edits to expenses and changes to the draft.
    update public.subscriptions set trial_started_at=now()-interval '22 days',
      trial_expires_at=now()-interval '1 day' where event_id=eid;
    set local role authenticated;
    perform set_config('request.jwt.claim.sub',actors[1]::text,true);
    if (select count(*) from public.expenses where event_id=eid) <> 5
       or (select version from public.get_workspace_rsvp_campaign_draft(eid)) is distinct from 1
       then raise exception 'Expired trial history missing'; end if;
    update public.expenses set price=2 where id=cost;
    if found then raise exception 'Expired trial expense edited'; end if;
    begin
      perform public.save_workspace_rsvp_campaign_draft(eid,1,draft);
      raise exception 'Expired trial draft editable';
    exception when insufficient_privilege then null;
    end;
    if (select can_submit from public.get_public_rsvp(link)) is distinct from false
      then raise exception 'Expired trial allowed responses'; end if;
    reset role;

    -- Only the temporary subscription is advanced. Real roles and plans stay untouched.
    update public.subscriptions set plan='premium',premium_started_at=now(),
      premium_expires_at=now()+interval '1 month' where event_id=eid;
    set local role authenticated;
    perform set_config('request.jwt.claim.sub',actors[1]::text,true);
    if public.update_event_member_role(collaborator,'viewer') is distinct from true then
      raise exception 'Role change failed';
    end if;
    insert into public.expenses(event_id,name,category) values(eid,fixture||6,'QA') returning id into additional_cost;
    update public.expenses set requires_deposit=true, deposit_percent=25 where id=cost;
    if not found then raise exception 'Premium deposit edit missing'; end if;
    insert into public.expense_payments(expense_id,amount) values(cost,300.15) returning id into payment;
    begin
      update public.expense_payments set expense_id=additional_cost where id=payment;
      raise exception 'Payment reparent allowed';
    exception when raise_exception then
      if sqlerrm <> 'EXPENSE_PAYMENT_EXPENSE_IMMUTABLE' then raise; end if;
    end;
    select * into strict answer from public.update_workspace_guest_attendance(gid,true,1);
    if answer.arrived_count is distinct from 1 or
      (select confirmed_count from public.list_workspace_rsvps(eid) where guest_id=gid) is distinct from 2
      then raise exception 'Attendance and RSVP mismatch'; end if;

    perform set_config('request.jwt.claim.sub',actors[2]::text,true);
    if (select amount from public.expense_payments where id=payment) is distinct from 300.15 then
      raise exception 'Viewer payment missing';
    end if;
    update public.expense_payments set amount=900 where id=payment;
    if found then raise exception 'Viewer edited payment'; end if;
    update public.vendors set is_required=false where id=supplier;
    if found then raise exception 'Viewer edited vendor'; end if;
    begin
      perform public.save_workspace_rsvp_campaign_draft(eid,1,draft);
      raise exception 'Viewer edited draft';
    exception when insufficient_privilege then null;
    end;

    perform set_config('request.jwt.claim.sub',actors[3]::text,true);
    if exists(select from public.events where id=eid)
       or exists(select from public.guest_members where id=guest_member)
       or exists(select from public.vendors where id=supplier)
       or exists(select from public.expenses where id=cost)
       or exists(select from public.expense_payments where id=payment) then
      raise exception 'Nonmember saw workspace data';
    end if;
    begin
      perform public.get_workspace_rsvp_campaign_draft(eid);
      raise exception 'Nonmember read draft';
    exception when insufficient_privilege then null;
    end;

    reset role;
    update public.subscriptions set premium_started_at=now()-interval '2 months',
      premium_expires_at=now()-interval '1 day' where event_id=eid;
    set local role authenticated;
    perform set_config('request.jwt.claim.sub',actors[1]::text,true);
    if (select amount from public.expense_payments where id=payment) is distinct from 300.15
       or not exists(select from public.guest_members where id=guest_member)
       or not exists(select from public.vendors where id=supplier and is_required)
       then raise exception 'Expired history missing'; end if;
    delete from public.expense_payments where id=payment;
    if found then raise exception 'Expired payment deleted'; end if;
    update public.expenses set price=1 where id=cost;
    if found then raise exception 'Expired expense edited'; end if;
    update public.guest_members set full_name='test' where id=guest_member;
    if found then raise exception 'Expired member edited'; end if;
    perform set_config('request.jwt.claim.sub','',true);
    set local role anon;
    if (select can_submit from public.get_public_rsvp(link)) is distinct from false
      then raise exception 'Expired RSVP form was not read-only'; end if;
    begin
      perform public.submit_public_rsvp(link,1);
      raise exception 'Expired public submission succeeded';
    exception when raise_exception then
      if sqlerrm <> 'RSVP_SUBSCRIPTION_EXPIRED' then raise; end if;
    end;
    set local role authenticated;
    perform set_config('request.jwt.claim.sub',actors[1]::text,true);
    if public.revoke_guest_rsvp_link(gid) is distinct from true then raise exception 'Revoke failed'; end if;
    perform set_config('request.jwt.claim.sub','',true);
    set local role anon;
    if exists(select from public.get_public_rsvp(link)) then raise exception 'Revoked link visible'; end if;
    reset role;

    raise exception 'Discard all QA changes' using errcode='Z0128';
  exception when sqlstate 'Z0128' then
    if sqlerrm <> 'Discard all QA changes' then raise; end if;
  end;
  if exists(select from public.events where id=eid)
     or exists(select from public.guests where event_id=eid)
     or exists(select from public.expense_payments where id=payment)
     or exists(select from public.guest_rsvp_links where guest_id=gid)
     or exists(select from public.rsvp_campaign_drafts where event_id=eid) then
    raise exception 'Unexpected rows after subtransaction';
  end if;
  perform set_config('qa.wedding_result','verified',true);
end
$test$;

select current_setting('qa.wedding_result') as workspace_qa;
rollback;
