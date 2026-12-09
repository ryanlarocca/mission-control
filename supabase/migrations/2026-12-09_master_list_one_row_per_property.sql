-- Master list: one current row per PROPERTY (Ryan 2026-12-09, decision card
-- "Fold the master list into one clean row per property?" → yes).
--
-- Until now one current row per parcel_key. Santa Clara delivers one parcel as
-- several numbered pieces ("274-14-018 01", "274-14-018 02" …, one per building
-- or address), so a property showed up several times. Now:
--   property_key      the property a row belongs to. Santa Clara pieces of one
--                     APN share "SANTA CLARA:<base APN>"; everything else =
--                     parcel_key. Pieces whose owner or mailing address really
--                     differ keep their own key (left for Ryan's review).
--   is_current        exactly one row per property_key: newest list first, then
--                     the piece with building facts, then piece 01.
--   other_addresses   the property addresses of the other pieces, so a caller
--                     giving 1447 Yosemite still finds the 1449 row.
--   previous_owner    (+ _date, _source) the owner before the current one: from
--                     the older pull when the owner changed between pulls, else
--                     Dominic's Seller1 (the last sale's seller).
--   owner_match_key / mail_match_key  trimmed, upper-cased owner and mailing
--                     address (+ zip5) for the "same owner" step; Dominic's own
--                     values are never edited.
--   folded_into, fold_batch  set on a row whose our-columns moved to another row.
-- Nothing is deleted: rows that stop being current stay as history.
--
-- Carry-forward (the old TODO): whenever a row stops being current, our own
-- columns (status, lead_id, talked_to_on, notes, other_addresses) move to the
-- property's new current row, previous_owner is filled when the owner changed,
-- and every touched row's prior values go to master_list_fold_log.
--
-- Templated: __S__ is the schema (public live; a scratch schema for tests).
-- Apply: node scripts/master-list-fold.mjs --migrate   (renders __S__ = public;
--        everything above the @@TAG_FN@@ marker; the matcher function below it
--        is switched inside the fold transaction, once property_key is filled)
-- Undo:  supabase/undo/2026-12-09_master_list_fold_undo.sql

alter table __S__.master_list
  add column if not exists property_key text,
  add column if not exists other_addresses text[],
  add column if not exists previous_owner text,
  add column if not exists previous_owner_date text,
  add column if not exists previous_owner_source text,
  add column if not exists folded_into uuid,
  add column if not exists fold_batch text,
  add column if not exists owner_match_key text,
  add column if not exists mail_match_key text;

-- Match keys are kept by a trigger (plain columns: adding them rewrites nothing;
-- the fold script fills existing rows in small batches).
create or replace function __S__.master_list_keys() returns trigger
language plpgsql set search_path = __S__ as $$
begin
  new.owner_match_key := nullif(upper(regexp_replace(btrim(coalesce(new.owner_name, '')), '\s+', ' ', 'g')), '');
  new.mail_match_key := case when nullif(btrim(new.full_mail_address), '') is null then null
    else upper(regexp_replace(btrim(new.full_mail_address), '\s+', ' ', 'g')) || '|' || coalesce(left(btrim(new.mail_address_zip), 5), '') end;
  return new;
end $$;
drop trigger if exists master_list_keys on __S__.master_list;
create trigger master_list_keys before insert or update of owner_name, full_mail_address, mail_address_zip
  on __S__.master_list for each row execute function __S__.master_list_keys();

create index if not exists master_list_property on __S__.master_list (property_key, list_date desc);
create index if not exists master_list_property_current on __S__.master_list (property_key) where is_current;
create index if not exists master_list_owner_match on __S__.master_list (owner_match_key, mail_match_key) where is_current;

comment on column __S__.master_list.property_key is 'ours: the property this row belongs to (Santa Clara pieces of one APN share one key)';
comment on column __S__.master_list.other_addresses is 'ours: property addresses of the other pieces folded into this row';
comment on column __S__.master_list.previous_owner is 'ours: owner before the current one (older pull, else Dominic Seller1)';
comment on column __S__.master_list.status is 'ours: cold / warm / hot / sold / cut / vip / hold';

-- Status values Ryan uses (cut + vip from the warm-owner review). Existing values unchanged.
alter table __S__.master_list drop constraint if exists master_list_status_values;
alter table __S__.master_list add constraint master_list_status_values
  check (status is null or status in ('cold', 'warm', 'hot', 'sold', 'cut', 'vip', 'hold'));

