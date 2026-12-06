-- Per-user, per-workspace notification display state. Notice content remains
-- a projection of authorized source data; only stable IDs and preferences live here.

create table public.notification_read_state (
  event_id uuid not null references public.events (id) on delete cascade,
  user_id uuid not null references public.profiles (id) on delete cascade,
  notice_id text not null,
  read_at timestamptz not null default now(),
  constraint notification_read_state_pk primary key (event_id, user_id, notice_id),
  constraint notification_read_state_id_check check (
    char_length(notice_id) between 1 and 256
    and notice_id ~ '^(payment|rsvp|task|document|wedding|subscription):'
  )
);

create index notification_read_state_user_idx
  on public.notification_read_state (user_id, event_id);

create table public.notification_preferences (
  event_id uuid not null references public.events (id) on delete cascade,
  user_id uuid not null references public.profiles (id) on delete cascade,
  category text not null,
  enabled boolean not null,
  updated_at timestamptz not null default now(),
  constraint notification_preferences_pk primary key (event_id, user_id, category),
  constraint notification_preferences_category_check check (
    category in ('payment', 'rsvp', 'task', 'document', 'wedding', 'subscription')
  )
);

create index notification_preferences_user_idx
  on public.notification_preferences (user_id, event_id);

create or replace function private.touch_notification_preferences()
returns trigger
language plpgsql
security invoker
set search_path = pg_catalog, public
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;
revoke all on function private.touch_notification_preferences() from public, anon, authenticated;
create trigger notification_preferences_updated_at
before update on public.notification_preferences
for each row execute function private.touch_notification_preferences();

alter table public.notification_read_state enable row level security;
alter table public.notification_preferences enable row level security;
revoke all on public.notification_read_state, public.notification_preferences
  from public, anon, authenticated;
grant select, insert, delete on public.notification_read_state to authenticated;
grant select, insert, update on public.notification_preferences to authenticated;
grant all on public.notification_read_state, public.notification_preferences to service_role;

create policy notification_read_state_select on public.notification_read_state
for select to authenticated
using (
  user_id = (select auth.uid())
  and private.has_event_capability(event_id, 'event_view')
);
create policy notification_read_state_insert on public.notification_read_state
for insert to authenticated
with check (
  user_id = (select auth.uid())
  and private.can_edit_event(event_id)
);
create policy notification_read_state_delete on public.notification_read_state
for delete to authenticated
using (
  user_id = (select auth.uid())
  and private.can_edit_event(event_id)
);

create policy notification_preferences_select on public.notification_preferences
for select to authenticated
using (
  user_id = (select auth.uid())
  and private.has_event_capability(event_id, 'event_view')
);
create policy notification_preferences_insert on public.notification_preferences
for insert to authenticated
with check (
  user_id = (select auth.uid())
  and private.can_edit_event(event_id)
);
create policy notification_preferences_update on public.notification_preferences
for update to authenticated
using (
  user_id = (select auth.uid())
  and private.can_edit_event(event_id)
)
with check (
  user_id = (select auth.uid())
  and private.can_edit_event(event_id)
);

create or replace function private.clear_notification_state_on_member_removal()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  delete from public.notification_read_state
  where event_id = old.event_id and user_id = old.user_id;
  delete from public.notification_preferences
  where event_id = old.event_id and user_id = old.user_id;
  return old;
end;
$$;
revoke all on function private.clear_notification_state_on_member_removal()
  from public, anon, authenticated;
create trigger notification_state_clear_removed_member
after delete on public.event_members
for each row execute function private.clear_notification_state_on_member_removal();
