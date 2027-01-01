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

-- An offer is neither approval nor a reservation. Bind it to the server-read
-- audience and verified actor across requests, without storing contact details.
create table private.rsvp_campaign_offers (
  quote_id uuid primary key,
  campaign_id uuid not null default gen_random_uuid() unique,
  event_id uuid not null references public.events(id) on delete cascade,
  actor_id uuid not null,
  draft_version bigint not null check (draft_version between 1 and 9007199254740991),
  capacity_id uuid not null references private.rsvp_campaign_capacity(id) on delete cascade,
  sender_id uuid not null,
  sender_source text not null check (sender_source in ('central','couple')),
  scheduled_ms bigint not null check (scheduled_ms >= 0),
  expires_ms bigint not null check (expires_ms > scheduled_ms and expires_ms <= 9007199254740991),
  total_minor bigint not null check (total_minor between 0 and 9007199254740991),
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  recipient_count integer not null check (recipient_count > 0),
  origin_digest bytea not null check (octet_length(origin_digest) = 32),
  audience_digest bytea not null check (octet_length(audience_digest) = 32)
);
create index campaign_offers_capacity_idx on private.rsvp_campaign_offers(capacity_id);
create index campaign_offers_event_idx on private.rsvp_campaign_offers(event_id, draft_version);
create index campaign_offers_expiry_idx on private.rsvp_campaign_offers(expires_ms);
alter table private.rsvp_campaign_offers enable row level security;
revoke all on private.rsvp_campaign_offers from public, anon, authenticated;
grant select, insert, delete on private.rsvp_campaign_offers to service_role;

create table private.rsvp_campaign_runs (
  id uuid primary key,
  event_id uuid not null references public.events(id) on delete cascade,
  reviewed_event_date date,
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
  -- Preserve the exact five-field acknowledgement, not request bodies or provider secrets.
  confirmation jsonb not null,
  origin_digest bytea not null check (octet_length(origin_digest) = 32),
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
-- A claim requires a live group and its original link or explicit intent to issue. Deleting the
-- event removes the entire queue. No guest names, destinations, tokens or templates.
create table private.rsvp_campaign_attempts (
  campaign_id uuid not null,
  quote_id uuid not null,
  guest_id uuid not null,
  attempt integer not null check (attempt > 0),
  revision uuid not null,
  issue_on_claim boolean not null,
  link_id uuid check (link_id is not null or issue_on_claim),
  guest_updated_at timestamptz not null,
  name_updated_at timestamptz,
  handoff_at timestamptz,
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
        'status', a.status, 'providerMessageId', a.provider_id, 'issueOnClaim', a.issue_on_claim
      ) order by a.guest_id,a.attempt)
      from private.rsvp_campaign_attempts a
      join private.rsvp_campaign_batches b on b.quote_id = a.quote_id
      where a.campaign_id = r.id
    )
  ) from private.rsvp_campaign_runs r where r.event_id = _event_id and r.id = _campaign_id
$$;

-- Only a claimed batch may have left the system. A queued job on such
-- a batch can have an unknown outcome and must not be invited twice.
create index campaign_attempts_guest_idx on private.rsvp_campaign_attempts(guest_id,campaign_id)
  where status in ('queued','sent','delivered','read');

-- A response through any personal link means this is no longer a first invitation.
-- Keep delivery states separate: a public reply is not a provider receipt.
create function private.campaign_has_previous_invitation(_event_id uuid, _guest_id uuid, _except_quote uuid default null)
returns boolean language sql stable security invoker set search_path = pg_catalog
as $$
  select exists (
    select 1 from private.rsvp_campaign_attempts a
    join private.rsvp_campaign_runs r on r.id = a.campaign_id
    join private.rsvp_campaign_batches b on b.campaign_id = a.campaign_id and b.quote_id = a.quote_id
    where r.event_id = _event_id and a.guest_id = _guest_id
      and a.quote_id is distinct from _except_quote
      and b.claimed_at is not null and a.status in ('queued','sent','delivered','read')
  ) or exists (
    select 1 from public.guests g join public.guest_rsvp_links l on l.guest_id = g.id
    where g.id = _guest_id and g.event_id = _event_id and l.last_used_at is not null
  )
$$;

-- Shared across the workspace, unlike private approvals and their costs.
-- Return only current RSVP groups, without phone numbers, receipts or sender details.
create function public.list_campaign_previous_invitations(_actor_id uuid, _event_id uuid)
returns jsonb language plpgsql security invoker set search_path = pg_catalog
as $$
declare
  previous_subject text := current_setting('request.jwt.claim.sub',true);
  result jsonb;
begin
  if _actor_id is null then return null; end if;
  perform set_config('request.jwt.claim.sub',_actor_id::text,true);
  if private.has_event_capability(_event_id,'rsvp_view') is true then
    select coalesce(jsonb_agg(g.id order by g.id),'[]'::jsonb) into result
    from public.guests g
    where g.event_id = _event_id and private.campaign_has_previous_invitation(g.event_id,g.id);
  end if;
  perform set_config('request.jwt.claim.sub',coalesce(previous_subject,''),true);
  return result;
end;
$$;

-- The worker and the final locked claim must apply the same audience rule.
create function private.campaign_selected(
  _draft jsonb, _guest public.guests, _response public.guest_rsvps, _except_quote uuid default null
) returns boolean language sql stable security invoker set search_path = pg_catalog
as $$
  select case
    -- Manual IDs bound the audience even when others match the live filter.
    when _draft->>'selectionKind' in ('manual','manual_not_sent','manual_awaiting_only','manual_unanswered')
      and ((_draft->'manualGuestIds') ? (_guest.id::text)) is not true then false
    when _draft->>'selectionKind' in ('all','manual') then true
    when _draft->>'selectionKind' = 'category' then _guest.group_category = _draft->>'category'
    when _draft->>'selectionKind' = 'side' then _guest.side = _draft->>'side'
    when _draft->>'selectionKind' in ('not_sent','manual_not_sent') then
      _response.sent_at is null and not private.campaign_has_previous_invitation(_guest.event_id,_guest.id,_except_quote)
    -- The left join also includes groups with no RSVP yet. Older drafts include partial replies.
    when _draft->>'selectionKind' in ('awaiting_only','manual_awaiting_only') then
      _response.status is null or _response.status in ('not_sent','sent','awaiting_response')
    when _draft->>'selectionKind' in ('unanswered','manual_unanswered') then
      _response.status is null or _response.status in ('not_sent','sent','awaiting_response','partially_confirmed')
    else false end
