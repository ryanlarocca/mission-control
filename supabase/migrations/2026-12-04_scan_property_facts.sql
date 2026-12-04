-- County-record facts for the letter page's table under the map (MF January
-- 2027, Ryan 2026-12-04): lot size, building size, year built, units, stories.
-- One row per letter (mail_records.id), from the vendor file by the letter's
-- main parcel; loaded by scripts/load-scan-facts.mjs. Read only by Mission
-- Control (service role) for /api/scan/page. A blank fact is null and the
-- page leaves it off. No bedrooms / bathrooms (too spotty).
--
-- Additive and idempotent; the live list (mail_records) is not changed.
-- Applied with: node scripts/run-migration.mjs supabase/migrations/2026-12-04_scan_property_facts.sql

create table if not exists public.scan_property_facts (
  mail_record_id uuid primary key references public.mail_records(id) on delete cascade,
  parcel_number  text,
  lot_sqft       integer,
  building_sqft  integer,
  year_built     integer,
  units          integer,
  stories        numeric,
  source         text not null default 'vendor county records',
  updated_at     timestamptz not null default now()
);

alter table public.scan_property_facts enable row level security;
-- No policies on purpose: only the service role (Mission Control) reads or writes.
