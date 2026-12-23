-- Phase 2C local integration candidate. Deliberately outside migrations.
-- No credentials, send endpoint, automatic provisioning of quota or scheduled worker.
-- The server must authenticate the approver and validate the sender, consent, price,
-- audience and current content before calling these service-only RPCs.
begin;

create table private.rsvp_campaign_capacity (
  id uuid primary key,
  event_id uuid not null references public.events(id) on delete cascade,
  granted integer not null check (granted > 0),
  remaining integer not null check (remaining between 0 and granted)
);
create index campaign_capacity_event_idx on private.rsvp_campaign_capacity(event_id);

create table private.rsvp_campaign_runs (
  id uuid primary key,
  event_id uuid not null references public.events(id) on delete cascade,
  draft_version bigint not null check (draft_version between 1 and 9007199254740991),
  sender_source text not null check (sender_source in ('central','couple')),
  sender_id uuid not null,
  cancelled_at timestamptz,
  has_claims boolean not null default false
);
create index campaign_runs_event_idx on private.rsvp_campaign_runs(event_id);
-- A fresh approval may replace an entirely unclaimed cancellation, never a possible send.
create unique index campaign_active_draft_idx on private.rsvp_campaign_runs(event_id,draft_version)
  where cancelled_at is null or has_claims;

create table private.rsvp_campaign_batches (
  quote_id uuid primary key,
  campaign_id uuid not null references private.rsvp_campaign_runs(id) on delete cascade,
  -- The event cascades through both the allocation and the run. Check after both paths.
  capacity_id uuid not null references private.rsvp_campaign_capacity(id) deferrable initially deferred,
  actor_id uuid not null,
  scheduled_ms bigint not null check (scheduled_ms >= 0),
  expires_ms bigint not null check (expires_ms > scheduled_ms and expires_ms <= 9007199254740991),
  total_minor bigint not null check (total_minor between 0 and 9007199254740991),
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  recipient_count integer not null check (recipient_count > 0),
  reserved_at timestamptz not null default clock_timestamp(),
  claimed_at timestamptz,
  released_at timestamptz,
  check (claimed_at is null or released_at is null),
  unique(campaign_id, quote_id)
);
create index campaign_batches_capacity_idx on private.rsvp_campaign_batches(capacity_id);
create index campaign_batches_due_idx on private.rsvp_campaign_batches(scheduled_ms,quote_id)
  where claimed_at is null and released_at is null;

-- Keep immutable identifiers for delivery history if a guest, user or link is deleted.
-- A live group and the exact live link must still exist at claim time. Deleting the
-- event removes the entire queue. No guest names, destinations, tokens or templates.
create table private.rsvp_campaign_attempts (
  campaign_id uuid not null,
  quote_id uuid not null,
  guest_id uuid not null,
  attempt integer not null check (attempt > 0),
  revision uuid not null,
  link_id uuid not null,
  guest_updated_at timestamptz not null,
  name_updated_at timestamptz,
  status text not null default 'queued'
    check (status in ('queued','sent','delivered','read','failed','cancelled')),
  provider_id text unique check (
    char_length(provider_id) between 1 and 512 and provider_id !~ '[[:space:]]'
  ),
  updated_at timestamptz not null default clock_timestamp(),
  primary key(campaign_id,guest_id,attempt),
  foreign key (campaign_id,quote_id)
    references private.rsvp_campaign_batches(campaign_id,quote_id) on delete cascade,
  unique (quote_id,guest_id)
);
create index campaign_attempts_batch_idx on private.rsvp_campaign_attempts(campaign_id,quote_id);

alter table private.rsvp_campaign_capacity enable row level security;
alter table private.rsvp_campaign_runs enable row level security;
alter table private.rsvp_campaign_batches enable row level security;
alter table private.rsvp_campaign_attempts enable row level security;
revoke all on private.rsvp_campaign_capacity,private.rsvp_campaign_runs,
  private.rsvp_campaign_batches,private.rsvp_campaign_attempts from public,anon,authenticated;
grant select, update on private.rsvp_campaign_capacity to service_role;
grant select, insert, update on private.rsvp_campaign_runs,private.rsvp_campaign_batches,
  private.rsvp_campaign_attempts to service_role;