$$;

create function private.campaign_can_edit(_event_id uuid, _draft jsonb)
returns boolean language sql stable security invoker set search_path = pg_catalog
as $$
  select private.has_event_capability(_event_id,'rsvp_edit')
    and private.can_edit_event(_event_id)
    and (_draft->>'selectionKind' not in ('category','side')
      or private.has_event_capability(_event_id,'guests_view'))
$$;

-- An organizer may choose a different date in the message. Bind approval to
-- the wedding date seen during review, only for messages that use this field.
create function private.campaign_event_date(_event_id uuid, _draft jsonb)
returns date language sql stable security invoker set search_path = pg_catalog
as $$
  select e.wedding_date from public.events e
  where e.id = _event_id and position('$תאריך_החתונה' in _draft->>'template') > 0
$$;

-- Resolve the whole selection once, in a stable order, without PostgREST's
-- row cap. Only plain manual requires every selected ID. A retained filter
-- deliberately excludes IDs that have since replied or received an invitation.
create function private.campaign_draft_audience(_event_id uuid, _draft jsonb)
returns jsonb language plpgsql stable security invoker set search_path = pg_catalog
as $$
declare
  people jsonb;
begin
  select jsonb_agg(jsonb_build_object(
    'guestId',g.id,'phone',g.phone,'firstName',nme.first_name,
    'guestRevision',extract(epoch from g.updated_at),'fullName',g.full_name,'groupSize',g.group_size,
    'linkId',l.id,'expiresAtMs',floor(extract(epoch from l.expires_at)*1000)::bigint
  ) order by g.id) into people
  from public.guests g
    left join public.guest_rsvps rv on rv.guest_id = g.id
    left join public.guest_recipient_names nme on nme.guest_id = g.id and nme.event_id = _event_id
      and nme.phone_snapshot = g.phone and position('$שם_פרטי' in _draft->>'template') > 0
    left join public.guest_rsvp_links l on l.guest_id = g.id
      and l.revoked_at is null and l.expires_at > statement_timestamp()
  where g.event_id = _event_id and private.campaign_selected(_draft,g,rv);
  if people is null or (_draft->>'selectionKind' = 'manual'
     and jsonb_array_length(people) <> jsonb_array_length(_draft->'manualGuestIds')) then
    raise exception 'CAMPAIGN_INCOMPLETE_SELECTION' using errcode = 'PT409';
  end if;
  return people;
end;
$$;

-- Service-only. The actor comes from server authentication, never the browser body.
-- No bearer links, RSVP details, groups outside the filter or consent assumptions.
create function public.read_campaign_draft_inputs(
  _actor_id uuid, _event_id uuid, _draft_version bigint, _quote_id uuid default null
) returns jsonb language plpgsql security invoker set search_path = pg_catalog
as $$
declare
  previous_subject text := current_setting('request.jwt.claim.sub',true);
  draft_data jsonb;
  people jsonb;
  fingerprint bytea;
  reviewed_date date;
  proposed bigint;
  offer private.rsvp_campaign_offers;
  available integer;
  now_ms bigint := floor(extract(epoch from statement_timestamp())*1000)::bigint;
begin
  select d.draft into draft_data from public.rsvp_campaign_drafts d
    where d.event_id = _event_id and d.version = _draft_version;
  if not found or _actor_id is null then
    raise exception 'CAMPAIGN_DRAFT_UNAVAILABLE' using errcode = 'PT409';
  end if;
  perform set_config('request.jwt.claim.sub',_actor_id::text,true);
  if private.campaign_can_edit(_event_id,draft_data) is not true then
    raise exception 'CAMPAIGN_EDIT_FORBIDDEN' using errcode = '42501';
  end if;
  perform set_config('request.jwt.claim.sub',coalesce(previous_subject,''),true);
  proposed := (extract(epoch from (nullif(draft_data->>'plannedSendLocal','')::timestamp
    at time zone 'Asia/Jerusalem'))*1000)::bigint;
  if proposed <= now_ms then
    raise exception 'CAMPAIGN_PLANNED_TIME_PASSED' using errcode = 'PT409';
  end if;
  people := private.campaign_draft_audience(_event_id,draft_data);
  -- Mirror campaign_active_draft_idx before pricing and again when saving
  -- the offer. Keep existing quote and approval lookups available.
  if _quote_id is null and exists (
    select 1 from private.rsvp_campaign_runs r
    where r.event_id = _event_id and r.draft_version = _draft_version
      and (r.cancelled_at is null or r.has_claims)
  ) then
    raise exception 'CAMPAIGN_DRAFT_ALREADY_RESERVED' using errcode = 'PT409';
  end if;
  reviewed_date := private.campaign_event_date(_event_id,draft_data);
  fingerprint := sha256(convert_to(jsonb_build_array(people,reviewed_date)::text,'UTF8'));
  if _quote_id is not null then
    select o.* into offer from private.rsvp_campaign_offers o
    where o.quote_id = _quote_id and o.event_id = _event_id and o.actor_id = _actor_id
      and o.draft_version = _draft_version and o.sender_source = draft_data->>'senderSource'
      and o.audience_digest = fingerprint and o.expires_ms > now_ms
      and (proposed is null or proposed = o.scheduled_ms);
    if not found then raise exception 'CAMPAIGN_OFFER_CHANGED' using errcode = 'PT409'; end if;
    select c.remaining into available from private.rsvp_campaign_capacity c
      where c.id = offer.capacity_id and c.event_id = _event_id;
  end if;
  return jsonb_build_object(
    'eventId',_event_id,'actorId',_actor_id,'draftVersion',_draft_version,
    'senderSource',draft_data->>'senderSource','template',draft_data->>'template',
    'variables',jsonb_build_object(
      'coupleNames',draft_data->>'coupleNames','venueName',draft_data->>'venueName',
      'weddingDate',draft_data->>'weddingDate'
    ),
    'scheduledAtMs',coalesce(offer.scheduled_ms,proposed,now_ms),
    'recipients',people,'audienceDigest',encode(fingerprint,'hex'),'eventWeddingDate',reviewed_date,
    'offer',case when _quote_id is not null then jsonb_build_object(
      'quoteId',offer.quote_id,'campaignId',offer.campaign_id,'capacityId',offer.capacity_id,
      'senderId',offer.sender_id,'expiresAtMs',offer.expires_ms,'remainingMessages',available,
      'recipientCount',offer.recipient_count,'totalMinor',offer.total_minor,'currency',offer.currency,
      'originDigest',encode(offer.origin_digest,'hex')
    ) end
  );
