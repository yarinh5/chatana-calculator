-- Use an empty local QA stack. Compare the child lookups for the two composite
-- foreign keys without invoking business triggers or touching any persistent data.
-- LIKE INCLUDING ALL copies the actual column definitions and index shapes.
begin;
set local statement_timeout = '30s';
do $$
begin
  if exists (select from auth.users) or exists (select from public.events) then
    raise exception 'REQUIRES_EMPTY_LOCAL_QA';
  end if;
end $$;
create temporary table qa_gifts (like public.guest_gifts including all) on commit drop;
create temporary table qa_links (like private.seating_background_links including all) on commit drop;
insert into qa_gifts (event_id,guest_id,amount)
select md5('event-'||(i/200))::uuid,md5('group-'||i)::uuid,100.05
from generate_series(0,19999) i cross join generate_series(1,2) gift;
insert into qa_links (event_id,layout_id,image_id,fit,scale,opacity)
select md5('venue-'||(i/3))::uuid,md5('layout-'||i)::uuid,md5('image-'||i)::uuid,'contain',1,1
from generate_series(0,11999) i;
analyze qa_gifts;
analyze qa_links;

-- A guest id belongs to only one event, and layout_id is already a primary key.
-- Fetch heap tuples, as a cascade would have to do, with both parent keys.
create temporary table qa_plans (
  scenario text, lookup text, scan text, chosen_index text, matched integer,
  discarded integer, blocks integer, extra_index_bytes bigint
) on commit drop;
do $$
declare
  candidate boolean;
  item record;
  report json;
  node json;
begin
  foreach candidate in array array[false,true] loop
    if candidate then
      create index qa_event_guest on qa_gifts(event_id,guest_id);
      create index qa_event_layout on qa_links(event_id,layout_id);
    end if;
    for item in select * from (values
      ('gifts','qa_gifts','guest_id','event-50','group-10042',2,'qa_event_guest'),
      ('backgrounds','qa_links','layout_id','venue-2010','layout-6031',1,'qa_event_layout')
    ) v(label,relation,child,parent_value,child_value,expected,proposed) loop
      execute format(
        'explain (analyze, buffers, format json, timing off) select ctid from pg_temp.%I where event_id=$1 and %I=$2',
        item.relation,item.child
      ) into report using md5(item.parent_value)::uuid,md5(item.child_value)::uuid;
      node := report->0->'Plan';
      if (node->>'Actual Rows')::integer is distinct from item.expected then
        raise exception 'Unexpected lookup result for %',item.label;
      end if;
      insert into qa_plans values (
        case when candidate then 'with proposed index' else 'existing' end,
        item.label,node->>'Node Type',coalesce(node->>'Index Name',node->'Plans'->0->>'Index Name'),
        (node->>'Actual Rows')::integer,coalesce((node->>'Rows Removed by Filter')::integer,0),
        (node->>'Local Hit Blocks')::integer+(node->>'Local Read Blocks')::integer,
        case when candidate then pg_relation_size(item.proposed::regclass) else 0 end
      );
    end loop;
  end loop;
end $$;
select * from qa_plans order by lookup,scenario;
rollback;