create function public.read_campaign_queue(_event_id uuid, _campaign_id uuid)
returns jsonb language sql stable security invoker set search_path = pg_catalog
as $$
  select jsonb_build_object(
    'eventId', r.event_id, 'campaignId', r.id, 'draftVersion', r.draft_version,
    'senderId', r.sender_id, 'senderSource', r.sender_source,
    'cancelled', r.cancelled_at is not null,
    'jobs', (
      select jsonb_agg(jsonb_build_object(
        'guestId', a.guest_id, 'revision', a.revision, 'attempt', a.attempt,
        'quoteId', b.quote_id, 'scheduledAtMs', b.scheduled_ms, 'expiresAtMs', b.expires_ms,
        'currency', b.currency, 'totalMinor', b.total_minor, 'claimed', b.claimed_at is not null,
        'status', a.status, 'providerMessageId', a.provider_id
      ) order by a.guest_id,a.attempt)
      from private.rsvp_campaign_attempts a
      join private.rsvp_campaign_batches b on b.quote_id = a.quote_id
      where a.campaign_id = r.id
    )
  ) from private.rsvp_campaign_runs r where r.event_id = _event_id and r.id = _campaign_id
$$;

-- All mutations serialize on the campaign row, then capacity. The server must
-- use the verified actor from the approval, never a client-supplied role or ID.
-- Scope auth.uid() to that actor only for the duration of this service invocation
-- so current workspace and subscription rules have a single implementation.
create function public.commit_campaign_batch(
  _actor_id uuid, _capacity_id uuid, _quote jsonb, _claim boolean
)
returns boolean language plpgsql security invoker
set search_path = pg_catalog
as $$
declare
  eid uuid := (_quote->>'eventId')::uuid;
  cid uuid := (_quote->>'campaignId')::uuid;
  qid uuid := (_quote->>'quoteId')::uuid;
  ver bigint := (_quote->>'draftVersion')::bigint;
  source_name text := _quote->>'senderSource';
  sender uuid := (_quote->>'senderId')::uuid;
  price bigint := (_quote->>'totalMinor')::bigint;
  currency_code text := _quote->>'currency';
  scheduled bigint := (_quote->>'scheduledAtMs')::bigint;
  expires bigint := (_quote->>'expiresAtMs')::bigint;
  targets jsonb := _quote->'targets';
  n integer := jsonb_array_length(targets);
  run private.rsvp_campaign_runs;
  batch private.rsvp_campaign_batches;
  is_initial boolean;
  already_reserved boolean;
  pending jsonb;
  draft_data jsonb;
  now_ms bigint;
  previous_subject text := current_setting('request.jwt.claim.sub',true);