end;
$$;

-- Re-read after any wait for policy/pricing. Only a current offer may be reviewed.
create function public.save_campaign_offer(
  _actor_id uuid, _event_id uuid, _draft_version bigint, _offer jsonb
) returns boolean language plpgsql security invoker set search_path = pg_catalog
as $$
declare
  inputs jsonb := public.read_campaign_draft_inputs(_actor_id,_event_id,_draft_version);
  n integer := jsonb_array_length(inputs->'recipients');
  planned bigint := (inputs->>'scheduledAtMs')::bigint;
  scheduled bigint := (_offer->>'scheduledAtMs')::bigint;
  now_ms bigint := floor(extract(epoch from statement_timestamp())*1000)::bigint;
begin
  if inputs->>'audienceDigest' is distinct from _offer->>'audienceDigest'
    or n is distinct from (_offer->>'recipientCount')::integer
    or inputs->>'senderSource' is distinct from _offer->>'senderSource'
    or (planned > now_ms and scheduled is distinct from planned)
    or (planned = now_ms and scheduled > now_ms)
    or (_offer->>'expiresAtMs')::bigint <= now_ms
    or not exists (select 1 from private.rsvp_campaign_capacity c
      where c.id = (_offer->>'capacityId')::uuid and c.event_id = _event_id and c.remaining >= n)
  then raise exception 'CAMPAIGN_OFFER_CHANGED' using errcode = 'PT409'; end if;
  insert into private.rsvp_campaign_offers(
    quote_id,event_id,actor_id,draft_version,capacity_id,sender_id,sender_source,
    scheduled_ms,expires_ms,total_minor,currency,recipient_count,origin_digest,audience_digest
  ) values (
    (_offer->>'quoteId')::uuid,_event_id,_actor_id,_draft_version,(_offer->>'capacityId')::uuid,
    (_offer->>'senderId')::uuid,inputs->>'senderSource',scheduled,(_offer->>'expiresAtMs')::bigint,
    (_offer->>'totalMinor')::bigint,_offer->>'currency',n,decode(_offer->>'originDigest','hex'),
    decode(inputs->>'audienceDigest','hex')
  );
  return true;
end;
$$;

-- Recover a missing acknowledgement from the committed reservation, even
-- after the offer expires or the draft is edited. Never reissue links here.
create function public.find_campaign_approval(
  _actor_id uuid, _event_id uuid, _draft_version bigint, _quote_id uuid
) returns uuid language plpgsql security invoker set search_path = pg_catalog
as $$
declare
  previous_subject text := current_setting('request.jwt.claim.sub',true);
  result uuid;
begin
  if _actor_id is null then return null; end if;
  perform set_config('request.jwt.claim.sub',_actor_id::text,true);
  if private.has_event_capability(_event_id,'rsvp_view') is true then
    select r.id into result from private.rsvp_campaign_batches b
    join private.rsvp_campaign_runs r on r.id = b.campaign_id
    where r.event_id = _event_id and r.draft_version = _draft_version
      and b.quote_id = _quote_id and b.actor_id = _actor_id;
  end if;
  perform set_config('request.jwt.claim.sub',coalesce(previous_subject,''),true);
  return result;
end;
$$;

-- History and delayed delivery must agree about the approved set. Newly
-- eligible groups cannot replace removed or changed recipients. The history
-- caller only counts these rows and never returns their contact details.
create function private.campaign_pending_targets(
  _event_id uuid, _campaign_id uuid, _quote_id uuid, _draft jsonb
) returns table (
  guest_id uuid, revision uuid, phone text, first_name text, link_id uuid, expires_at timestamptz
) language sql stable security invoker set search_path = pg_catalog
as $$
  select a.guest_id,a.revision,g.phone,nme.first_name,l.id,l.expires_at
    from private.rsvp_campaign_attempts a
    join public.guests g on g.id = a.guest_id and g.event_id = _event_id
    left join public.guest_recipient_names nme on nme.guest_id = g.id and nme.event_id = _event_id
      and nme.phone_snapshot = g.phone and position('$שם_פרטי' in _draft->>'template') > 0
    left join public.guest_rsvps rv on rv.guest_id = g.id
    left join public.guest_rsvp_links l on l.guest_id = g.id
      and l.revoked_at is null and l.expires_at > statement_timestamp()
    where a.campaign_id = _campaign_id and a.quote_id = _quote_id and a.status = 'queued'
      and a.guest_updated_at = g.updated_at and a.name_updated_at is not distinct from nme.updated_at
      and a.link_id is not distinct from l.id and a.issue_on_claim = (l.id is null)
      and private.campaign_selected(_draft,g,rv)
$$;

-- Recover only the approved targets after a restart, never everyone currently
-- matching the draft. No bearer token, hash, group title or RSVP details leave
-- the database here. This read does not claim work or issue a personal link.
create function public.read_pending_campaign_inputs(
  _event_id uuid, _campaign_id uuid, _quote_id uuid
) returns jsonb language plpgsql security invoker set search_path = pg_catalog
as $$
declare
  reservation record;
  recipients jsonb;
  previous_subject text := current_setting('request.jwt.claim.sub',true);
  now_ms bigint := floor(extract(epoch from statement_timestamp())*1000)::bigint;
