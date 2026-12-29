-- Cash view of the existing ledger, not a second gifts model. A STABLE function reads
-- one statement snapshot even if another workspace member changes a gift during the request.
create function public.get_event_gift_balance(_event_id uuid)
returns table (
  event_id uuid,
  as_of date,
  recorded_agorot bigint,
  received_agorot bigint,
  pending_checks_agorot bigint,
  future_gifts_agorot bigint,
  undated_agorot bigint,
  paid_agorot bigint,
  future_payments_agorot bigint
)
language plpgsql stable security invoker
set search_path = pg_catalog
as $$
declare
  v_today date := (statement_timestamp() at time zone 'Asia/Jerusalem')::date;
  v_invalid boolean;
begin
  if auth.uid() is null
     or private.has_event_capability(_event_id, 'guests_view') is not true
     or private.has_event_capability(_event_id, 'gifts_view') is not true then
    raise exception 'GIFT_VIEW_FORBIDDEN' using errcode = '42501';
  end if;
  event_id := _event_id;
  as_of := v_today;

  -- list_guest_gifts includes legacy gifts. Never add guests.gift_amount again.
  -- Pending takes precedence over future dates to avoid counting the same check twice.
  with ledger as (
    select g.amount * 100 as agorot,
      case when g.payment_method = 'צ''ק' and g.deposit_status = 'pending' then 'pending'
           when g.received_on > v_today or g.deposited_on > v_today or g.check_due_on > v_today then 'future'
           else 'received' end as bucket,
      g.received_on is null and g.deposited_on is null as undated,
      g.event_id is distinct from _event_id or g.amount is null or g.amount < 0
        or g.amount <> round(g.amount, 2) or not isfinite(g.received_on)
        or not isfinite(g.check_due_on) or not isfinite(g.deposited_on) as invalid
    from public.list_guest_gifts(_event_id) g
  )
  select coalesce(sum(agorot),0),
         coalesce(sum(agorot) filter (where bucket='received'),0),
         coalesce(sum(agorot) filter (where bucket='pending'),0),
         coalesce(sum(agorot) filter (where bucket='future'),0),
         coalesce(sum(agorot) filter (where bucket='received' and undated),0),
         bool_or(invalid)
    into recorded_agorot, received_agorot, pending_checks_agorot, future_gifts_agorot, undated_agorot, v_invalid
    from ledger;
  if v_invalid or recorded_agorot > 9007199254740991 then
    raise exception 'GIFT_BALANCE_INVALID_AMOUNT' using errcode = '22003';
  end if;

  -- Mirror payment visibility used by the dashboard, including read-only Premium history.
  -- Hidden payments remain NULL. A visible, complete ledger with no payments returns zero.
  if private.has_event_capability(_event_id, 'budget_view')
     and private.has_event_capability(_event_id, 'expenses_view')
     and private.has_event_capability(_event_id, 'payments_view')
     and private.subscription_status(_event_id) in ('premium_active','premium_expired') then
    select coalesce(sum(p.amount * 100) filter (where p.payment_date <= v_today),0),
           coalesce(sum(p.amount * 100) filter (where p.payment_date > v_today),0),
           bool_or(p.amount is null or p.amount <= 0 or p.amount <> round(p.amount,2)
             or p.payment_date is null or not isfinite(p.payment_date))
      into paid_agorot, future_payments_agorot, v_invalid
      from public.expenses e
      join public.expense_payments p on p.expense_id=e.id
      where e.event_id=_event_id;
    if v_invalid or greatest(paid_agorot,future_payments_agorot) > 9007199254740991 then
      raise exception 'GIFT_BALANCE_INVALID_PAYMENT' using errcode = '22003';
    end if;
  end if;
  return next;
end;
$$;

revoke all on function public.get_event_gift_balance(uuid) from public, anon;
grant execute on function public.get_event_gift_balance(uuid) to authenticated, service_role;
