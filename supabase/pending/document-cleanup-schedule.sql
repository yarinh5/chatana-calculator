-- Opt-in only, outside migrations. Install on Wedding after the operator approves
-- the worker, cadence and Vault configuration. See DB-INTEGRATION-PENDING.md.
-- Requires pg_cron, pg_net and Vault. Never store a service key in the job.
begin;
create or replace function private.request_document_cleanup(_check_only boolean)
returns bigint
language plpgsql security invoker set search_path = pg_catalog
as $$
declare
  credential text;
  request_id bigint;
begin
  -- Older pg_net versions may grant PUBLIC access to queued HTTP headers.
  -- Recheck on each tick, including after extension upgrades.
  if exists (
    select from unnest(array['anon','authenticated']) as r(name)
    where has_column_privilege(r.name, 'net.http_request_queue', 'headers', 'select')
       or has_any_column_privilege(r.name, 'net.http_request_queue', 'update')
       or has_column_privilege(r.name, 'vault.decrypted_secrets', 'decrypted_secret', 'select')
  ) then
    raise exception 'CLEANUP_SCHEDULER_UNSAFE_GRANTS';
  end if;

  select decrypted_secret into credential from vault.decrypted_secrets
    where name = 'wedding_document_cleanup_token';
  if credential is null or credential !~ '^[0-9a-f]{64}$' then
    raise exception 'CLEANUP_SCHEDULER_NOT_CONFIGURED';
  end if;

  -- Listing jobs is a write, so use existence checks for this gate.
  if _check_only is not false or not (
    exists (select from private.document_cleanup_jobs)
    or exists (
      select from private.seating_background_files f
        where f.unlinked_at < now() - interval '24 hours'
          and not exists (
            select from private.seating_background_links b
            where (b.event_id,b.image_id) = (f.event_id,f.image_id)
          )
    )
  ) then return null; end if;
  request_id := net.http_post(
    url := 'https://ehafotldengktjwzjkch.supabase.co/functions/v1/document-cleanup',
    headers := jsonb_build_object('Content-Type','application/json','x-document-cleanup-token',credential),
    body := '{}'::jsonb,
    timeout_milliseconds := 60000
  );
  -- Cron success alone only indicates dispatch. Check the matching HTTP result.
  raise log 'wedding-document-cleanup request id %', request_id;
  return request_id;
end;
$$;
revoke all on function private.request_document_cleanup(boolean) from public, anon, authenticated, service_role;
select private.request_document_cleanup(true);
select cron.schedule(
  'wedding-document-cleanup', '17 * * * *',
  'select private.request_document_cleanup(false)'
);
commit;
