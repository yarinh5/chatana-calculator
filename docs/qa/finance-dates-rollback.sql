-- Use an isolated event and one existing active profile as a transient reference.
-- Never return personal data, change a real workspace, or commit the test records.
begin;
set local lock_timeout = '1s';
set local statement_timeout = '10s';
do $qa$
declare
  actor uuid;
  eid uuid := gen_random_uuid();
  expense uuid;
  payment uuid;
  gid uuid;
  bad date;
  problem text;
  balance record;
begin
  select p.id into strict actor from public.profiles p where p.is_active
    and not exists(select from public.user_roles r where r.user_id=p.id and r.role='admin')
    order by p.id limit 1;

  begin
    insert into public.events(id,owner_id,event_name) values(eid,actor,'qa-finance-dates-'||eid);
    insert into public.subscriptions(event_id,plan,premium_started_at,premium_expires_at)
      values(eid,'premium',now()-interval '2 days',now()+interval '1 day');
    insert into public.guest_settings(event_id) values(eid);
    set local role authenticated;
    perform set_config('request.jwt.claim.sub',actor::text,true);
    select g.id into strict gid from public.create_workspace_guest(eid,'QA financial dates') g;
    insert into public.expenses(event_id,name,category,price,requires_deposit,deposit_date,balance_date)
      values(eid,'QA dates','QA',600,true,'2024-02-29','9999-12-31') returning id into expense;
    insert into public.expense_payments(expense_id,amount,payment_date)
      values(expense,250.25,'0001-01-01') returning id into payment;
    insert into public.expense_payments(expense_id,amount,payment_date)
      values(expense,25.50,'9999-12-31');

    foreach bad in array array[date '-infinity',date '0001-12-31 BC',date '10000-01-01',date 'infinity'] loop
      begin
        insert into public.expense_payments(expense_id,amount,payment_date) values(expense,10,bad);
        raise exception 'Accepted malformed payment';
      exception when check_violation then
        get stacked diagnostics problem = constraint_name;
        if problem is distinct from 'expense_payments_calendar_date' then raise; end if;
      end;
      begin
        update public.expense_payments set payment_date=bad where id=payment;
        raise exception 'Malformed payment edit was not rejected';
      exception when check_violation then
        get stacked diagnostics problem = constraint_name;
        if problem is distinct from 'expense_payments_calendar_date' then raise; end if;
      end;
      begin
        update public.expenses set deposit_date=bad where id=expense;
        raise exception 'Malformed deposit edit was not rejected';
      exception when check_violation then
        get stacked diagnostics problem = constraint_name;
        if problem is distinct from 'expenses_calendar_dates' then raise; end if;
      end;
      begin
        update public.expenses set balance_date=bad where id=expense;
        raise exception 'Malformed balance edit was not rejected';
      exception when check_violation then
        get stacked diagnostics problem = constraint_name;
        if problem is distinct from 'expenses_calendar_dates' then raise; end if;
      end;
      begin
        perform public.save_guest_gift(eid,null,gid,null,null,50,'צ''ק',null,bad,'pending',null,null);
        raise exception 'Accepted malformed check maturity';
      exception when check_violation then
        get stacked diagnostics problem = constraint_name;
        if problem is distinct from 'guest_gifts_finite_dates' then raise; end if;
      end;
    end loop;
    if not exists(select from public.expenses where id=expense
        and deposit_date='2024-02-29' and balance_date='9999-12-31')
      then raise exception 'Saved schedule changed'; end if;
    update public.expenses set deposit_date=null,balance_date=null where id=expense;
    if not exists(select from public.expenses where id=expense
        and deposit_date is null and balance_date is null)
      then raise exception 'Clearing optional dates failed'; end if;
    select * into strict balance from public.get_event_gift_balance(eid);
    if (balance.paid_agorot,balance.future_payments_agorot,balance.recorded_agorot)
       is distinct from (25025::bigint,2550::bigint,0::bigint)
      then raise exception 'Inconsistent cash balance'; end if;
    reset role;
    raise exception 'Discard finance dates QA' using errcode='Z0258';
  exception when sqlstate 'Z0258' then
    if sqlerrm <> 'Discard finance dates QA' then raise; end if;
  end;
  if exists(select from public.events where id=eid)
    or exists(select from public.expenses where event_id=eid)
    or exists(select from public.expense_payments where expense_id=expense)
    or exists(select from public.guests where event_id=eid)
    then raise exception 'Finance dates QA cleanup failed'; end if;
  perform set_config('qa.finance_dates','verified',true);
end
$qa$;
select current_setting('qa.finance_dates') as finance_dates;
rollback;
