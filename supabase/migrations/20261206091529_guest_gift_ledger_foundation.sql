-- Phase 9: a single gift ledger. Existing guests.gift_amount/payment_method are
-- compatibility projections, not a second source of truth.
-- Never invent a received date or a guest member during legacy reconciliation.

do $$
begin
  if exists (
    select 1 from public.guests g
    where g.gift_amount < 0
       or g.gift_amount > 90071992547409.91
       or g.gift_amount <> round(g.gift_amount, 2)
  ) then
    raise exception 'GIFT_LEGACY_RECONCILIATION_REQUIRED' using errcode = '22023';
  end if;
end;
$$;

create table public.guest_gifts (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null,
  guest_id uuid not null,
  member_id uuid,
  legacy_slot boolean not null default false,
  amount numeric not null,
  payment_method text,
  received_on date,
  check_due_on date,
  deposit_status text not null default 'not_applicable',
  deposited_on date,
  notes text,
  version bigint not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint guest_gifts_guest_fk foreign key (event_id, guest_id)
    references public.guests (event_id, id) on delete cascade,
  constraint guest_gifts_member_fk foreign key (guest_id, member_id)
    references public.guest_members (guest_id, id) on delete set null (member_id),
  constraint guest_gifts_amount_check check (
    amount >= 0
    and amount <= 90071992547409.91
    and amount = round(amount, 2)
    and (legacy_slot or amount > 0)
  ),
  constraint guest_gifts_legacy_group_check check (not legacy_slot or member_id is null),
  constraint guest_gifts_method_check check (
    payment_method is null
    or payment_method in ('מזומן', 'העברה', 'צ''ק', 'אפליקציה', 'Bit', 'PayBox', 'לא ידוע')
  ),
  constraint guest_gifts_deposit_check check (
    (payment_method = 'צ''ק'
      and deposit_status in ('pending', 'deposited')
      and (
        (deposit_status = 'pending' and deposited_on is null)
        or (deposit_status = 'deposited' and deposited_on is not null)
      ))
    or (payment_method is distinct from 'צ''ק'
      and deposit_status = 'not_applicable'
      and check_due_on is null
      and deposited_on is null)
  ),
  constraint guest_gifts_note_length check (notes is null or char_length(notes) <= 2000),
  constraint guest_gifts_version_check check (version > 0)
);

create index guest_gifts_event_id_id_idx on public.guest_gifts (event_id, id);
create index guest_gifts_guest_id_idx on public.guest_gifts (guest_id);
create index guest_gifts_member_id_idx on public.guest_gifts (guest_id, member_id);
create index guest_gifts_due_checks_idx on public.guest_gifts (event_id, check_due_on)
  where payment_method = 'צ''ק' and deposit_status = 'pending';
create unique index guest_gifts_one_legacy_slot_idx on public.guest_gifts (guest_id)
  where legacy_slot;

alter table public.guest_gifts enable row level security;
revoke all on public.guest_gifts from public, anon, authenticated;
grant select, insert, update, delete on public.guest_gifts to service_role;

create or replace function private.guest_gift_before_update()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  if new.id is distinct from old.id
     or new.event_id is distinct from old.event_id
     or new.guest_id is distinct from old.guest_id
     or new.legacy_slot is distinct from old.legacy_slot then
    raise exception 'GIFT_ID_OR_PARENT_IMMUTABLE' using errcode = '22023';
  end if;
  new.version := old.version + 1;
  new.updated_at := now();
  return new;
end;
$$;
revoke all on function private.guest_gift_before_update() from public, anon, authenticated;
create trigger guest_gifts_before_update
before update on public.guest_gifts
for each row execute function private.guest_gift_before_update();

create or replace function private.refresh_guest_gift_projection(_guest_id uuid)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_total numeric;
  v_positive_count bigint;
  v_method_count bigint;
  v_method text;
  v_previous text;
begin
  -- During guest or event cascade the parent may already be invisible.
  perform 1 from public.guests g where g.id = _guest_id for update;
  if not found then return; end if;

  select coalesce(sum(g.amount), 0),
         count(*) filter (where g.amount > 0),
         count(distinct coalesce(g.payment_method, '#unknown#')) filter (where g.amount > 0),
         min(g.payment_method) filter (where g.amount > 0)
  into v_total, v_positive_count, v_method_count, v_method
  from public.guest_gifts g where g.guest_id = _guest_id;

  if v_total > 90071992547409.91 then
    raise exception 'GIFT_TOTAL_TOO_LARGE' using errcode = '22003';
  end if;
  if v_positive_count = 0 then
    select g.payment_method into v_method
    from public.guest_gifts g
    where g.guest_id = _guest_id and g.legacy_slot;
  elsif v_method_count <> 1 then
    v_method := 'לא ידוע';
  end if;
  if v_method in ('Bit', 'PayBox') then v_method := 'אפליקציה'; end if;

  v_previous := current_setting('app.gift_projection', true);
  perform set_config('app.gift_projection', 'on', true);
  update public.guests g
  set gift_amount = v_total, payment_method = v_method
  where g.id = _guest_id
    and (g.gift_amount is distinct from v_total or g.payment_method is distinct from v_method);
  perform set_config('app.gift_projection', coalesce(v_previous, ''), true);
