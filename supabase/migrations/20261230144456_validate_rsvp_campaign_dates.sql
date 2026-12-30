-- Reject impossible dates on new writes without rewriting stored drafts.
-- Guard dated campaign link replacement against concurrent event changes.
-- Existing signatures, grants, ownership, role checks and version checks stay intact.
set local lock_timeout = '1s';
set local statement_timeout = '10s';

create or replace function public.save_workspace_rsvp_campaign_draft(
  _event_id uuid, _expected_version bigint, _draft jsonb
)
returns table (version bigint, updated_at timestamptz)
language plpgsql security definer
set search_path = pg_catalog, public
as $$
declare
  clean_draft jsonb;
  proposed text := coalesce(_draft ->> 'plannedSendLocal', '');
  local_time timestamp;
  instant timestamptz;
  manual_ids jsonb;
  next_version bigint;
  next_updated_at timestamptz;
begin
  if (select auth.uid()) is null
     or not private.has_event_capability(_event_id, 'rsvp_edit')
     or not private.can_edit_event(_event_id) then
    raise exception 'RSVP_CAMPAIGN_EDIT_FORBIDDEN' using errcode = '42501';
  end if;
  if jsonb_typeof(_draft) is distinct from 'object'
     or coalesce(_draft ->> 'selectionKind', '') not in
       ('all', 'not_sent', 'awaiting_only', 'unanswered', 'manual', 'category', 'side',
        'manual_not_sent', 'manual_awaiting_only', 'manual_unanswered')
     or coalesce(_draft ->> 'senderSource', '') not in ('central', 'couple')
     or coalesce(_draft ->> 'side', '') not in ('חתן', 'כלה', 'משותף')
     or jsonb_typeof(_draft -> 'manualGuestIds') is distinct from 'array'
     or length(coalesce(_draft ->> 'category', '')) > 120
     or length(coalesce(_draft ->> 'coupleNames', '')) > 160
     or length(coalesce(_draft ->> 'venueName', '')) > 160
     or length(coalesce(_draft ->> 'template', '')) not between 1 and 4000
     or position('$קישור' in coalesce(_draft ->> 'template', '')) = 0
     or exists (
       select 1 from unnest(array['category','template','venueName','coupleNames']) as fields(k)
       where (k = 'template' or _draft ? k) and (
         jsonb_typeof(_draft -> k) is distinct from 'string'
         or (_draft ->> k) ~* '(/|%2f)rsvp(/|%2f)[^[:space:]]+'
         or (_draft ->> k) ~ '(^|[^A-Za-z0-9_-])[A-Za-z0-9_-]{43}([^A-Za-z0-9_-]|$)'
       )
     )
     or (coalesce(_draft ->> 'weddingDate', '') <> '' and
         ((_draft ->> 'weddingDate') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
          or not pg_input_is_valid(_draft ->> 'weddingDate','date'))) then
    raise exception 'INVALID_RSVP_CAMPAIGN_DRAFT' using errcode = '22023';
  end if;

  if _draft ->> 'selectionKind' in ('side', 'category')
     and not private.has_event_capability(_event_id, 'guests_view') then
    raise exception 'RSVP_CAMPAIGN_FILTER_FORBIDDEN' using errcode = '42501';
  end if;
  if _draft ->> 'selectionKind' = 'category' and (
    nullif(btrim(_draft ->> 'category'), '') is null or not exists (
      select 1 from public.guests g where g.event_id = _event_id
      and g.group_category = _draft ->> 'category'
    )
  ) then
    raise exception 'RSVP_CAMPAIGN_CATEGORY_UNAVAILABLE' using errcode = '22023';
  end if;

  -- A proposed wall time must identify one minute in Israel, including DST transitions.
  if proposed <> '' then
    if proposed !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]$' then
      raise exception 'RSVP_CAMPAIGN_INVALID_TIME' using errcode = '22023';
    end if;
    begin
      local_time := proposed::timestamp;
    exception when datetime_field_overflow or invalid_datetime_format then
      raise exception 'RSVP_CAMPAIGN_INVALID_TIME' using errcode = '22023';
    end;
    instant := local_time at time zone 'Asia/Jerusalem';
    if (instant at time zone 'Asia/Jerusalem') <> local_time
       or ((instant - interval '1 hour') at time zone 'Asia/Jerusalem') = local_time
       or ((instant + interval '1 hour') at time zone 'Asia/Jerusalem') = local_time then
      raise exception 'RSVP_CAMPAIGN_INVALID_TIME' using errcode = '22023';
    end if;
  end if;

  -- Validate every manually selected group against this event, including when
  -- the currently selected filter is not manual. No cross-workspace IDs survive.
  manual_ids := _draft -> 'manualGuestIds';
  if exists (
    select 1 from jsonb_array_elements_text(manual_ids) as selected(id)
    where selected.id is null or selected.id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  ) then
    raise exception 'INVALID_RSVP_CAMPAIGN_GUEST' using errcode = '22023';
  end if;
  if exists (
    select 1 from jsonb_array_elements_text(manual_ids) as selected(id)
    where not exists (
      select 1 from public.guests g
      where g.event_id = _event_id and g.id = selected.id::uuid
    )
  ) then
    raise exception 'RSVP_CAMPAIGN_GUEST_MISMATCH' using errcode = '22023';
  end if;
  clean_draft := jsonb_build_object(
    'selectionKind', _draft ->> 'selectionKind',
    'category', coalesce(_draft ->> 'category', ''),
    'side', _draft ->> 'side',
    'manualGuestIds', manual_ids,
    'template', _draft ->> 'template',
    'senderSource', _draft ->> 'senderSource',
    'coupleNames', coalesce(_draft ->> 'coupleNames', ''),
    'venueName', coalesce(_draft ->> 'venueName', ''),
    'plannedSendLocal', proposed,
    'weddingDate', coalesce(_draft ->> 'weddingDate', '')
  );

  if _expected_version is null then
    insert into public.rsvp_campaign_drafts (event_id, draft)
    values (_event_id, clean_draft) on conflict do nothing
    returning rsvp_campaign_drafts.version, rsvp_campaign_drafts.updated_at
      into next_version, next_updated_at;
  else
    update public.rsvp_campaign_drafts d
    set version = d.version + 1, draft = clean_draft, updated_at = now()
    where d.event_id = _event_id and d.version = _expected_version
    returning d.version, d.updated_at into next_version, next_updated_at;
  end if;
  -- Both INSERT and UPDATE can wait. Check again in a fresh statement in
  -- this volatile RPC. Raising here rolls back the write, including version.
  if private.has_event_capability(_event_id, 'rsvp_edit') is not true
     or private.can_edit_event(_event_id) is not true
     or (_draft ->> 'selectionKind' in ('side', 'category')
         and private.has_event_capability(_event_id, 'guests_view') is not true) then
    raise exception 'RSVP_CAMPAIGN_EDIT_FORBIDDEN' using errcode = '42501';
  end if;
  if next_version is null then
    raise exception 'RSVP_CAMPAIGN_VERSION_CONFLICT' using errcode = 'PT409';
  end if;
  return query select next_version, next_updated_at;