begin
  if _actor_id is null or _capacity_id is null or _claim is null or n is null or n = 0
     or eid is null or cid is null or qid is null then
    raise exception 'CAMPAIGN_INVALID_BATCH' using errcode = '22023';
  end if;
  select d.draft into draft_data from public.rsvp_campaign_drafts d
  where d.event_id = eid and d.version = ver and d.draft->>'senderSource' = source_name
    and sha256(convert_to(d.draft->>'template','UTF8')) = decode(_quote->>'templateDigest','hex')
    and sha256(convert_to(d.draft->>'coupleNames','UTF8')) = decode(_quote->>'coupleDigest','hex')
    and sha256(convert_to(d.draft->>'venueName','UTF8')) = decode(_quote->>'venueDigest','hex')
    and sha256(convert_to(case when d.draft->>'weddingDate' = '' then '' else
      split_part(d.draft->>'weddingDate','-',3)||'/'||split_part(d.draft->>'weddingDate','-',2)
      ||'/'||split_part(d.draft->>'weddingDate','-',1) end,'UTF8')) = decode(_quote->>'dateDigest','hex')
  for share;
  if not found then raise exception 'CAMPAIGN_STALE_DRAFT' using errcode = 'PT409'; end if;

  insert into private.rsvp_campaign_runs(id,event_id,draft_version,sender_id,sender_source)
    values(cid,eid,ver,sender,source_name) on conflict (id) do nothing;
  is_initial := found;
  select * into strict run from private.rsvp_campaign_runs r where r.id = cid for update;
  if run.event_id <> eid or run.draft_version <> ver or run.sender_source <> source_name
     or run.sender_id is distinct from sender then
    raise exception 'CAMPAIGN_SCOPE_CHANGED' using errcode = 'PT409';
  end if;
  if run.cancelled_at is not null then return false; end if;

  select * into batch from private.rsvp_campaign_batches b where b.quote_id = qid;
  already_reserved := found;
  if already_reserved then
    if batch.campaign_id <> cid or batch.capacity_id <> _capacity_id or batch.actor_id <> _actor_id
       or batch.scheduled_ms is distinct from scheduled or batch.expires_ms is distinct from expires
       or batch.total_minor is distinct from price or batch.currency is distinct from currency_code
       or batch.recipient_count <> n then
      raise exception 'CAMPAIGN_QUOTE_CHANGED' using errcode = 'PT409';
    end if;
    if not _claim or batch.claimed_at is not null or batch.released_at is not null then
      return false;
    end if;
  end if;

  -- Do not wait on a guest answering their invitation. A busy row aborts the
  -- whole operation, never a subset. Identity writes also take the guest lock.
  perform 1 from jsonb_to_recordset(targets) x("guestId" uuid)
    join public.guests g on g.id = x."guestId" and g.event_id = eid
    join public.guest_rsvp_links l on l.guest_id = g.id and l.revoked_at is null
    order by g.id for share of g,l nowait;

  -- Resolve again after acquiring the locks. Phone, name and bearer token
  -- proofs are transient. Keep only revision timestamps and opaque IDs.
  select jsonb_agg(to_jsonb(t)) into pending from (
    select g.id as guest_id,g.updated_at as guest_updated_at,l.id as link_id,
           nme.updated_at as name_updated_at,l.expires_at,x.revision,x.attempt
    from jsonb_to_recordset(targets) as x("guestId" uuid,revision uuid,attempt int,
      "linkDigest" text,"phoneDigest" text,"nameDigest" text)
    join public.guests g on g.id = x."guestId" and g.event_id = eid
    join public.guest_rsvp_links l on l.guest_id = g.id and l.revoked_at is null
      and l.token_hash = decode(x."linkDigest",'hex')
    left join public.guest_recipient_names nme on nme.guest_id = g.id and nme.event_id = eid
      and g.phone = nme.phone_snapshot and position('$שם_פרטי' in draft_data->>'template') > 0
    left join public.guest_rsvps rv on rv.guest_id = g.id
    where sha256(convert_to(g.phone,'UTF8')) = decode(x."phoneDigest",'hex')
      and (position('$שם_פרטי' in draft_data->>'template') = 0
        or sha256(convert_to(nme.first_name,'UTF8')) = decode(x."nameDigest",'hex'))
      and case draft_data->>'selectionKind'
        when 'all' then true
        when 'manual' then (draft_data->'manualGuestIds') ? (g.id::text)
        when 'category' then g.group_category = draft_data->>'category'
        when 'side' then g.side = draft_data->>'side'
        when 'not_sent' then rv.sent_at is null
        when 'unanswered' then rv.status is null or rv.status not in ('confirmed','declined')
        else false end
  ) t;
  if jsonb_array_length(pending) is distinct from n or
     (select count(distinct j->>'guest_id') from jsonb_array_elements(pending) j) <> n then
    raise exception 'CAMPAIGN_TARGET_MISMATCH' using errcode = '22023';
  end if;
  if already_reserved then
    if exists (
      select 1 from jsonb_populate_recordset(null::private.rsvp_campaign_attempts,pending) p
      left join private.rsvp_campaign_attempts a on a.quote_id = qid and a.guest_id = p.guest_id
      where a.guest_id is null or a.status <> 'queued' or a.link_id <> p.link_id
        or a.revision is distinct from p.revision or a.attempt is distinct from p.attempt
        or a.guest_updated_at <> p.guest_updated_at or a.name_updated_at is distinct from p.name_updated_at
    ) then raise exception 'CAMPAIGN_TARGET_CHANGED' using errcode = 'PT409'; end if;
  else
    if exists (
      select 1 from jsonb_populate_recordset(null::private.rsvp_campaign_attempts,pending) p
      left join lateral (
        select a.status,a.revision,a.attempt from private.rsvp_campaign_attempts a
        where a.campaign_id = cid and a.guest_id = p.guest_id
        order by a.attempt desc limit 1
      ) prior on true
      where case when is_initial then p.attempt is distinct from 1
        else prior.status is distinct from 'failed' or p.revision is distinct from prior.revision
          or p.attempt is distinct from prior.attempt+1 end
    ) then raise exception 'CAMPAIGN_INVALID_ATTEMPT' using errcode = 'PT409'; end if;
    update private.rsvp_campaign_capacity c set remaining = c.remaining - n
      where c.id = _capacity_id and c.event_id = eid and c.remaining >= n;
    if not found then raise exception 'CAMPAIGN_CAPACITY_UNAVAILABLE' using errcode = 'PT409'; end if;
  end if;
  -- Check the database clock after any wait on locks. Permissions are read
  -- afresh even for a batch whose quota was reserved before the scheduled time.
  now_ms := floor(extract(epoch from clock_timestamp())*1000)::bigint;
  if expires <= greatest(now_ms,scheduled) or (_claim and scheduled > now_ms)
     or exists (select 1 from jsonb_to_recordset(pending) p(expires_at timestamptz)
                 where extract(epoch from p.expires_at)*1000 <= greatest(now_ms,scheduled)) then
    raise exception 'CAMPAIGN_INVALID_TIME' using errcode = '22023';
  end if;
  perform set_config('request.jwt.claim.sub', _actor_id::text, true);
  if private.has_event_capability(eid,'rsvp_edit') is not true
     or private.can_edit_event(eid) is not true
     or (draft_data->>'selectionKind' in ('category','side')
       and private.has_event_capability(eid,'guests_view') is not true) then
    raise exception 'CAMPAIGN_EDIT_FORBIDDEN' using errcode = '42501';
  end if;
  perform set_config('request.jwt.claim.sub', coalesce(previous_subject,''), true);

  if not already_reserved then
    insert into private.rsvp_campaign_batches(
      quote_id,campaign_id,capacity_id,actor_id,scheduled_ms,expires_ms,total_minor,currency,recipient_count
    ) values (qid,cid,_capacity_id,_actor_id,scheduled,expires,price,currency_code,n);
    insert into private.rsvp_campaign_attempts(
      campaign_id,quote_id,guest_id,attempt,revision,link_id,guest_updated_at,name_updated_at
    ) select cid,qid,p.guest_id,p.attempt,p.revision,p.link_id,p.guest_updated_at,p.name_updated_at
      from jsonb_populate_recordset(null::private.rsvp_campaign_attempts,pending) p;
  end if;
  if _claim then
    update private.rsvp_campaign_runs set has_claims = true where id = cid and not has_claims;
    update private.rsvp_campaign_batches set claimed_at = clock_timestamp() where quote_id = qid;
  end if;
  return true;
