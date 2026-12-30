-- Compare imported E.164 destinations against phone display formatting already
-- present in a guest record. Do not change stored phones or accept extensions.
create or replace function private.contact_phone_key(_phone text)
returns text
language sql
immutable strict
security invoker
set search_path = pg_catalog
as $$
  select case
    when p like '00%' then '+' || substr(p, 3)
    when p like '972%' then '+' || p
    when p ~ '^0[2-9][0-9]{7,8}$' then '+972' || substr(p, 2)
    when p like '+%' then p
  end
  from (select regexp_replace(
    _phone, U&'[[:space:]\00a0\05be\061c\2007\200e\200f\2010-\2013\202a-\202f\2066-\2069\feff().-]', '', 'g'
  ) as p) v;
$$;
revoke all on function private.contact_phone_key(text) from public, anon, authenticated;