end;
$$;
revoke all on function private.refresh_guest_gift_projection(uuid)
  from public, anon, authenticated;

create or replace function private.guest_gifts_refresh_projection()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  perform private.refresh_guest_gift_projection(
    case when tg_op = 'DELETE' then old.guest_id else new.guest_id end
  );
  return null;
end;
$$;
revoke all on function private.guest_gifts_refresh_projection()
  from public, anon, authenticated;
create trigger guest_gifts_after_change
after insert or update or delete on public.guest_gifts
for each row execute function private.guest_gifts_refresh_projection();

-- Legacy values are moved to the ledger without inventing a received date.
insert into public.guest_gifts (
  event_id, guest_id, legacy_slot, amount, payment_method, deposit_status
)
select g.event_id, g.id, true, g.gift_amount, g.payment_method,
       case when g.payment_method = 'צ''ק' then 'pending' else 'not_applicable' end
from public.guests g
where g.gift_amount > 0 or g.payment_method is not null;

-- Keeps old clients and the existing update_workspace_guest_gift RPC on the
-- same ledger. Once a group has detailed gifts, the aggregate editor cannot
-- overwrite them; the detailed editor must be used instead.
create or replace function private.bridge_legacy_guest_gift()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  if current_setting('app.gift_projection', true) = 'on' then return new; end if;
  if tg_op = 'UPDATE'
     and new.gift_amount is not distinct from old.gift_amount
     and new.payment_method is not distinct from old.payment_method then
    return new;
  end if;
  if new.gift_amount < 0
     or new.gift_amount > 90071992547409.91
     or new.gift_amount <> round(new.gift_amount, 2) then
    raise exception 'GIFT_AMOUNT_INVALID' using errcode = '22023';
  end if;
  if exists (
    select 1 from public.guest_gifts g
    where g.guest_id = new.id and not g.legacy_slot
  ) then
    raise exception 'GIFT_DETAILS_EXIST' using errcode = 'PT409';
  end if;

  if new.gift_amount = 0 and new.payment_method is null then
    delete from public.guest_gifts g where g.guest_id = new.id and g.legacy_slot;
  else
    insert into public.guest_gifts (
      event_id, guest_id, legacy_slot, amount, payment_method, deposit_status
    ) values (
      new.event_id, new.id, true, new.gift_amount, new.payment_method,
      case when new.payment_method = 'צ''ק' then 'pending' else 'not_applicable' end
    )
    on conflict (guest_id) where legacy_slot
    do update set
      amount = excluded.amount,
      payment_method = excluded.payment_method,
      check_due_on = case
        when excluded.payment_method = 'צ''ק'
          and public.guest_gifts.payment_method = excluded.payment_method
          and public.guest_gifts.amount = excluded.amount
          then public.guest_gifts.check_due_on
        else null
      end,
      deposited_on = case
        when excluded.payment_method = 'צ''ק'
          and public.guest_gifts.payment_method = excluded.payment_method
          and public.guest_gifts.amount = excluded.amount
          then public.guest_gifts.deposited_on
        else null
      end,
      deposit_status = case
        when excluded.payment_method = 'צ''ק'
          then case when public.guest_gifts.payment_method = excluded.payment_method
                    and public.guest_gifts.amount = excluded.amount
                    and public.guest_gifts.deposit_status = 'deposited'
                    then 'deposited' else 'pending' end
        else 'not_applicable'
      end;
  end if;
  return new;
end;
$$;
revoke all on function private.bridge_legacy_guest_gift() from public, anon, authenticated;
create trigger guests_bridge_legacy_gift
after insert or update of gift_amount, payment_method on public.guests
for each row execute function private.bridge_legacy_guest_gift();

create or replace function public.list_guest_gifts(_event_id uuid)
returns table (
  id uuid, event_id uuid, guest_id uuid, member_id uuid, legacy_slot boolean,
  amount numeric, payment_method text, received_on date, check_due_on date,
  deposit_status text, deposited_on date, notes text, version bigint,
  created_at timestamptz, updated_at timestamptz
)
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $$
begin
  if (select auth.uid()) is null
     or not private.has_event_capability(_event_id, 'gifts_view') then
    raise exception 'GIFT_VIEW_FORBIDDEN' using errcode = '42501';
  end if;
  return query
    select g.id, g.event_id, g.guest_id, g.member_id, g.legacy_slot,
           g.amount, g.payment_method, g.received_on, g.check_due_on,
           g.deposit_status, g.deposited_on, g.notes, g.version,
           g.created_at, g.updated_at
    from public.guest_gifts g
    where g.event_id = _event_id
    order by g.id;
