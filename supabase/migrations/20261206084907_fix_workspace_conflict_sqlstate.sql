-- A stale client version is a deterministic business conflict, not a PostgreSQL
-- serialization failure. PostgREST may retry SQLSTATE 40001 indefinitely.
-- Preserve each existing function contract, owner and grants while changing
-- only the six explicit stale-version errors to HTTP 409 (PT409).
do $$
declare
  v_name text;
  v_marker text;
  v_count integer;
  v_oid oid;
  v_definition text;
  v_old text;
begin
  foreach v_name in array array[
    'save_seating_layout',
    'activate_seating_layout',
    'delete_seating_layout',
    'save_workspace_task',
    'set_workspace_task_status',
    'delete_workspace_task'
  ] loop
    select count(*), (array_agg(p.oid))[1]
      into v_count, v_oid
    from pg_catalog.pg_proc p
    join pg_catalog.pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = v_name and p.prokind = 'f';
    if v_count <> 1 then
      raise exception 'VERSION_CONFLICT_FUNCTION_MISSING_OR_OVERLOADED: %', v_name;
    end if;

    v_marker := case when v_name like '%seating%' then 'SEATING_VERSION_CONFLICT'
                     else 'TASK_VERSION_CONFLICT' end;
    v_old := format('raise exception ''%s'' using errcode = ''40001'';', v_marker);
    v_definition := pg_catalog.pg_get_functiondef(v_oid);
    if (length(v_definition) - length(replace(v_definition, v_old, ''))) <> length(v_old) then
      raise exception 'VERSION_CONFLICT_DEFINITION_DRIFT: %', v_name;
    end if;

    execute replace(v_definition, v_old,
      format('raise exception ''%s'' using errcode = ''PT409'';', v_marker));
  end loop;
end;
$$;
