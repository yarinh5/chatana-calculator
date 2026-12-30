-- Each issuance gets a new ID. Older clients still use the same RPCs and
-- result columns. No existing invitation is modified by this migration.
create or replace function public.create_event_invitation(
  _event_id uuid,
  _email text,
  _role public.workspace_role,
  _expires_in_days integer default 14
)
returns table (invitation_id uuid, token text, expires_at timestamptz)
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  normalized_email text := lower(btrim(_email));
  prior_id uuid;
  raw_token text;
  issued public.event_invitations;
begin
  perform private.assert_can_manage_workspace(_event_id, true);

  if normalized_email is null or normalized_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    raise exception 'INVALID_INVITATION_EMAIL';
  end if;
  if coalesce(_expires_in_days, 0) <= 0 then
    raise exception 'INVALID_INVITATION_EXPIRY';
  end if;

  -- Same lock order for create, reissue and removal. Acceptance already
  -- locks its invitation before adding a member.
  perform pg_advisory_xact_lock(hashtextextended(_event_id::text || ':' || normalized_email, 0));
  select i.id into prior_id
  from public.event_invitations i
  where i.event_id = _event_id and i.email = normalized_email and i.status = 'pending'
  for update;

  if exists (
    select 1 from public.events e
    join auth.users u on u.id = e.owner_id
    where e.id = _event_id and lower(u.email) = normalized_email
  ) then
    raise exception 'WORKSPACE_OWNER_CANNOT_BE_MEMBER';
  end if;
  if exists (
    select 1 from public.event_members m
    join auth.users u on u.id = m.user_id
    where m.event_id = _event_id and lower(u.email) = normalized_email
  ) then
    raise exception 'WORKSPACE_ALREADY_MEMBER';
  end if;

  if prior_id is not null then
    update public.event_invitations
    set status = 'revoked', revoked_at = now()
    where id = prior_id;
  end if;

  raw_token := private.generate_invitation_token();
  insert into public.event_invitations (event_id, email, role, token_hash, created_by, expires_at)
  values (_event_id, normalized_email, _role, private.hash_invitation_token(raw_token),
          auth.uid(), now() + make_interval(days => _expires_in_days))
  returning * into issued;

  insert into public.workspace_permission_events (event_id, actor_id, invitation_id, action, details)
  values (_event_id, auth.uid(), issued.id,
    case when prior_id is null then 'invitation_created'::public.workspace_permission_action
         else 'invitation_reissued'::public.workspace_permission_action end,
    jsonb_strip_nulls(jsonb_build_object(
      'email', normalized_email, 'role', _role, 'previous_invitation_id', prior_id
    )));

  return query select issued.id, raw_token, issued.expires_at;
end;
$$;

create or replace function public.reissue_event_invitation(_invitation_id uuid)
returns table (invitation_id uuid, token text, expires_at timestamptz)
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  prior public.event_invitations;
begin
  select * into prior from public.event_invitations where id = _invitation_id;
  if not found then
    raise exception 'INVITATION_NOT_FOUND';
  end if;
  perform private.assert_can_manage_workspace(prior.event_id, true);
  perform pg_advisory_xact_lock(hashtextextended(prior.event_id::text || ':' || prior.email, 0));

  -- Another manager may have already rotated this exact link while we waited.
  perform 1 from public.event_invitations
  where id = _invitation_id and status = 'pending' for update;
  if not found then
    raise exception 'INVITATION_NOT_PENDING';
  end if;
  return query select * from public.create_event_invitation(prior.event_id, prior.email, prior.role, 14);
end;
$$;

create or replace function public.accept_event_invitation(_token text)
returns table (
  event_id uuid,
  member_id uuid,
  role public.workspace_role
)
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  invitation public.event_invitations;
  current_email text;
  inserted_member public.event_members;
begin
  if (select auth.uid()) is null or not private.current_user_is_active() then
    raise exception 'INVITATION_INVALID';
  end if;

  select * into invitation
  from public.event_invitations
  where token_hash = private.hash_invitation_token(_token)
  for update;

  -- The invitation or the account may have changed while waiting for the row.
  if not found or invitation.status <> 'pending' then
    raise exception 'INVITATION_INVALID';
  end if;
  select lower(u.email) into current_email
  from auth.users u
  where u.id = (select auth.uid());
  if invitation.expires_at <= clock_timestamp()
     or invitation.email is distinct from current_email
     or not private.current_user_is_active() then
    raise exception 'INVITATION_INVALID';
  end if;

  if exists (
    select 1
    from public.events e
    where e.id = invitation.event_id
      and e.owner_id = (select auth.uid())
  ) then
    raise exception 'WORKSPACE_OWNER_CANNOT_BE_MEMBER';
  end if;

  insert into public.event_members (event_id, user_id, role, invited_by)
  values (invitation.event_id, (select auth.uid()), invitation.role, invitation.created_by)
  on conflict on constraint event_members_event_id_user_id_key do nothing
  returning * into inserted_member;

  -- Membership changes belong to update_event_member_role, never to an old link.
  if not found then
    raise exception 'INVITATION_INVALID';
  end if;

  update public.event_invitations
  set status = 'accepted',
      accepted_by = (select auth.uid()),
      accepted_at = now()
  where id = invitation.id;

  insert into public.workspace_permission_events (
    event_id, actor_id, subject_user_id, invitation_id, action, details
  ) values (
    invitation.event_id,
    (select auth.uid()),
    (select auth.uid()),
    invitation.id,
    'invitation_accepted',
    jsonb_build_object('email', invitation.email, 'role', invitation.role)
  );

  event_id := inserted_member.event_id;
  member_id := inserted_member.id;
  role := inserted_member.role;
  return next;
end;
$$;

create or replace function public.remove_event_member(_member_id uuid)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  target public.event_members;
  member_email text;
  pending_id uuid;
begin
  select * into target from public.event_members where id = _member_id;
  if not found then
    return false;
  end if;
  perform private.assert_can_manage_workspace(target.event_id, false);
  select lower(u.email) into member_email from auth.users u where u.id = target.user_id;

  -- Also cover pending invitations issued before the active-member check.
  if member_email is not null then
    perform pg_advisory_xact_lock(hashtextextended(target.event_id::text || ':' || member_email, 0));
    select i.id into pending_id from public.event_invitations i
    where i.event_id = target.event_id and i.email = member_email and i.status = 'pending'
    for update;
  end if;

  delete from public.event_members m
  where m.id = _member_id and m.event_id = target.event_id and m.user_id = target.user_id
  returning * into target;
  if not found then
    return false;
  end if;
  if pending_id is not null then
    perform public.revoke_event_invitation(pending_id);
  end if;
  insert into public.workspace_permission_events (event_id, actor_id, subject_user_id, action, details)
  values (target.event_id, auth.uid(), target.user_id, 'member_removed',
          jsonb_build_object('role', target.role));
  return true;
end;
$$;