create table if not exists __S__.master_list_fold_log (
  id bigserial primary key,
  fold_batch text not null,
  row_id uuid not null,
  action text not null,
  before jsonb not null,
  created_at timestamptz not null default now()
);
create index if not exists master_list_fold_log_batch on __S__.master_list_fold_log (fold_batch);
alter table __S__.master_list_fold_log enable row level security;

-- Strongest status wins when rows merge.
create or replace function __S__.master_status_rank(s text) returns integer
language sql immutable set search_path = __S__ as $$
  select case s when 'sold' then 7 when 'hot' then 6 when 'vip' then 5 when 'warm' then 4
                when 'cut' then 3 when 'cold' then 2 when 'hold' then 1 else 0 end
$$;

-- Same owner, allowing for the county's spelling (shares a real name word).
create or replace function __S__.master_owner_same(a text, b text) returns boolean
language sql immutable set search_path = __S__ as $$
  with t as (
    select w, src from (
      select unnest(regexp_split_to_array(upper(regexp_replace(coalesce(a, ''), '[^A-Za-z0-9 ]', ' ', 'g')), '\s+')) w, 1 src
      union all
      select unnest(regexp_split_to_array(upper(regexp_replace(coalesce(b, ''), '[^A-Za-z0-9 ]', ' ', 'g')), '\s+')), 2
    ) x
    where length(w) >= 3 and w !~ '^\d+$' and w not in ('TRUST','TRS','TRE','TRUSTEE','TRUSTEES','LLC','INC','LTD','CORP','COMPANY',
      'FAMILY','LIVING','REVOCABLE','REV','IRREVOCABLE','IRREV','ETAL','THE','AND','EST','ESTATE','DATED','DTD','SURVIVORS',
      'SURVIVOR','SURVIVING','SEPARATE','PROPERTY','EXEMPT','NON','PARTNERSHIP','LIMITED','PARTNERS','CREDIT','SHELTER','BYPASS',
      'MARITAL','DECEDENTS','DECEDENT','INITIALLY','CREATED','AGREEMENT','DECLARATION','HOLDINGS','INVESTMENTS','PROPERTIES',
      'REAL','INVESTMENT','GROUP','ENR','ENTERPRISES','ASSOCIATES','APARTMENTS','APTS','MANAGEMENT','RESIDUARY','QUALIFIED',
      'PERSONAL','RESIDENCE','QPRT','ORIGINAL','TENANTS','COMMON','JOINT','TEN')
  )
  select case
    when upper(btrim(coalesce(a, ''))) = upper(btrim(coalesce(b, ''))) then true
    when not exists (select 1 from t where src = 1) or not exists (select 1 from t where src = 2) then false
    else exists (select 1 from t t1 join t t2 on t1.w = t2.w where t1.src = 1 and t2.src = 2) end
$$;

-- array_agg of arrays of different lengths isn't allowed; flatten instead.
create or replace function __S__.array_agg_flat_sfunc(acc text[], x text[]) returns text[]
language sql immutable as $$ select coalesce(acc, '{}') || coalesce(x, '{}') $$;
drop aggregate if exists __S__.array_agg_flat(text[]);
create aggregate __S__.array_agg_flat(text[]) (sfunc = __S__.array_agg_flat_sfunc, stype = text[], initcond = '{}');

-- Newest list wins, one current row per property; our columns move with it.
drop function if exists __S__.master_list_refresh_current();
create or replace function __S__.master_list_refresh_current(p_tag text default null) returns integer
language plpgsql security definer set search_path = __S__ as $$
declare
  tag text := coalesce(p_tag, 'refresh-' || to_char(now() at time zone 'America/Los_Angeles', 'YYYY-MM-DD"T"HH24MISS'));
  n integer;
