-- Read markers and preferences only. Notice contents stay derived from authorized sources.
alter table public.notification_preferences
  drop constraint notification_preferences_category_check,
  add constraint notification_preferences_category_check check (
    category in ('payment', 'rsvp', 'task', 'document', 'wedding', 'subscription', 'seating', 'budget')
  );

alter table public.notification_read_state
  drop constraint notification_read_state_id_check,
  add constraint notification_read_state_id_check check (
    char_length(notice_id) between 1 and 256
    and notice_id ~ '^(payment|rsvp|task|document|wedding|subscription|seating|budget):'
  );
