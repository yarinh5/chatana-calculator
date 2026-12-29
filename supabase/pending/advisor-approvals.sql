-- Phase 17 local candidate only. No deployed endpoint, model, pricing or billing policy.
-- The trusted server verifies the signed-in actor and reads the event under that user's JWT.
begin;

create table private.advisor_offers (
  approval_id uuid primary key,
  actor_id uuid not null references public.profiles(id) on delete cascade,
  event_id uuid not null references public.events(id) on delete cascade,
  topic text not null check (topic in (
    'budget_review', 'vendor_review', 'payment_risks', 'planning_gaps',
    'saving_target', 'guest_count_impact', 'break_even_gift'
  )),
  basis text check (basis in ('manual', 'list')),
  target_amount bigint check (target_amount between 1 and 1000000),
  fewer_invitations bigint check (fewer_invitations between 1 and 9007199254740991),
  max_minor bigint not null check (max_minor between 0 and 9007199254740991),
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  expires_ms bigint not null check (expires_ms between 1 and 8640000000000000),
  created_at timestamptz not null default clock_timestamp(),
  consumed_at timestamptz,
  check ((basis is null) = (topic = 'planning_gaps')),
  check ((target_amount is not null) = (topic = 'saving_target')),
  check ((fewer_invitations is not null) = (topic = 'guest_count_impact')),
  check (extract(epoch from created_at) * 1000 < expires_ms),
  check (consumed_at is null or
         (consumed_at >= created_at and extract(epoch from consumed_at) * 1000 < expires_ms))
);
create index advisor_offers_actor_idx on private.advisor_offers(actor_id);
create index advisor_offers_event_idx on private.advisor_offers(event_id);
alter table private.advisor_offers enable row level security;
revoke all on private.advisor_offers from public, anon, authenticated, service_role;
grant select, insert (approval_id, actor_id, event_id, topic, basis, target_amount,
  fewer_invitations, max_minor, currency, expires_ms), update (consumed_at)
  on private.advisor_offers to service_role;

-- A repeated pricing ID must never replace the original terms or reopen a spent offer.
create function public.record_advisor_offer(
  _approval_id uuid, _actor_id uuid, _event_id uuid, _topic text, _basis text,
  _target_amount bigint, _fewer_invitations bigint, _max_minor bigint,
  _currency text, _expires_ms bigint
) returns boolean language plpgsql security invoker set search_path = pg_catalog
as $$
begin
  insert into private.advisor_offers (
    approval_id, actor_id, event_id, topic, basis, target_amount,
    fewer_invitations, max_minor, currency, expires_ms
  )
  select _approval_id, _actor_id, _event_id, _topic, _basis, _target_amount,
    _fewer_invitations, _max_minor, _currency, _expires_ms
  where _expires_ms > extract(epoch from clock_timestamp()) * 1000
  on conflict (approval_id) do nothing;
  return found;
end;
$$;

-- Only an explicit confirmation reaches this RPC. The update is the sole claim.
-- A committed claim remains spent even if a downstream operation fails or times out.
create function public.consume_advisor_offer(
  _approval_id uuid, _actor_id uuid, _event_id uuid, _topic text, _basis text,
  _target_amount bigint, _fewer_invitations bigint, _max_minor bigint,
  _currency text, _expires_ms bigint
) returns boolean language plpgsql security invoker set search_path = pg_catalog
as $$
begin
  update private.advisor_offers
     set consumed_at = clock_timestamp()
   where approval_id = _approval_id
     and actor_id = _actor_id and event_id = _event_id
     and topic = _topic and basis is not distinct from _basis
     and target_amount is not distinct from _target_amount
     and fewer_invitations is not distinct from _fewer_invitations
     and max_minor = _max_minor and currency = _currency and expires_ms = _expires_ms
     and consumed_at is null
     and expires_ms > extract(epoch from clock_timestamp()) * 1000;
  return found;
end;
$$;

revoke all on function
  public.record_advisor_offer(uuid,uuid,uuid,text,text,bigint,bigint,bigint,text,bigint),
  public.consume_advisor_offer(uuid,uuid,uuid,text,text,bigint,bigint,bigint,text,bigint)
  from public, anon, authenticated;
grant execute on function
  public.record_advisor_offer(uuid,uuid,uuid,text,text,bigint,bigint,bigint,text,bigint),
  public.consume_advisor_offer(uuid,uuid,uuid,text,text,bigint,bigint,bigint,text,bigint)
  to service_role;

notify pgrst, 'reload schema';
commit;
