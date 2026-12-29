-- One transaction on a verified project, with an empty outbox and no user triggers.
-- No calls to the listing RPC: that would also sweep old seating backgrounds.
begin;
set local lock_timeout = '2s';
do $qa$
declare
  prefix text := gen_random_uuid()::text || '/';
  task text;
  next_key text := prefix || gen_random_uuid()::text;
begin
  if exists (select from private.document_cleanup_jobs)
     or exists (select from pg_trigger where tgrelid='private.document_cleanup_jobs'::regclass and not tgisinternal)
  then raise exception 'CHECK_CLEANUP_QUEUE_FIRST'; end if;
  if has_function_privilege('anon','public.record_document_cleanup_failure(text)','execute')
     or has_function_privilege('authenticated','public.record_document_cleanup_failure(text)','execute')
  then raise exception 'CLIENT_CAN_REQUEUE'; end if;
  begin
    insert into private.document_cleanup_jobs (object_path,queued_at)
      select prefix || gen_random_uuid()::text, now() - interval '1 hour' from generate_series(1,100);
    insert into private.document_cleanup_jobs (object_path) values (next_key);
    for task in select object_path from private.document_cleanup_jobs
                where starts_with(object_path,prefix) order by queued_at,object_path limit 100
    loop
      set local role service_role;
      perform public.record_document_cleanup_failure(task);
      reset role;
    end loop;
    if (select object_path from private.document_cleanup_jobs
          where starts_with(object_path,prefix) order by queued_at,object_path limit 1) is distinct from next_key
       or (select count(*) from private.document_cleanup_jobs
             where starts_with(object_path,prefix) and attempts=1) <> 100
    then raise exception 'CLEANUP_QUEUE_STALLED'; end if;
    raise exception using errcode='ZX169', message='ROLLBACK_FIXTURES';
  exception when sqlstate 'ZX169' then
    if sqlerrm <> 'ROLLBACK_FIXTURES' then raise; end if;
  end;
  if exists(select from private.document_cleanup_jobs where starts_with(object_path,prefix))
    then raise exception 'CLEANUP_FIXTURES_REMAIN'; end if;
end;
$qa$;
select 'verified' as cleanup_retry_qa;
rollback;