end;
$$;

create or replace function private.change_guest_rsvp_link_if_current(
  _guest_id uuid, _expected jsonb, _action text
)
returns table (guest_id uuid, active_link_id uuid, token text, expires_at timestamptz)
language plpgsql security definer set search_path = pg_catalog
as $$
declare
  current_name text;
  current_phone text;
  current_link uuid;
  current_event uuid;
  current_date_seen date;
begin
  if _action is null or _action not in ('issue', 'revoke') then
    raise exception 'RSVP_LINK_INVALID_ACTION';
  end if;
  -- Same authorization and guest lock as the original operations. Check again
  -- after waiting, before comparing the snapshot or exposing any state.
  perform private.assert_guest_rsvp_access(_guest_id, 'rsvp_edit', _action = 'issue');
  select g.full_name, g.phone, g.event_id into strict current_name, current_phone, current_event
    from public.guests g where g.id = _guest_id for update;
  perform private.assert_guest_rsvp_access(_guest_id, 'rsvp_edit', _action = 'issue');

  -- Only dated campaign previews include this field. A JSON null means the
  -- organizer reviewed an event with no date. Keep the original link contract
  -- for the general RSVP screen, undated campaigns and older clients.
  if _action = 'issue' and jsonb_typeof(_expected) = 'object'
     and _expected ? 'event_wedding_date' then
    begin
      select e.wedding_date into strict current_date_seen
        from public.events e where e.id = current_event for share nowait;
    exception when lock_not_available then
      raise exception 'RSVP_CAMPAIGN_DATE_CHANGED' using errcode = 'PT409';
    end;
    if (_expected -> 'event_wedding_date') is distinct from coalesce(to_jsonb(current_date_seen),'null'::jsonb) then
      raise exception 'RSVP_CAMPAIGN_DATE_CHANGED' using errcode = 'PT409';
    end if;
    _expected := _expected - 'event_wedding_date';
  end if;

  -- Legacy public replies can lock the link before the guest. Never wait in
  -- the opposite order. Issuing also revokes expired, still-unrevoked rows.
  begin
    select case when l.expires_at > clock_timestamp() then l.id end
      into current_link from public.guest_rsvp_links l
      where l.guest_id = _guest_id and l.revoked_at is null
      for update nowait;
  exception when lock_not_available then
    raise exception 'RSVP_LINK_CHANGED' using errcode = 'PT409';
  end;

  if _expected is distinct from jsonb_build_object(
    'active_link_id', current_link, 'guest_name', current_name, 'guest_phone', current_phone
  ) or (_action = 'revoke' and current_link is null) then
    raise exception 'RSVP_LINK_CHANGED' using errcode = 'PT409';
  end if;

  guest_id := _guest_id;
  if _action = 'issue' then
    select issued.token, issued.expires_at into strict token, expires_at
      from public.issue_guest_rsvp_link(_guest_id) issued;
    select l.id into strict active_link_id from public.guest_rsvp_links l
      where l.guest_id = _guest_id and l.revoked_at is null;
  elsif public.revoke_guest_rsvp_link(_guest_id) is not true then
    raise exception 'RSVP_LINK_CHANGED' using errcode = 'PT409';
  end if;
  return next;
end;
$$;