begin
  select b.actor_id,b.capacity_id,b.recipient_count,b.confirmation,b.scheduled_ms,b.expires_ms,
      r.sender_id,r.sender_source,r.draft_version,d.draft,c.remaining
    into reservation
    from private.rsvp_campaign_batches b
    join private.rsvp_campaign_runs r on r.id = b.campaign_id
    join private.rsvp_campaign_capacity c on c.id = b.capacity_id and c.event_id = r.event_id
    left join public.rsvp_campaign_drafts d on d.event_id = r.event_id
      and d.version = r.draft_version and d.draft->>'senderSource' = r.sender_source
      and r.reviewed_event_date is not distinct from private.campaign_event_date(r.event_id,d.draft)
    where b.quote_id = _quote_id and r.id = _campaign_id and r.event_id = _event_id
      and r.cancelled_at is null and b.released_at is null and b.claimed_at is null
      and b.scheduled_ms <= now_ms and b.expires_ms > now_ms;
  if not found then return null; end if;
  if reservation.draft is null then
    raise exception 'CAMPAIGN_STALE_DRAFT' using errcode = 'PT409';
  end if;

  perform set_config('request.jwt.claim.sub',reservation.actor_id::text,true);
  if private.campaign_can_edit(_event_id,reservation.draft) is not true then
    raise exception 'CAMPAIGN_EDIT_FORBIDDEN' using errcode = '42501';
  end if;
  perform set_config('request.jwt.claim.sub',coalesce(previous_subject,''),true);

  select jsonb_agg(jsonb_build_object(
      'guestId',t.guest_id,'revision',t.revision,'phone',t.phone,'firstName',t.first_name,
      'linkId',t.link_id,'expiresAtMs',floor(extract(epoch from t.expires_at)*1000)::bigint
    ) order by t.guest_id)
    into recipients
    from private.campaign_pending_targets(_event_id,_campaign_id,_quote_id,reservation.draft) t;

  -- A simultaneous claim may just have issued the links. Its messages belong
  -- exclusively to the winner, not this reader.
  if not exists (
    select 1 from private.rsvp_campaign_batches b where b.quote_id = _quote_id
      and b.released_at is null and b.claimed_at is null
  ) then return null; end if;
  if jsonb_array_length(recipients) is distinct from reservation.recipient_count then
    raise exception 'CAMPAIGN_TARGET_CHANGED' using errcode = 'PT409';
  end if;
  return jsonb_build_object(
    'eventId',_event_id,'campaignId',_campaign_id,'quoteId',_quote_id,
    'actorId',reservation.actor_id,'capacityId',reservation.capacity_id,
    'scheduledAtMs',reservation.scheduled_ms,'expiresAtMs',reservation.expires_ms,
    'confirmation',reservation.confirmation,'remainingMessages',reservation.remaining,
    'draftVersion',reservation.draft_version,'senderSource',reservation.sender_source,
    'senderId',reservation.sender_id,'template',reservation.draft->>'template',
    'variables',jsonb_build_object(
      'coupleNames',reservation.draft->>'coupleNames','venueName',reservation.draft->>'venueName',
      'weddingDate',reservation.draft->>'weddingDate'
    ),'recipients',recipients
  );
end;
$$;

-- All mutations serialize on the campaign row, then capacity. The server must
-- use the verified actor from the approval, never a client-supplied role or ID.
-- Scope auth.uid() to that actor only for the duration of this service invocation
-- so current workspace and subscription rules have a single implementation.
create function public.commit_campaign_batch(
  _actor_id uuid, _capacity_id uuid, _quote jsonb, _claim boolean
)
returns jsonb language plpgsql security invoker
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
  offer private.rsvp_campaign_offers;
  audience jsonb;
  reviewed_date date;
  is_initial boolean;
  already_reserved boolean;
  pending jsonb;
  draft_data jsonb;
  links jsonb := '[]'::jsonb;
  no_claim constant jsonb := '{"committed":false,"links":[]}'::jsonb;
  now_ms bigint;
  previous_subject text := current_setting('request.jwt.claim.sub',true);