end;
$$;

create or replace function public.save_guest_gift(
  _event_id uuid, _gift_id uuid, _guest_id uuid, _expected_version bigint,
  _member_id uuid, _amount numeric, _payment_method text, _received_on date,
  _check_due_on date, _deposit_status text, _deposited_on date, _notes text
)
returns table (id uuid, version bigint)
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_current public.guest_gifts%rowtype;
  v_id uuid;
begin
  if (select auth.uid()) is null
     or not private.has_event_capability(_event_id, 'gifts_edit')
     or not private.can_edit_event(_event_id) then
    raise exception 'GIFT_EDIT_FORBIDDEN' using errcode = '42501';
  end if;
  if _guest_id is null then
    raise exception 'GIFT_GUEST_REQUIRED' using errcode = '22023';
  end if;
  perform 1 from public.guests g
  where g.id = _guest_id and g.event_id = _event_id for update;
  if not found then raise exception 'GIFT_GUEST_NOT_FOUND' using errcode = '22023'; end if;

  if _expected_version is null then
    v_id := coalesce(_gift_id, gen_random_uuid());
    insert into public.guest_gifts (
      id, event_id, guest_id, member_id, amount, payment_method, received_on,
      check_due_on, deposit_status, deposited_on, notes
    ) values (
      v_id, _event_id, _guest_id, _member_id, _amount, _payment_method,
      _received_on, _check_due_on, _deposit_status, _deposited_on, _notes
    );
  else
    if _gift_id is null then
      raise exception 'GIFT_ID_REQUIRED' using errcode = '22023';
    end if;
    v_id := _gift_id;
    select g.* into v_current from public.guest_gifts g
    where g.id = _gift_id and g.event_id = _event_id and g.guest_id = _guest_id
    for update;
    if not found then raise exception 'GIFT_NOT_FOUND' using errcode = '22023'; end if;
    if v_current.version is distinct from _expected_version then
      raise exception 'GIFT_VERSION_CONFLICT' using errcode = 'PT409';
    end if;
    update public.guest_gifts g
    set member_id = _member_id, amount = _amount, payment_method = _payment_method,
        received_on = _received_on, check_due_on = _check_due_on,
        deposit_status = _deposit_status, deposited_on = _deposited_on, notes = _notes
    where g.id = _gift_id;
  end if;
  return query
    select g.id, g.version from public.guest_gifts g where g.id = v_id;
end;
$$;

create or replace function public.delete_guest_gift(
  _event_id uuid, _gift_id uuid, _expected_version bigint
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_guest_id uuid;
  v_version bigint;
begin
  if (select auth.uid()) is null
     or not private.has_event_capability(_event_id, 'gifts_edit')
     or not private.can_edit_event(_event_id) then
    raise exception 'GIFT_EDIT_FORBIDDEN' using errcode = '42501';
  end if;
  select g.guest_id into v_guest_id from public.guest_gifts g
  where g.id = _gift_id and g.event_id = _event_id;
  if not found then return false; end if;
  perform 1 from public.guests g
  where g.id = v_guest_id and g.event_id = _event_id for update;
  if not found then return false; end if;
  select g.version into v_version from public.guest_gifts g
  where g.id = _gift_id and g.event_id = _event_id for update;
  if not found then return false; end if;
  if v_version is distinct from _expected_version then
    raise exception 'GIFT_VERSION_CONFLICT' using errcode = 'PT409';
  end if;
  delete from public.guest_gifts g where g.id = _gift_id and g.event_id = _event_id;
  return found;
end;
$$;

revoke all on function public.list_guest_gifts(uuid) from public, anon, authenticated;
revoke all on function public.save_guest_gift(
  uuid, uuid, uuid, bigint, uuid, numeric, text, date, date, text, date, text
) from public, anon, authenticated;
revoke all on function public.delete_guest_gift(uuid, uuid, bigint)
  from public, anon, authenticated;
grant execute on function public.list_guest_gifts(uuid) to authenticated, service_role;
grant execute on function public.save_guest_gift(
  uuid, uuid, uuid, bigint, uuid, numeric, text, date, date, text, date, text
) to authenticated, service_role;
grant execute on function public.delete_guest_gift(uuid, uuid, bigint)
  to authenticated, service_role;
