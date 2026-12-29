-- Hide previous dietary notes from the public link while collection is off.
-- Preserve the stored response and the existing function grants.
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
    e.event_name,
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