end;
$$;

-- A claimed batch may already have reached a provider, even if the caller lost
-- its response. Never refund, reassign or automatically retry claimed attempts.
create function private.release_campaign_batch(_campaign_id uuid, _quote_id uuid)
returns boolean language plpgsql security invoker set search_path = pg_catalog
as $$
declare
  released private.rsvp_campaign_batches;
begin
  perform 1 from private.rsvp_campaign_runs r where r.id = _campaign_id for update;
  update private.rsvp_campaign_batches b set released_at = clock_timestamp()
    where b.campaign_id = _campaign_id and b.quote_id = _quote_id
      and b.claimed_at is null and b.released_at is null returning * into released;
  if not found then return false; end if;
  update private.rsvp_campaign_capacity c set remaining = c.remaining + released.recipient_count
    where c.id = released.capacity_id;
  update private.rsvp_campaign_attempts a set status = 'cancelled',updated_at = released.released_at
    where a.quote_id = _quote_id;
  return true;
end;
$$;

create function public.cancel_campaign_queue(_event_id uuid, _campaign_id uuid)
returns boolean language plpgsql security invoker set search_path = pg_catalog
as $$
declare
  q uuid;
begin
  update private.rsvp_campaign_runs r set cancelled_at = clock_timestamp()
    where r.id = _campaign_id and r.event_id = _event_id and r.cancelled_at is null;
  if not found then return false; end if;
  for q in select b.quote_id from private.rsvp_campaign_batches b
    where b.campaign_id = _campaign_id and b.claimed_at is null and b.released_at is null
    order by b.capacity_id,b.quote_id
  loop
    perform private.release_campaign_batch(_campaign_id,q);
  end loop;
  return true;
end;
$$;

create function public.expire_campaign_batches(_limit integer)
returns integer language plpgsql security invoker set search_path = pg_catalog
as $$
declare
  expired record;
  released integer := 0;
