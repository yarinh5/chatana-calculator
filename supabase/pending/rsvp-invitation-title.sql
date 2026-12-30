-- Proposal only. Review against the live definition before making a migration.
-- An invitation URL or its personal code must not become a shared event title.
-- Match containsPersonalRsvpLink from src/lib/rsvp-campaign.ts.
-- Keep legacy data, registration and unrelated updates (including date changes) intact.
create or replace function private.guard_event_invitation_title()
returns trigger
language plpgsql
security invoker
set search_path = pg_catalog
as $$
begin
  if new.event_name collate "C" ~* '(/|%2f)rsvp(/|%2f)[^[:space:]]+|(^|[^A-Za-z0-9_-])[A-Za-z0-9_-]{43}([^A-Za-z0-9_-]|$)' then
    raise exception using errcode = '23514', message = 'PRIVATE_RSVP_LINK_IN_EVENT_TITLE';
  end if;
  return new;
end;
$$;

revoke all on function private.guard_event_invitation_title() from public, anon, authenticated;
create trigger guard_event_invitation_title
before update of event_name on public.events
for each row when (old.event_name is distinct from new.event_name)
execute function private.guard_event_invitation_title();

-- Keep the existing public RPC contract, token checks, dietary masking and grants.
-- Avoid exposing an unsafe legacy title even to a caller outside the web application.
create or replace function public.get_public_rsvp(_token text)
returns table (
  event_name text,
  wedding_date date,
  guest_name text,
  group_size integer,
  status public.rsvp_status,
  confirmed_count integer,
  note text,
  dietary_notes text,
  rsvp_collect_dietary boolean,
  expires_at timestamptz,
  link_status text,
  can_submit boolean
)
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select
    case when e.event_name collate "C" ~* '(/|%2f)rsvp(/|%2f)[^[:space:]]+|(^|[^A-Za-z0-9_-])[A-Za-z0-9_-]{43}([^A-Za-z0-9_-]|$)'
      then 'החתונה שלנו' else e.event_name end,
    e.wedding_date,
    g.full_name,
    g.group_size,
    coalesce(r.status, 'not_sent'::public.rsvp_status),
    r.confirmed_count,
    r.note,
    case when gs.rsvp_collect_dietary then r.dietary_notes end,
    coalesce(gs.rsvp_collect_dietary, false),
    gl.expires_at,
    case
      when not private.event_subscription_allows_rsvp(g.event_id) then 'subscription_expired'
      else 'active'
    end,
    private.event_subscription_allows_rsvp(g.event_id)
  from public.guest_rsvp_links gl
  join public.guests g on g.id = gl.guest_id
  join public.events e on e.id = g.event_id
  left join public.guest_settings gs on gs.event_id = g.event_id
  left join public.guest_rsvps r on r.guest_id = g.id
  where private.is_valid_rsvp_token(_token)
    and gl.token_hash = private.hash_rsvp_token(_token)
    and gl.revoked_at is null
    and gl.expires_at > now()
  limit 1
$$;
