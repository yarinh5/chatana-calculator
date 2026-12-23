-- Workspace members need the plan and dates. Billing details remain available
-- to the service role and to the existing authorized admin action, not via SELECT.
revoke select on table public.subscriptions from public, anon, authenticated;
grant select (
  id, event_id, plan, trial_started_at, trial_expires_at,
  premium_started_at, premium_expires_at
) on table public.subscriptions to authenticated;