begin
  if _limit is null or _limit < 1 then raise exception 'INVALID_BATCH_LIMIT'; end if;
  for expired in
    select b.campaign_id,b.quote_id from private.rsvp_campaign_batches b
      join private.rsvp_campaign_runs r on r.id = b.campaign_id
      join private.rsvp_campaign_capacity c on c.id = b.capacity_id
      where b.released_at is null and b.claimed_at is null
        and b.expires_ms <= floor(extract(epoch from statement_timestamp())*1000)::bigint
      order by b.campaign_id,b.capacity_id,b.quote_id limit _limit for update of r,c skip locked
  loop
    if private.release_campaign_batch(expired.campaign_id,expired.quote_id) then
      update private.rsvp_campaign_runs set cancelled_at = clock_timestamp()
        where id = expired.campaign_id and not has_claims;
      released := released + 1;
    end if;
  end loop;
  return released;
end;
$$;

-- Observing due work does not grant a worker a claim.
create function public.list_pending_campaign_batches(
  _limit integer, _after_ms bigint default null, _after_quote uuid default null
)
returns jsonb language sql stable security invoker set search_path = pg_catalog
as $$
  select coalesce(jsonb_agg(to_jsonb(due) order by due."scheduledAtMs",due."quoteId"),'[]')
  from (
    select r.event_id as "eventId",r.id as "campaignId",b.actor_id as "actorId",
      b.capacity_id as "capacityId",b.quote_id as "quoteId",
      b.scheduled_ms as "scheduledAtMs", b.expires_ms as "expiresAtMs"
    from private.rsvp_campaign_batches b
    join private.rsvp_campaign_runs r on r.id = b.campaign_id
    where r.cancelled_at is null and b.released_at is null and b.claimed_at is null
      and (_after_ms is null or (b.scheduled_ms,b.quote_id) > (_after_ms,_after_quote))
      and b.scheduled_ms <= floor(extract(epoch from statement_timestamp())*1000)::bigint
      and b.expires_ms > floor(extract(epoch from statement_timestamp())*1000)::bigint
    order by b.scheduled_ms,b.quote_id limit greatest(_limit,0)
  ) due
$$;

-- A provider acceptance binds its ID, not a delivery status. Receipts may
-- arrive out of order. Recheck after the row lock even if the caller used the
-- state machine, since a parallel callback can have observed the same state.
create function public.transition_campaign_attempt(
  _event_id uuid, _campaign_id uuid, _guest_id uuid, _attempt integer,
  _status text, _provider_id text
)
returns boolean language plpgsql security invoker set search_path = pg_catalog
as $$
declare
  job private.rsvp_campaign_attempts;
begin
  select a.* into job from private.rsvp_campaign_attempts a
    join private.rsvp_campaign_runs r on r.id = a.campaign_id
    join private.rsvp_campaign_batches b on b.quote_id = a.quote_id
    where r.event_id = _event_id and r.id = _campaign_id and a.guest_id = _guest_id
      and a.attempt = _attempt and b.claimed_at is not null for update of a;
  if not found or _status is null or job.status in ('read','failed','cancelled') then
    return false;
  end if;
  if job.provider_id is null then
    if not (job.status = 'queued' and (
      (_status = 'queued' and _provider_id is not null)
      or (_status = 'failed' and _provider_id is null)
    )) then return false; end if;
  elsif job.provider_id is distinct from _provider_id or not (
    (job.status = 'queued' and _status in ('sent','delivered','read','failed'))
    or (job.status = 'sent' and _status in ('delivered','read','failed'))
    or (job.status = 'delivered' and _status = 'read')
  ) then
    return false;
  end if;
  update private.rsvp_campaign_attempts
    set status = _status,provider_id = _provider_id,updated_at = clock_timestamp()
    where campaign_id = _campaign_id and guest_id = _guest_id and attempt = _attempt;
  return true;
end;
$$;

revoke all on function
  public.read_campaign_queue(uuid,uuid),public.commit_campaign_batch(uuid,uuid,jsonb,boolean),
  private.release_campaign_batch(uuid,uuid),public.cancel_campaign_queue(uuid,uuid),
  public.expire_campaign_batches(integer),public.list_pending_campaign_batches(integer,bigint,uuid),
  public.transition_campaign_attempt(uuid,uuid,uuid,integer,text,text)
  from public,anon,authenticated;
grant execute on function
  public.read_campaign_queue(uuid,uuid),public.commit_campaign_batch(uuid,uuid,jsonb,boolean),
  private.release_campaign_batch(uuid,uuid),public.cancel_campaign_queue(uuid,uuid),
  public.expire_campaign_batches(integer),public.list_pending_campaign_batches(integer,bigint,uuid),
  public.transition_campaign_attempt(uuid,uuid,uuid,integer,text,text)
  to service_role;
notify pgrst,'reload schema';
commit;
