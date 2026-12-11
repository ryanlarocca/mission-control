-- The scanned stamp (Ryan 2026-12-10): "the master list should be the
-- absolute truth"; every warm pull comes from it. So a real QR scan stamps the
-- letter's building(s) on the master list, whoever scanned: a brand-new
-- owner or someone who already has a card (a warm letter, a past caller).
--
--   mail_records.master_list_id   the master-list row the letter was pulled
--                                  from. The January list already carried it
--                                  in raw->>'master_row_id'; the warm letters
--                                  get it from their card's link. Future pulls
--                                  fill it at import.
--   master_list.scanned_on        first real scan (Pacific date), never moved
--   master_list.last_scanned_on   latest real scan
--
-- master_list_mark_scanned(record) stamps the letter's row (followed to the
-- property's current row), every building tied to the card a warm letter was
-- written to, and every other current row whose parcel is on the same letter, and moves the status up to warm (cold / cut / hold / blank →
-- warm; warm, VIP, hot and sold stay: Ryan 12-10 "cold and cut people who
-- scan become warm"). Test scans never call it (lib/scanServer).
-- Only our own columns are written. Columns are added without a default, so
-- no table rewrite.
-- Apply with: node scripts/run-migration.mjs supabase/migrations/2026-12-10_master_list_scanned.sql

alter table public.mail_records add column if not exists master_list_id uuid;
create index if not exists mail_records_master_list_id on public.mail_records (master_list_id) where master_list_id is not null;
comment on column public.mail_records.master_list_id is 'ours: the master_list row this letter was pulled from (2026-12-10)';

alter table public.master_list add column if not exists scanned_on date;
alter table public.master_list add column if not exists last_scanned_on date;
comment on column public.master_list.scanned_on is 'ours: first real QR scan of a letter for this building (Pacific date)';
comment on column public.master_list.last_scanned_on is 'ours: latest real QR scan (Pacific date)';

create or replace function public.master_list_mark_scanned(p_record uuid) returns integer
language plpgsql security definer set search_path = public as $$
declare
  rec record;
  pk text;
  ids uuid[] := '{}';
  keys text[] := '{}';
  today date := (now() at time zone 'America/Los_Angeles')::date;
  n integer := 0;
begin
  select id, master_list_id, card_lead_id, county, parcel_number, site_address, site_city, raw
    into rec from mail_records where id = p_record;
  if not found then return 0; end if;

  -- 1. The row the letter was pulled from → the property's current row.
  if rec.master_list_id is not null then
    select property_key into pk from master_list where id = rec.master_list_id;
    if pk is not null then
      select array_agg(id) into ids from master_list where property_key = pk and is_current;
    end if;
    if coalesce(array_length(ids, 1), 0) = 0 then
      select array_agg(id) into ids from master_list where id = rec.master_list_id and is_current;
    end if;
  end if;

  -- 1b. A warm letter went to a card: every building tied to that card
  --     (owners with several buildings got one letter).
  if rec.card_lead_id is not null then
    select array_agg(distinct x) into ids from (
      select unnest(coalesce(ids, '{}')) x
      union select id from master_list where lead_id = rec.card_lead_id and is_current) q;
  end if;

  -- 2. Every parcel printed on the letter (one letter can cover several
  --    buildings, across counties: a San Mateo owner's letter lists Sunnyvale
  --    parcels too), so each parcel is tried in every county on the list.
  if true then
    select array_agg(distinct c || ':' || regexp_replace(trim(p), '\s+', ' ', 'g'))
      into keys
      from unnest(string_to_array(coalesce(rec.raw->>'apns', '') || ';' || coalesce(rec.parcel_number, ''), ';')) p
     cross join unnest(array['SANTA CLARA', 'SAN MATEO', 'SANTA CRUZ', 'ALAMEDA']) c
     where trim(p) <> '';
    if coalesce(array_length(keys, 1), 0) > 0 then
      select array_agg(distinct m2.id) into ids
        from (
          select unnest(coalesce(ids, '{}')) as id
          union
          select c.id from master_list k join master_list c on c.property_key = k.property_key and c.is_current
           where k.parcel_key = any(keys)
        ) m2;
    end if;
  end if;

  -- 3. No link at all: the same address lookup the lead trigger uses.
  if coalesce(array_length(ids, 1), 0) = 0 and rec.site_address is not null then
    select array_agg(id) into ids from master_list
     where is_current and lower(site_address_city) = lower(trim(rec.site_city))
       and (lower(site_address) = lower(trim(rec.site_address))
            or exists (select 1 from unnest(other_addresses) a where lower(a) = lower(trim(rec.site_address))));
  end if;

  if coalesce(array_length(ids, 1), 0) = 0 then return 0; end if;
  update master_list
     set scanned_on = coalesce(scanned_on, today),
         last_scanned_on = today,
         status = case when master_status_rank(status) > master_status_rank('warm') then status else 'warm' end,
         updated_at = now()
   where id = any(ids);
  get diagnostics n = row_count;
  return n;
end;
$$;
revoke execute on function public.master_list_mark_scanned(uuid) from public, anon, authenticated;
grant execute on function public.master_list_mark_scanned(uuid) to service_role;
