-- Run as one transaction, first in isolated QA, then only on verified Wedding.
-- Existing active profiles supply only FK references and simulated auth.uid() values.
begin;
set local lock_timeout = '1s';
set local statement_timeout = '10s';

do $qa$
declare
  manager uuid;
  actors uuid[];
  eid uuid := gen_random_uuid();
  other uuid := gen_random_uuid();
  cost uuid;
  payment uuid;
  control jsonb;
  prior jsonb;
  result public.subscriptions;
  step record;
  custom_end timestamptz := date_trunc('day',now()) + interval '38 days 23:59:59';
begin
  select p.id into manager from public.profiles p where p.is_active
    and exists(select from public.user_roles r where r.user_id=p.id and r.role='admin')
    order by p.id limit 1;
  select array(select p.id from public.profiles p where p.is_active
    and not exists(select from public.user_roles r where r.user_id=p.id and r.role='admin')
    order by p.id limit 2) into actors;
  if manager is null or cardinality(actors) <> 2 then
    raise exception 'One active admin and two active non-admin actors required';
  end if;

  begin
    insert into public.events(id,owner_id,event_name)
      values(eid,actors[1],'qa-plan-'||eid),(other,actors[1],'qa-control-'||other);
    -- Distinct Trial dates make reset observable even though now() is constant.
    insert into public.subscriptions(event_id,trial_started_at,trial_expires_at)
      values(eid,now()-interval '3 days',now()+interval '18 days'),(other,now(),now()+interval '21 days');
    select to_jsonb(s) into strict control from public.subscriptions s where s.event_id=other;
    select to_jsonb(s) into strict prior from public.subscriptions s where s.event_id=eid;
    insert into public.event_members(event_id,user_id,role,invited_by)
      values(eid,actors[2],'editor',actors[1]);

    set local role authenticated;
    for i in 1..2 loop
      perform set_config('request.jwt.claim.sub',actors[i]::text,true);
      if current_user <> 'authenticated' or auth.uid() is distinct from actors[i]
         or public.subscription_status(eid) is distinct from 'trial_active' then
        raise exception 'Missing active Trial actor context';
      end if;
      begin
        perform public.admin_set_subscription(eid,'grant_premium',12);
        raise exception 'Non-admin changed plan';
      exception when raise_exception then
        if sqlerrm <> 'FORBIDDEN: admin role required' then raise; end if;
      end;
    end loop;

    -- Revoke while the original Trial is still future. Reset only from live Premium.
    for step in select * from (values
      (1,'grant_premium',  1,null::timestamptz,now()+interval '1 month','premium_active'),
      (2,'grant_premium',  6,null,now()+interval '6 months','premium_active'),
      (3,'grant_premium', 12,null,now()+interval '12 months','premium_active'),
      (4,'extend_premium', 6,null,now()+interval '12 months'+interval '6 months','premium_active'),
      (5,'revoke_premium',null,null,now(),'premium_expired'),
      (6,'grant_premium',null,custom_end,custom_end,'premium_active'),
      (7,'reset_trial',   21,null,null,'trial_active')
    ) as cases(n,op,months,custom,expiry,status) order by n loop
      perform set_config('request.jwt.claim.sub',manager::text,true);
      if current_user <> 'authenticated' or auth.uid() is distinct from manager then
        raise exception 'Missing authenticated admin context';
      end if;
      select * into strict result from public.admin_set_subscription(
        eid,step.op,step.months,step.custom,'qa-step-'||step.n);
      if result.event_id is distinct from eid
         or result.plan is distinct from split_part(step.status,'_',1)
         or result.premium_expires_at is distinct from step.expiry
         or result.premium_started_at is distinct from (case when step.expiry is not null then now() end)
         or (step.op='reset_trial' and (result.trial_started_at is distinct from now()
           or result.trial_expires_at is distinct from now()+interval '21 days'))
         or not exists(select from public.subscriptions s where s.event_id=eid and s.id=result.id
           and (s.plan,s.trial_started_at,s.trial_expires_at,s.premium_started_at,s.premium_expires_at)
             is not distinct from (result.plan,result.trial_started_at,result.trial_expires_at,
               result.premium_started_at,result.premium_expires_at))
         then raise exception 'Subscription mismatch at step %',step.n; end if;

      -- Audit timestamps tie within the transaction. Match each action by its own note.
      if (select count(*) from public.subscription_events where event_id=eid) <> step.n
         or not exists(select from public.subscription_events a where a.event_id=eid
           and a.actor_id=manager and a.action=step.op and a.details @> jsonb_build_object(
             'note','qa-step-'||step.n,'months_or_days',step.months,'custom_expires',step.custom)
           and a.details->'previous'=prior and a.details->'current'=to_jsonb(result))
         or exists(select from public.subscription_events where event_id=other)
         then raise exception 'Audit or event isolation mismatch at step %',step.n; end if;

      -- The admin UI can SELECT only the columns above. Read full snapshots outside that role.
      reset role;
      select to_jsonb(s) into strict prior from public.subscriptions s where s.event_id=eid;
      if prior is distinct from to_jsonb(result)
         or (select to_jsonb(s) from public.subscriptions s where s.event_id=other) is distinct from control
         then raise exception 'Stored subscription mismatch at step %',step.n; end if;
      set local role authenticated;
      for i in 1..2 loop
        perform set_config('request.jwt.claim.sub',actors[i]::text,true);
        if public.subscription_status(eid) is distinct from step.status
           or public.subscription_status(other) is distinct from (case when i=1 then 'trial_active' end)
           or exists(select from public.subscription_events where event_id=eid)
           then raise exception 'Actor visibility mismatch at step %',step.n; end if;
        if step.n=1 and i=1 then
          insert into public.expenses(event_id,name,category,price)
            values(eid,'QA subscription','QA',500) returning id into strict cost;
          insert into public.expense_payments(expense_id,amount) values(cost,10) returning id into strict payment;
        end if;
        if not exists(select from public.expense_payments where expense_id=cost and id=payment) then
          raise exception 'Payment history missing at step %',step.n;
        end if;
        update public.expenses set price=price+1 where id=cost and event_id=eid;
        if found is distinct from (step.status <> 'premium_expired') then
          raise exception 'Expense write mismatch at step %',step.n;
        end if;
        update public.expense_payments set amount=amount+1 where expense_id=cost and id=payment;
        if found is distinct from (step.status='premium_active') then
          raise exception 'Payment write mismatch at step %',step.n;
        end if;
      end loop;
    end loop;
    reset role;
    raise exception 'Discard subscription QA' using errcode='Z0327';
  exception when sqlstate 'Z0327' then
    if sqlerrm <> 'Discard subscription QA' then raise; end if;
  end;
  if exists(select from public.events where id in (eid,other))
     or exists(select from public.event_members where event_id in (eid,other))
     or exists(select from public.subscriptions where event_id in (eid,other))
     or exists(select from public.subscription_events where event_id in (eid,other))
     or exists(select from public.expenses where event_id in (eid,other))
     or exists(select from public.expense_payments where expense_id=cost or id=payment)
     then raise exception 'Unexpected rows after subscription QA'; end if;
  perform set_config('qa.subscription_lifecycle','verified',true);
end
$qa$;

select current_setting('qa.subscription_lifecycle') as subscription_lifecycle;
rollback;
