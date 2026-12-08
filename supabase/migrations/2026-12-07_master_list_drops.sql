-- Master list: letters received from drops that aren't in mail_records
-- (2026-12-07). The Feb 2026 SFR A/B drop (ITI #238880, mailed 03/02/2026)
-- and the April 2026 MF drop (ITI #240069, mailed 05/06/2026) were sent
-- before Mission Control tracked mail records. One row per property per drop,
-- from the mail-house files actually sent; seeds/test rows have no parcel and
-- are skipped. Each load is a tagged batch: delete its rows and recount to
-- back it out (scripts/master-list-drops.mjs --remove <tag>).
create table if not exists public.master_list_drops (
  id uuid primary key default gen_random_uuid(),
  batch_tag text not null,
  parcel_key text not null,
  campaign text not null,
  drop_date date not null,
  created_at timestamptz not null default now(),
  unique (batch_tag, parcel_key)
);
create index if not exists master_list_drops_parcel on public.master_list_drops (parcel_key);
alter table public.master_list_drops enable row level security;

-- Recount letters received for every current master row from BOTH sources:
-- mail_records that actually dropped (batch + arrival date, no seeds) and
-- master_list_drops. last_mailed = the newest drop.
create or replace function public.master_list_recount_letters() returns integer
language plpgsql security definer set search_path = public as $$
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
      from public.master_list_drops
  ), agg as (
    select parcel_key, count(*) as n, (array_agg(label order by d desc))[1] as last
      from drops group by parcel_key
  ), cleared as (
    update public.master_list ml set mailers_received = 0, last_mailed = null, updated_at = now()
     where (ml.mailers_received <> 0 or ml.last_mailed is not null)
       and not exists (select 1 from agg where agg.parcel_key = ml.parcel_key)
    returning 1
  ), upd as (
    update public.master_list ml set mailers_received = agg.n, last_mailed = agg.last, updated_at = now()
      from agg
     where ml.parcel_key = agg.parcel_key and ml.is_current
       and (ml.mailers_received is distinct from agg.n or ml.last_mailed is distinct from agg.last)
    returning 1
  )
  select (select count(*) from upd) + (select count(*) from cleared) into n;
  return n;
end $$;
revoke all on function public.master_list_recount_letters() from public, anon, authenticated;