begin
  update master_list set property_key = parcel_key where property_key is null;

  create temp table _ml_new on commit drop as
    select distinct on (property_key) property_key, id
      from master_list
     order by property_key, (source like 'added-%'), list_date desc,
              (number_of_units is not null or sales_price is not null or building_area is not null) desc,
              (parcel_number !~ '\s' or parcel_number ~ '\s+01$') desc, parcel_number, created_at desc;
  create index on _ml_new (id); analyze _ml_new;

  -- rows that are current now but won't be, and still hold our columns
  create temp table _ml_moves on commit drop as
    select o.id as old_id, nw.id as new_id
      from master_list o join _ml_new nw on nw.property_key = o.property_key
     where o.is_current and o.id <> nw.id;
  analyze _ml_moves;

  if exists (select 1 from _ml_moves) then
    insert into master_list_fold_log (fold_batch, row_id, action, before)
    select tag, m.id, case when m.id in (select new_id from _ml_moves) then 'kept' else 'moved-from' end,
           jsonb_build_object('is_current', m.is_current, 'status', m.status, 'lead_id', m.lead_id, 'talked_to_on', m.talked_to_on,
             'notes', m.notes, 'mailers_received', m.mailers_received, 'last_mailed', m.last_mailed, 'other_addresses', m.other_addresses,
             'previous_owner', m.previous_owner, 'previous_owner_date', m.previous_owner_date, 'previous_owner_source', m.previous_owner_source,
             'folded_into', m.folded_into, 'fold_batch', m.fold_batch, 'property_key', m.property_key)
      from master_list m
     where m.id in (select old_id from _ml_moves union select new_id from _ml_moves);

    with agg as (
      select mv.new_id,
             max(o.talked_to_on) as talked,
             (array_agg(o.lead_id order by o.talked_to_on desc nulls last) filter (where o.lead_id is not null))[1] as lead,
             (array_agg(o.status order by master_status_rank(o.status) desc) filter (where o.status is not null))[1] as st,
             string_agg(distinct o.notes, ' · ') filter (where o.notes is not null) as notes,
             array_remove(array_agg(distinct o.site_address), null) || coalesce(array_agg_flat(o.other_addresses), '{}') as addrs,
             (array_agg(o.owner_name order by o.list_date desc))[1] as old_owner,
             (array_agg(o.sale_date order by o.list_date desc))[1] as old_sale,
             bool_or(o.list_date < n.list_date) as older_pull
        from _ml_moves mv
        join master_list o on o.id = mv.old_id
        join master_list n on n.id = mv.new_id
       group by mv.new_id
    )
    update master_list n set
      lead_id = coalesce(n.lead_id, agg.lead),
      talked_to_on = greatest(n.talked_to_on, agg.talked),
      status = case when master_status_rank(agg.st) > master_status_rank(n.status) then agg.st else n.status end,
      notes = case when agg.notes is null or coalesce(n.notes, '') like '%' || agg.notes || '%' then n.notes
                   else concat_ws(' · ', n.notes, agg.notes) end,
      other_addresses = nullif(array(
        select distinct a from unnest(coalesce(n.other_addresses, '{}') || agg.addrs) a
         where a is not null and lower(btrim(a)) <> lower(btrim(coalesce(n.site_address, '')))
         order by a), '{}'),
      previous_owner = case when n.previous_owner is null and agg.older_pull and not master_owner_same(n.owner_name, agg.old_owner)
                            then btrim(agg.old_owner) else n.previous_owner end,
      previous_owner_date = case when n.previous_owner is null and agg.older_pull and not master_owner_same(n.owner_name, agg.old_owner)
                                  and n.sale_date is distinct from agg.old_sale then n.sale_date else n.previous_owner_date end,
      previous_owner_source = case when n.previous_owner is null and agg.older_pull and not master_owner_same(n.owner_name, agg.old_owner)
                                   then 'older pull' else n.previous_owner_source end,
      updated_at = now()
    from agg where n.id = agg.new_id;

    update master_list o set lead_id = null, status = null, talked_to_on = null, notes = null,
           folded_into = mv.new_id, fold_batch = tag, updated_at = now()
      from _ml_moves mv where o.id = mv.old_id;
  end if;

  with off as (
    update master_list m set is_current = false, updated_at = now()
     where m.is_current and not exists (select 1 from _ml_new nw where nw.id = m.id)
    returning 1
  ), onn as (
    update master_list m set is_current = true, updated_at = now()
      from _ml_new nw where nw.id = m.id and not m.is_current
    returning 1
  ) select (select count(*) from off) + (select count(*) from onn) into n;
  drop table _ml_new; drop table _ml_moves;
  return n;
end;
$$;

