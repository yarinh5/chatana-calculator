set local lock_timeout = '1s';
set local statement_timeout = '10s';

-- Take the same parent lock as both existing writers, even before the first
-- answer exists. Read the answer in a subsequent statement after any wait.
-- Only compare what this form could see, never hidden dietary notes or tokens.
create function private.check_rsvp_reply(_guest_id uuid, _expected jsonb, _public_form boolean)
returns void
language plpgsql
security invoker
set search_path = pg_catalog
as $$
declare
  target_event uuid;
  group_size integer;
  collect boolean;
  reply public.guest_rsvps;
  current_reply jsonb;
begin
  select g.event_id, g.group_size into target_event, group_size
  from public.guests g where g.id = _guest_id for update;
  if not found then
    raise exception 'RSVP_LINK_INVALID';
  end if;

  select gs.rsvp_collect_dietary into collect
  from public.guest_settings gs where gs.event_id = target_event for share;
  select r.* into reply
  from public.guest_rsvps r where r.guest_id = _guest_id for update;

  -- Recording a contact or reminder is not a change of answer for the guest.
  current_reply := jsonb_build_object(
    'group_size', group_size,
    'status', case when _public_form and reply.confirmed_count is null then null
                   else coalesce(reply.status, 'not_sent'::public.rsvp_status) end,
    'confirmed_count', reply.confirmed_count,
    'note', reply.note,
    'rsvp_collect_dietary', coalesce(collect, false),
    'dietary_notes', case when collect then reply.dietary_notes end
  );
  if current_reply is distinct from _expected then
    raise exception 'RSVP_REPLY_CHANGED' using errcode = 'PT409';
  end if;
end;
$$;
revoke all on function private.check_rsvp_reply(uuid, jsonb, boolean) from public, anon, authenticated, service_role;

-- Additive entry points keep deployed clients compatible. Reuse the existing
-- writers in the same transaction for validation, access checks and auditing.
create function public.set_guest_rsvp_state_if_current(
  _guest_id uuid, _expected jsonb, _status public.rsvp_status,
  _confirmed_count integer default null, _note text default null, _dietary_notes text default null
)
returns table (guest_id uuid)
language plpgsql
security definer
set search_path = pg_catalog
as $$
begin
  perform private.assert_guest_rsvp_access(_guest_id, 'rsvp_edit', true);
  perform private.check_rsvp_reply(_guest_id, _expected, false);
  return query
    select saved.guest_id from public.set_guest_rsvp_state(
      _guest_id, _status, _confirmed_count, _note, _dietary_notes
    ) saved;
end;
$$;
revoke all on function public.set_guest_rsvp_state_if_current(uuid, jsonb, public.rsvp_status, integer, text, text) from public, anon;
grant execute on function public.set_guest_rsvp_state_if_current(uuid, jsonb, public.rsvp_status, integer, text, text) to authenticated, service_role;

create function public.submit_public_rsvp_if_current(
  _token text, _expected jsonb, _confirmed_count integer,
  _note text default null, _dietary_notes text default null
)
returns table (status public.rsvp_status, confirmed_count integer, note text, dietary_notes text)
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  target_guest uuid;
begin
  -- Lock the guest first, as issue/revoke do. Revalidate the link after
  -- waiting. A legacy submit may already hold the link and need this guest,
  -- so fail that contention without waiting in the opposite order.
  if private.is_valid_rsvp_token(_token) is not true then
    raise exception 'RSVP_LINK_INVALID';
  end if;
  select g.id into target_guest
  from public.guest_rsvp_links gl
  join public.guests g on g.id = gl.guest_id
  where gl.token_hash = private.hash_rsvp_token(_token)
    and gl.revoked_at is null and gl.expires_at > now()
  for update of g;
  if not found then
    raise exception 'RSVP_LINK_INVALID';
  end if;
  perform 1 from public.guest_rsvp_links gl
  where gl.guest_id = target_guest and gl.token_hash = private.hash_rsvp_token(_token)
    and gl.revoked_at is null and gl.expires_at > clock_timestamp()
  for update nowait;
  if not found then
    raise exception 'RSVP_LINK_INVALID';
  end if;
  if not exists (
    select 1 from public.guests g where g.id = target_guest
      and private.event_subscription_allows_rsvp(g.event_id)
  ) then
    raise exception 'RSVP_SUBSCRIPTION_EXPIRED';
  end if;
  perform private.check_rsvp_reply(target_guest, _expected, true);
  perform public.submit_public_rsvp(_token, _confirmed_count, _note, _dietary_notes);
  -- Return the actual, masked baseline for another edit if a later read fails.
  return query
    select saved.status, saved.confirmed_count, saved.note, saved.dietary_notes
    from public.get_public_rsvp(_token) saved;
end;
$$;
revoke all on function public.submit_public_rsvp_if_current(text, jsonb, integer, text, text) from public;
grant execute on function public.submit_public_rsvp_if_current(text, jsonb, integer, text, text) to anon, authenticated, service_role;
