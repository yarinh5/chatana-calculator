-- A workspace has one editable planning draft. Personal RSVP tokens, links,
-- recipient phone numbers and delivery state never belong in this record.
create table public.rsvp_campaign_drafts (
  event_id uuid primary key references public.events (id) on delete cascade,
  version bigint not null default 1 check (version > 0),
  draft jsonb not null check (jsonb_typeof(draft) = 'object'),
  updated_at timestamptz not null default now()
);

alter table public.rsvp_campaign_drafts enable row level security;
revoke all on public.rsvp_campaign_drafts from public, anon, authenticated;
grant select, insert, update, delete on public.rsvp_campaign_drafts to service_role;

create function public.get_workspace_rsvp_campaign_draft(_event_id uuid)
returns table (version bigint, draft jsonb, updated_at timestamptz)
language plpgsql stable security definer
set search_path = pg_catalog, public
as $$
begin
  if (select auth.uid()) is null
     or not private.has_event_capability(_event_id, 'rsvp_view') then
    raise exception 'RSVP_CAMPAIGN_VIEW_FORBIDDEN' using errcode = '42501';
  end if;
  return query
    select d.version, d.draft, d.updated_at
    from public.rsvp_campaign_drafts d where d.event_id = _event_id;
end;
$$;
revoke all on function public.get_workspace_rsvp_campaign_draft(uuid)
  from public, anon;
grant execute on function public.get_workspace_rsvp_campaign_draft(uuid)
  to authenticated, service_role;

create function public.save_workspace_rsvp_campaign_draft(
  _event_id uuid, _expected_version bigint, _draft jsonb
)
returns table (version bigint, updated_at timestamptz)
language plpgsql security definer
set search_path = pg_catalog, public
as $$
declare
  clean_draft jsonb;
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
       ('all', 'not_sent', 'unanswered', 'manual', 'category', 'side')
     or coalesce(_draft ->> 'senderSource', '') not in ('central', 'couple')
     or coalesce(_draft ->> 'side', '') not in ('חתן', 'כלה', 'משותף')
     or jsonb_typeof(_draft -> 'manualGuestIds') is distinct from 'array'
     or jsonb_array_length(_draft -> 'manualGuestIds') > 2000
     or length(coalesce(_draft ->> 'category', '')) > 120
     or length(coalesce(_draft ->> 'coupleNames', '')) > 160
     or length(coalesce(_draft ->> 'venueName', '')) > 160
     or length(coalesce(_draft ->> 'template', '')) not between 1 and 4000
     or position('$קישור' in coalesce(_draft ->> 'template', '')) = 0
     or coalesce(_draft ->> 'template', '') ~* '/rsvp/[^[:space:]]+'
     or (coalesce(_draft ->> 'weddingDate', '') <> '' and
         coalesce(_draft ->> 'weddingDate', '') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$') then
    raise exception 'INVALID_RSVP_CAMPAIGN_DRAFT' using errcode = '22023';
  end if;

  -- Validate every manually selected group against this event, including when
  -- the currently selected filter is not manual. No cross-workspace IDs survive.
  manual_ids := _draft -> 'manualGuestIds';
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
  if next_version is null then
    raise exception 'RSVP_CAMPAIGN_VERSION_CONFLICT' using errcode = 'PT409';
  end if;
  return query select next_version, next_updated_at;
end;
$$;
revoke all on function public.save_workspace_rsvp_campaign_draft(uuid, bigint, jsonb)
  from public, anon;
grant execute on function public.save_workspace_rsvp_campaign_draft(uuid, bigint, jsonb)
  to authenticated, service_role;