begin
  if _actor_id is null or _capacity_id is null or _claim is null or n is null or n = 0
     or eid is null or cid is null or qid is null then
    raise exception 'CAMPAIGN_INVALID_BATCH' using errcode = '22023';
  end if;
  if (_quote->'confirmation') is distinct from jsonb_build_object(
       'confirmed',true,'quoteId',qid,'recipientCount',n,'totalMinor',price,'currency',currency_code
     ) then
    raise exception 'CAMPAIGN_CONFIRMATION_REQUIRED' using errcode = '22023';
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

  if position('$תאריך_החתונה' in draft_data->>'template') > 0 then
    select e.wedding_date into reviewed_date from public.events e where e.id = eid for share;
  end if;

  -- Concurrent identical approvals conflict on both the primary key and the
  -- active-draft index. Only a matching campaign ID may reuse the reservation.
  insert into private.rsvp_campaign_runs(id,event_id,draft_version,sender_id,sender_source,reviewed_event_date)
    values(cid,eid,ver,sender,source_name,reviewed_date) on conflict do nothing;
  is_initial := found;
  select * into run from private.rsvp_campaign_runs r where r.id = cid for update;
  if not found then
    raise exception 'CAMPAIGN_DRAFT_ALREADY_RESERVED' using errcode = 'PT409';
  end if;
  if run.reviewed_event_date is distinct from reviewed_date then
    raise exception 'CAMPAIGN_STALE_DRAFT' using errcode = 'PT409';
  end if;
  if run.event_id <> eid or run.draft_version <> ver or run.sender_source <> source_name
     or run.sender_id is distinct from sender then
    raise exception 'CAMPAIGN_SCOPE_CHANGED' using errcode = 'PT409';
  end if;
  if run.cancelled_at is not null then return no_claim; end if;

  select * into batch from private.rsvp_campaign_batches b where b.quote_id = qid;
  already_reserved := found;
  if already_reserved then
    if batch.campaign_id <> cid or batch.capacity_id <> _capacity_id or batch.actor_id <> _actor_id
       or batch.scheduled_ms is distinct from scheduled or batch.expires_ms is distinct from expires
       or batch.total_minor is distinct from price or batch.currency is distinct from currency_code
       or batch.confirmation is distinct from (_quote->'confirmation')
       or batch.origin_digest is distinct from decode(_quote->>'originDigest','hex')
       or batch.recipient_count <> n then
      raise exception 'CAMPAIGN_QUOTE_CHANGED' using errcode = 'PT409';
    end if;
    if not _claim or batch.claimed_at is not null or batch.released_at is not null then
      return no_claim;
    end if;
  end if;

  -- Do not wait on a guest answering their invitation. A busy row aborts the
  -- whole operation, never a subset. Identity writes also take the guest lock.
  -- Lock the guest even when it has no link. issue_guest_rsvp_link uses
  -- the same row lock, so a competing issue cannot replace a link silently.
  perform 1 from jsonb_to_recordset(targets) x("guestId" uuid)
    join public.guests g on g.id = x."guestId" and g.event_id = eid
    order by g.id for update of g nowait;
  perform 1 from jsonb_to_recordset(targets) x("guestId" uuid)
    join public.guests g on g.id = x."guestId" and g.event_id = eid
    join public.guest_rsvp_links l on l.guest_id = g.id and l.revoked_at is null
    order by g.id for share of l nowait;

  -- Resolve again after acquiring the locks. Phone, name and bearer token
  -- proofs are transient. Keep only revision timestamps and opaque IDs.
  select jsonb_agg(to_jsonb(t)) into pending from (
    select g.id as guest_id,g.updated_at as guest_updated_at,l.id as link_id,
           nme.updated_at as name_updated_at,l.expires_at,x.revision,x.attempt,
           coalesce(x."issueOnClaim",false) as issue_on_claim
    from jsonb_to_recordset(targets) as x("guestId" uuid,revision uuid,attempt int,
      "linkDigest" text,"phoneDigest" text,"nameDigest" text,"issueOnClaim" boolean)
    join public.guests g on g.id = x."guestId" and g.event_id = eid
    left join public.guest_rsvp_links l on l.guest_id = g.id and l.revoked_at is null
      and l.expires_at > clock_timestamp()
    left join public.guest_recipient_names nme on nme.guest_id = g.id and nme.event_id = eid
      and g.phone = nme.phone_snapshot and position('$שם_פרטי' in draft_data->>'template') > 0
    left join public.guest_rsvps rv on rv.guest_id = g.id
    where case when x."issueOnClaim" is true then l.id is null and x."linkDigest" is null
               else l.token_hash = decode(x."linkDigest",'hex') end
      and sha256(convert_to(g.phone,'UTF8')) = decode(x."phoneDigest",'hex')
      and (position('$שם_פרטי' in draft_data->>'template') = 0
        or sha256(convert_to(nme.first_name,'UTF8')) = decode(x."nameDigest",'hex'))
      and private.campaign_selected(draft_data,g,rv)
  ) t;
  if jsonb_array_length(pending) is distinct from n or
     (select count(distinct j->>'guest_id') from jsonb_array_elements(pending) j) <> n then
    raise exception 'CAMPAIGN_TARGET_MISMATCH' using errcode = '22023';
  end if;
  if already_reserved then
    if exists (
      select 1 from jsonb_populate_recordset(null::private.rsvp_campaign_attempts,pending) p
      left join private.rsvp_campaign_attempts a on a.quote_id = qid and a.guest_id = p.guest_id
      where a.guest_id is null or a.status <> 'queued' or a.link_id is distinct from p.link_id
        or a.issue_on_claim is distinct from p.issue_on_claim
        or a.revision is distinct from p.revision or a.attempt is distinct from p.attempt
        or a.guest_updated_at <> p.guest_updated_at or a.name_updated_at is distinct from p.name_updated_at
    ) then raise exception 'CAMPAIGN_TARGET_CHANGED' using errcode = 'PT409'; end if;
  else
    if exists (
      select 1 from jsonb_populate_recordset(null::private.rsvp_campaign_attempts,pending) p
      left join lateral (
        select a.status,a.revision,a.attempt,a.guest_updated_at,a.name_updated_at,a.link_id
        from private.rsvp_campaign_attempts a
        where a.campaign_id = cid and a.guest_id = p.guest_id
        order by a.attempt desc limit 1
      ) prior on true
      where case when is_initial then p.attempt is distinct from 1
        else prior.status is distinct from 'failed' or p.revision is distinct from prior.revision
          or p.attempt is distinct from prior.attempt+1
          -- New consent and price do not let a retry change the original invitation.
          -- A first claim that issued a link has its concrete ID by this point.
          or p.guest_updated_at is distinct from prior.guest_updated_at
          or p.name_updated_at is distinct from prior.name_updated_at
          or p.link_id is distinct from prior.link_id end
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
  if private.campaign_can_edit(eid,draft_data) is not true then
    raise exception 'CAMPAIGN_EDIT_FORBIDDEN' using errcode = '42501';
  end if;

  -- Initial approval must cover every currently selected group. For a
  -- scheduled reservation and for retries, only the original targets apply.
  if is_initial then
    audience := private.campaign_draft_audience(eid,draft_data);
    if jsonb_array_length(audience) <> n then
      raise exception 'CAMPAIGN_INCOMPLETE_SELECTION' using errcode = 'PT409';
    end if;
    select o.* into offer from private.rsvp_campaign_offers o where o.quote_id = qid;
    if found then
      if offer.actor_id <> _actor_id or offer.event_id <> eid or offer.campaign_id <> cid
        or offer.draft_version <> ver or offer.sender_source <> source_name or offer.sender_id <> sender
        or offer.scheduled_ms <> scheduled or offer.expires_ms <> expires
        or offer.total_minor <> price or offer.currency <> currency_code or offer.recipient_count <> n
        or offer.capacity_id <> _capacity_id
        or offer.origin_digest is distinct from decode(_quote->>'originDigest','hex')
        or offer.audience_digest <> sha256(convert_to(jsonb_build_array(audience,reviewed_date)::text,'UTF8'))
        or (nullif(draft_data->>'plannedSendLocal','') is not null and (_claim or scheduled <= now_ms))
      then raise exception 'CAMPAIGN_OFFER_CHANGED' using errcode = 'PT409'; end if;
    end if;
  end if;

  if not already_reserved then
    insert into private.rsvp_campaign_batches(
      quote_id,campaign_id,capacity_id,actor_id,scheduled_ms,expires_ms,total_minor,currency,
      recipient_count,confirmation,origin_digest
    ) values (qid,cid,_capacity_id,_actor_id,scheduled,expires,price,currency_code,n,
      _quote->'confirmation',decode(_quote->>'originDigest','hex'));
    insert into private.rsvp_campaign_attempts(
      campaign_id,quote_id,guest_id,attempt,revision,link_id,guest_updated_at,name_updated_at,issue_on_claim
    ) select cid,qid,p.guest_id,p.attempt,p.revision,p.link_id,p.guest_updated_at,p.name_updated_at,p.issue_on_claim
      from jsonb_populate_recordset(null::private.rsvp_campaign_attempts,pending) p;
  end if;
  if _claim then
    -- Issue only after the entire audience, price, quota and access checks pass.
    -- This invokes the existing RSVP issuer with the verified approver. A failed
    -- attempt rolls back the whole batch including any newly issued links and audit.
    select coalesce(jsonb_agg(jsonb_build_object(
      'guestId',issued.guest_id,'token',issued.token,
      'expiresAtMs',floor(extract(epoch from issued.expires_at)*1000)::bigint
    )), '[]'::jsonb) into links
    from (
      select a.guest_id from private.rsvp_campaign_attempts a
      where a.quote_id = qid and a.issue_on_claim and a.link_id is null
    ) intended
    cross join lateral public.issue_guest_rsvp_link(intended.guest_id) issued;
    update private.rsvp_campaign_attempts a set link_id = l.id
      from public.guest_rsvp_links l
      where a.quote_id = qid and a.issue_on_claim and a.link_id is null
        and l.guest_id = a.guest_id and l.revoked_at is null;
    if jsonb_array_length(links) <> (
      select count(*) from private.rsvp_campaign_attempts a where a.quote_id = qid and a.issue_on_claim
    ) or exists (
      select 1 from private.rsvp_campaign_attempts a
      left join public.guest_rsvp_links l on l.id = a.link_id and l.guest_id = a.guest_id
      where a.quote_id = qid and (l.id is null or l.revoked_at is not null or l.expires_at <= clock_timestamp())
    ) or expires <= floor(extract(epoch from clock_timestamp())*1000)::bigint then
      raise exception 'CAMPAIGN_LINK_ISSUE_FAILED' using errcode = 'PT409';
    end if;
    update private.rsvp_campaign_runs set has_claims = true where id = cid and not has_claims;
    update private.rsvp_campaign_batches set claimed_at = clock_timestamp() where quote_id = qid;
  end if;
  perform set_config('request.jwt.claim.sub', coalesce(previous_subject,''), true);
  return jsonb_build_object('committed',true,'links',links);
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

-- Both the counters and the on-demand breakdown use the last attempt per
-- group. A scheduled retry must not inherit the earlier batch's claim.
create function private.campaign_last_deliveries(_campaign_id uuid)
returns table (guest_id uuid, attempt integer, state text, attempts_total bigint)
language sql stable security invoker set search_path = pg_catalog
as $$
  select distinct on (a.guest_id) a.guest_id, a.attempt,
    case when a.status <> 'queued' then a.status
         when batch.claimed_at is null then 'scheduled'
         when a.provider_id is null then 'unconfirmed'
         else 'accepted' end,
    count(*) over ()
  from private.rsvp_campaign_attempts a
  join private.rsvp_campaign_batches batch on batch.quote_id = a.quote_id
  where a.campaign_id = _campaign_id
  order by a.guest_id, a.attempt desc
$$;

-- Match an original approval from this actor's history, with current RSVP
-- access. A removed group still contributes to the totals, anonymously.
create function public.list_campaign_delivery_details(
  _actor_id uuid, _event_id uuid, _draft_version bigint, _quote_id uuid
) returns jsonb language plpgsql security invoker set search_path = pg_catalog
as $$
declare
  run_id uuid := public.find_campaign_approval(_actor_id,_event_id,_draft_version,_quote_id);
  previous_subject text := current_setting('request.jwt.claim.sub',true);
  result jsonb;
begin
  if run_id is null or not exists (
    select 1 from private.rsvp_campaign_attempts first_job
    where first_job.campaign_id = run_id and first_job.quote_id = _quote_id and first_job.attempt = 1
  ) then return null; end if;
  -- Only identify mismatches for an editable, current, unclaimed approval.
  -- Use the worker's own selection, in the same snapshot as the delivery rows.
  perform set_config('request.jwt.claim.sub',_actor_id::text,true);
  with reviewable as materialized (
    select d.draft
    from private.rsvp_campaign_runs r
    join private.rsvp_campaign_batches b on b.campaign_id = r.id and b.quote_id = _quote_id
    join public.rsvp_campaign_drafts d on d.event_id = r.event_id and d.version = r.draft_version
      and d.draft->>'senderSource' = r.sender_source
      and r.reviewed_event_date is not distinct from private.campaign_event_date(r.event_id,d.draft)
    where r.id = run_id and r.event_id = _event_id and b.actor_id = _actor_id
      and not r.has_claims and r.cancelled_at is null
      and b.claimed_at is null and b.released_at is null
      and b.expires_ms > floor(extract(epoch from statement_timestamp())*1000)::bigint
      and private.campaign_can_edit(r.event_id,d.draft)
  ), eligible as (
    select t.guest_id from reviewable d
    cross join lateral private.campaign_pending_targets(_event_id,run_id,_quote_id,d.draft) t
  )
    select jsonb_agg(jsonb_build_object(
      'guestId', g.id, 'attempt', job.attempt, 'state', job.state
    ) || case when exists (select 1 from reviewable) and e.guest_id is null
              then '{"needsReview":true}'::jsonb else '{}'::jsonb end
      order by job.guest_id) into result
    from private.campaign_last_deliveries(run_id) job
    left join public.guests g on g.id = job.guest_id and g.event_id = _event_id
    left join eligible e on e.guest_id = job.guest_id;
  perform set_config('request.jwt.claim.sub',coalesce(previous_subject,''),true);
  return result;
end;
$$;

-- One entry per approved campaign, independent of the current editable draft
-- and of temporary price offers. Aggregate only the last attempt per guest.
create function public.list_campaign_approvals(_actor_id uuid, _event_id uuid)
returns jsonb language plpgsql security invoker set search_path = pg_catalog
as $$
declare
  previous_subject text := current_setting('request.jwt.claim.sub',true);
  result jsonb;
begin
  if _actor_id is null then return null; end if;
  perform set_config('request.jwt.claim.sub',_actor_id::text,true);
  if private.has_event_capability(_event_id,'rsvp_view') is true then
    select coalesce(jsonb_agg(jsonb_build_object(
      'quoteId', b.quote_id, 'draftVersion', r.draft_version, 'senderSource', r.sender_source,
      'blockedBy', case
        when r.has_claims or r.cancelled_at is not null then null
        when b.expires_ms <= floor(extract(epoch from statement_timestamp())*1000)::bigint then 'expired'
        when d.draft is null then 'draft'
        when private.campaign_can_edit(r.event_id,d.draft) is not true then 'access'
        when (select count(*) from private.campaign_pending_targets(r.event_id,r.id,b.quote_id,d.draft))
          <> b.recipient_count then 'recipients'
      end,
      'status', jsonb_build_object(
        'claimed', r.has_claims, 'cancelled', r.cancelled_at is not null,
        'scheduledAtMs', b.scheduled_ms, 'recipients', b.recipient_count,
        'attempts', totals.attempts, 'counts', totals.counts,
        'queuedBreakdown', totals.queued_breakdown
      )
    ) order by b.reserved_at desc, b.quote_id), '[]'::jsonb) into result
    from private.rsvp_campaign_runs r
    join private.rsvp_campaign_batches b on b.campaign_id = r.id
    left join public.rsvp_campaign_drafts d on d.event_id = r.event_id
      and d.version = r.draft_version and d.draft->>'senderSource' = r.sender_source
      and r.reviewed_event_date is not distinct from private.campaign_event_date(r.event_id,d.draft)
    cross join lateral (
      select max(attempts_total) as attempts, jsonb_build_object(
        'queued', count(*) filter (where state in ('scheduled','unconfirmed','accepted')),
        'sent', count(*) filter (where state = 'sent'),
        'delivered', count(*) filter (where state = 'delivered'),
        'read', count(*) filter (where state = 'read'),
        'failed', count(*) filter (where state = 'failed'),
        'cancelled', count(*) filter (where state = 'cancelled')
      ) as counts, jsonb_build_object(
        'scheduled', count(*) filter (where state = 'scheduled'),
        'unconfirmed', count(*) filter (where state = 'unconfirmed'),
        'accepted', count(*) filter (where state = 'accepted')
      ) as queued_breakdown
      from private.campaign_last_deliveries(r.id)
    ) totals
    where r.event_id = _event_id and b.actor_id = _actor_id
      and exists (select 1 from private.rsvp_campaign_attempts first_job
                  where first_job.quote_id = b.quote_id and first_job.attempt = 1);
  end if;
  perform set_config('request.jwt.claim.sub',coalesce(previous_subject,''),true);
  return result;
end;
$$;

-- Use the same run lock as commit_campaign_batch. The operator's stop/release
-- primitive must never be exposed to a caller after any work has been claimed.
create function public.cancel_campaign_approval(
  _actor_id uuid, _event_id uuid, _draft_version bigint, _quote_id uuid
) returns boolean language plpgsql security invoker set search_path = pg_catalog
as $$
declare
  previous_subject text := current_setting('request.jwt.claim.sub',true);
  target uuid;
  changed boolean := false;
begin
  select r.id into target from private.rsvp_campaign_runs r
    join private.rsvp_campaign_batches b on b.campaign_id = r.id
    where r.event_id = _event_id and r.draft_version = _draft_version
      and b.quote_id = _quote_id and b.actor_id = _actor_id
      and not r.has_claims and r.cancelled_at is null
      and b.claimed_at is null and b.released_at is null
    for update of r;
  if target is null then return false; end if;
  perform set_config('request.jwt.claim.sub',_actor_id::text,true);
  if private.has_event_capability(_event_id,'rsvp_view')
    and private.has_event_capability(_event_id,'rsvp_edit')
    and private.can_edit_event(_event_id) then
    changed := public.cancel_campaign_queue(_event_id,target);
  end if;
  perform set_config('request.jwt.claim.sub',coalesce(previous_subject,''),true);
  return changed;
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
  delete from private.rsvp_campaign_offers where quote_id in (
    select o.quote_id from private.rsvp_campaign_offers o
    where o.expires_ms <= floor(extract(epoch from statement_timestamp())*1000)::bigint
    order by o.expires_ms,o.quote_id limit _limit
  );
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
      b.scheduled_ms as "scheduledAtMs", b.expires_ms as "expiresAtMs", b.confirmation
    from private.rsvp_campaign_batches b
    join private.rsvp_campaign_runs r on r.id = b.campaign_id
    where r.cancelled_at is null and b.released_at is null and b.claimed_at is null
      and (_after_ms is null or (b.scheduled_ms,b.quote_id) > (_after_ms,_after_quote))
      and b.scheduled_ms <= floor(extract(epoch from statement_timestamp())*1000)::bigint
      and b.expires_ms > floor(extract(epoch from statement_timestamp())*1000)::bigint
    order by b.scheduled_ms,b.quote_id limit greatest(_limit,0)
  ) due