-- Letters received, per PROPERTY: every drop to any piece of it counts.
create or replace function __S__.master_list_recount_letters() returns integer
language plpgsql security definer set search_path = __S__ as $$
declare n integer;
begin
  with drops as (
    select upper(trim(m.county)) || ':' || regexp_replace(trim(m.parcel_number), '\s+', ' ', 'g') as parcel_key,
           m.arrived_at::date as d,
           c.name || ' — batch ' || m.batch || ' (arrived ' || to_char(m.arrived_at, 'YYYY-MM-DD') || ')' as label
      from public.mail_records m join public.campaigns c on c.id = m.campaign_id
     where m.batch is not null and m.arrived_at is not null and not coalesce(m.is_seed, false)
    union all
    select parcel_key, drop_date, campaign || ' (mailed ' || to_char(drop_date, 'YYYY-MM-DD') || ')'
      from master_list_drops
  ), keyed as (
    select distinct on (parcel_key) parcel_key, property_key from master_list
  ), agg as (
    select k.property_key, count(*) as n, (array_agg(d.label order by d.d desc))[1] as last
      from drops d join keyed k on k.parcel_key = d.parcel_key group by k.property_key
  ), cleared as (
    update master_list ml set mailers_received = 0, last_mailed = null, updated_at = now()
     where (ml.mailers_received <> 0 or ml.last_mailed is not null)
       and (not ml.is_current or not exists (select 1 from agg where agg.property_key = ml.property_key))
    returning 1
  ), upd as (
    update master_list ml set mailers_received = agg.n, last_mailed = agg.last, updated_at = now()
      from agg
     where ml.property_key = agg.property_key and ml.is_current
       and (ml.mailers_received is distinct from agg.n or ml.last_mailed is distinct from agg.last)
    returning 1
  )
  select (select count(*) from upd) + (select count(*) from cleared) into n;
  return n;
end $$;

revoke execute on function __S__.master_list_refresh_current(text) from public, anon, authenticated;
revoke all on function __S__.master_list_recount_letters() from public, anon, authenticated;

-- @@TAG_FN@@
-- The matcher → master (replaces the 2026-12-07 version): find the property
-- through any of its pieces (property_key), also by another piece's address
-- (other_addresses); "same owner" uses the trimmed match keys. The trigger on
-- public.leads already calls this function.
create or replace function __S__.master_list_tag_from_lead() returns trigger
language plpgsql security definer set search_path = __S__ as $$
declare
  k text;
  pk text;
  rec record;
  m __S__.master_list%rowtype;
  today date := (now() at time zone 'America/Los_Angeles')::date;
begin
  if new.mail_record_id is null
     or (tg_op = 'UPDATE' and new.mail_record_id is not distinct from old.mail_record_id)
     or coalesce(new.mail_match_method, '') in ('auto_mail_address', 'auto_surname', 'rejected') then
    return new;
  end if;
  begin
    select county, parcel_number, site_address, site_city into rec from public.mail_records where id = new.mail_record_id;
    if not found then return new; end if;
    k := upper(trim(rec.county)) || ':' || regexp_replace(trim(rec.parcel_number), '\s+', ' ', 'g');
    select property_key into pk from master_list where parcel_key = k limit 1;
    if pk is not null then
      select * into m from master_list where property_key = pk and is_current limit 1;
    end if;
    if m.id is null and rec.site_address is not null then
      select * into m from master_list
       where is_current and lower(site_address_city) = lower(trim(rec.site_city))
         and (lower(site_address) = lower(trim(rec.site_address))
              or exists (select 1 from unnest(other_addresses) a where lower(a) = lower(trim(rec.site_address))))
       limit 1;
    end if;
    if m.id is null then return new; end if;
    update master_list
       set lead_id = new.id, talked_to_on = today,
           status = case when master_status_rank(status) > master_status_rank('warm') then status else 'warm' end, updated_at = now()
     where id = m.id;
    if m.owner_match_key is not null and m.mail_match_key is not null then
      update master_list
         set status = case when master_status_rank(status) > master_status_rank('warm') then status else 'warm' end,
             lead_id = coalesce(lead_id, new.id),
             notes = case when coalesce(notes, '') like '%same owner as ' || coalesce(m.site_address, '') || '%' then notes
                          else coalesce(notes || ' · ', '') || 'same owner as ' || coalesce(m.site_address, 'their other building') end,
             updated_at = now()
       where is_current and id <> m.id
         and owner_match_key = m.owner_match_key and mail_match_key = m.mail_match_key;
    end if;
  exception when others then
    raise warning 'master_list_tag_from_lead failed for lead %: %', new.id, sqlerrm;
  end;
  return new;
end;
$$;
revoke execute on function __S__.master_list_tag_from_lead() from public, anon, authenticated;
