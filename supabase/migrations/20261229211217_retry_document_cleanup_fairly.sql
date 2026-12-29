-- The worker always gets the oldest 100 jobs. Requeue a failed removal
-- behind other waiting objects, without losing its retry count.
create or replace function public.record_document_cleanup_failure(_object_path text)
returns void
language plpgsql security definer
set search_path = pg_catalog, private
as $$
begin
  update private.document_cleanup_jobs j
    set attempts = attempts + 1, queued_at = clock_timestamp()
    where j.object_path = _object_path;
end;
$$;
revoke all on function public.record_document_cleanup_failure(text) from public, anon, authenticated;
grant execute on function public.record_document_cleanup_failure(text) to service_role;