$$;

-- A claimed batch can wait behind slower calls. Recheck this one attempt
-- immediately before submission, excluding only its own claim from not_sent.
-- Mark the first successful check so late recipients have their own window
-- for callbacks racing the provider response. Rechecks cannot extend it.
create function public.can_submit_campaign_attempt(
  _actor_id uuid, _event_id uuid, _campaign_id uuid, _quote_id uuid,
  _guest_id uuid, _attempt integer, _revision uuid
) returns boolean language plpgsql security invoker set search_path = pg_catalog
as $$
declare
  previous_subject text := current_setting('request.jwt.claim.sub',true);
  permitted boolean;
begin
  if _actor_id is null then return false; end if;
  perform set_config('request.jwt.claim.sub',_actor_id::text,true);
  update private.rsvp_campaign_attempts a
    set handoff_at = coalesce(a.handoff_at, clock_timestamp())
    from private.rsvp_campaign_batches b
    join private.rsvp_campaign_runs r on r.id = b.campaign_id and r.event_id = _event_id
    join public.rsvp_campaign_drafts d on d.event_id = r.event_id and d.version = r.draft_version
    join public.guests g on g.event_id = r.event_id and g.id = _guest_id
    join public.guest_rsvp_links l on l.guest_id = g.id
    left join public.guest_rsvps rv on rv.guest_id = g.id
    left join public.guest_recipient_names n on n.guest_id = g.id and n.event_id = g.event_id
      and n.phone_snapshot = g.phone and position('$שם_פרטי' in d.draft->>'template') > 0
    where a.campaign_id = _campaign_id and a.quote_id = _quote_id and b.actor_id = _actor_id
      and b.campaign_id = a.campaign_id and b.quote_id = a.quote_id and l.id = a.link_id
      and a.guest_id = _guest_id and a.attempt = _attempt and a.revision = _revision
      and a.status = 'queued' and a.provider_id is null
      and b.claimed_at is not null and b.released_at is null and r.cancelled_at is null
      and b.expires_ms > extract(epoch from clock_timestamp()) * 1000
      and l.revoked_at is null and l.expires_at > clock_timestamp()
      and a.guest_updated_at = g.updated_at and a.name_updated_at is not distinct from n.updated_at
      and d.draft->>'senderSource' = r.sender_source
      and r.reviewed_event_date is not distinct from private.campaign_event_date(r.event_id,d.draft)
      and private.campaign_can_edit(_event_id, d.draft)
      and private.campaign_selected(d.draft, g, rv, _quote_id);
  permitted := found;
  perform set_config('request.jwt.claim.sub',coalesce(previous_subject,''),true);
  return permitted;
end;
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

-- Service-only, after signature, freshness and sender mapping checks. Look up
-- the original attempt by its unique provider ID, never by a recipient phone.
-- Lock in stable order for overlapping callbacks, preserving the provider's
-- order for multiple events on a single message within the same request.
create function public.apply_campaign_delivery_receipts(_receipts jsonb)
returns boolean language plpgsql security invoker set search_path = pg_catalog
as $$
declare
  receipt record;
  acknowledged boolean := true;
begin
  if _receipts is null or jsonb_typeof(_receipts) <> 'array' then
    raise exception 'Invalid delivery receipts' using errcode='22023';
  end if;
  for receipt in
    with incoming as (
      select (v->>'senderId')::uuid as sender_id, v->>'providerMessageId' as provider_id,
        v->>'status' as next_status, position
      from jsonb_array_elements(_receipts) with ordinality as items(v,position)
    )
    select i.*, a.campaign_id, a.guest_id, a.attempt, r.event_id,
      case when a.provider_id is null then exists (
        select 1 from private.rsvp_campaign_runs pending_run
        join private.rsvp_campaign_batches b on b.campaign_id=pending_run.id
        join private.rsvp_campaign_attempts pending on pending.quote_id=b.quote_id
        -- A provider timeout can leave a claimed job unbound indefinitely.
        -- Only a recent handoff should defer unrelated callbacks on a shared number.
        where pending_run.sender_id=i.sender_id
          and b.claimed_at is not null
          and coalesce(pending.handoff_at,b.claimed_at) >= statement_timestamp() - interval '5 minutes'
          and pending.status='queued' and pending.provider_id is null
      ) else false end as may_be_early
    from incoming i
    left join private.rsvp_campaign_attempts a on a.provider_id=i.provider_id
    left join private.rsvp_campaign_runs r on r.id=a.campaign_id and r.sender_id=i.sender_id
    order by i.provider_id, i.position
  loop
    if receipt.sender_id is null or receipt.provider_id is null
       or char_length(receipt.provider_id) not between 1 and 512
       or receipt.provider_id ~ '[[:space:][:cntrl:]]'
       or receipt.next_status is null or receipt.next_status not in ('sent','delivered','read','failed') then
      raise exception 'Invalid delivery receipt' using errcode='22023';
    end if;
    if receipt.may_be_early then
      -- A claimed job may still be recording the send response. Request a
      -- provider callback retry, never a second outbound message.
      acknowledged := false;
    elsif receipt.event_id is not null then
      perform public.transition_campaign_attempt(receipt.event_id,receipt.campaign_id,
        receipt.guest_id,receipt.attempt,receipt.next_status,receipt.provider_id);
    end if;
  end loop;
  return acknowledged;
end;
$$;

revoke all on function
  private.campaign_last_deliveries(uuid), public.list_campaign_delivery_details(uuid,uuid,bigint,uuid),
  private.campaign_pending_targets(uuid,uuid,uuid,jsonb),
  private.campaign_has_previous_invitation(uuid,uuid,uuid), public.list_campaign_previous_invitations(uuid,uuid),
  public.can_submit_campaign_attempt(uuid,uuid,uuid,uuid,uuid,integer,uuid),
  public.list_campaign_approvals(uuid,uuid),
  public.cancel_campaign_approval(uuid,uuid,bigint,uuid),
  public.find_campaign_approval(uuid,uuid,bigint,uuid),
  private.campaign_draft_audience(uuid,jsonb),
  public.read_campaign_draft_inputs(uuid,uuid,bigint,uuid),
  public.save_campaign_offer(uuid,uuid,bigint,jsonb),
  private.campaign_selected(jsonb,public.guests,public.guest_rsvps,uuid),
  private.campaign_event_date(uuid,jsonb),private.campaign_can_edit(uuid,jsonb),public.read_pending_campaign_inputs(uuid,uuid,uuid),
  public.read_campaign_queue(uuid,uuid),public.commit_campaign_batch(uuid,uuid,jsonb,boolean),
  private.release_campaign_batch(uuid,uuid),public.cancel_campaign_queue(uuid,uuid),
  public.expire_campaign_batches(integer),public.list_pending_campaign_batches(integer,bigint,uuid),
  public.transition_campaign_attempt(uuid,uuid,uuid,integer,text,text),
  public.apply_campaign_delivery_receipts(jsonb)
  from public,anon,authenticated;
grant execute on function
  private.campaign_last_deliveries(uuid), public.list_campaign_delivery_details(uuid,uuid,bigint,uuid),
  private.campaign_pending_targets(uuid,uuid,uuid,jsonb),
  private.campaign_has_previous_invitation(uuid,uuid,uuid), public.list_campaign_previous_invitations(uuid,uuid),
  public.can_submit_campaign_attempt(uuid,uuid,uuid,uuid,uuid,integer,uuid),
  public.list_campaign_approvals(uuid,uuid),
  public.cancel_campaign_approval(uuid,uuid,bigint,uuid),
  public.find_campaign_approval(uuid,uuid,bigint,uuid),
  private.campaign_draft_audience(uuid,jsonb),
  public.read_campaign_draft_inputs(uuid,uuid,bigint,uuid),
  public.save_campaign_offer(uuid,uuid,bigint,jsonb),
  private.campaign_selected(jsonb,public.guests,public.guest_rsvps,uuid),
  private.campaign_event_date(uuid,jsonb),private.campaign_can_edit(uuid,jsonb),public.read_pending_campaign_inputs(uuid,uuid,uuid),
  public.read_campaign_queue(uuid,uuid),public.commit_campaign_batch(uuid,uuid,jsonb,boolean),
  private.release_campaign_batch(uuid,uuid),public.cancel_campaign_queue(uuid,uuid),
  public.expire_campaign_batches(integer),public.list_pending_campaign_batches(integer,bigint,uuid),
  public.transition_campaign_attempt(uuid,uuid,uuid,integer,text,text),
  public.apply_campaign_delivery_receipts(jsonb)
  to service_role;
notify pgrst,'reload schema';
commit;
