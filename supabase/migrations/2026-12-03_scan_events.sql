-- Letter scan tracking (MF January 2027 — briefs/BRIEF_MF_JAN27_LIST_AND_SCAN_PAGE_2026-12-03.md, Task 2).
--
-- B letters carry a QR code that opens lrghomes.com/q/<code>. The website's
-- own function forwards what the visitor does there to /api/scan/event, which
-- writes one row per event here (service role only; RLS on, no policies).
--
--   scan_events        every event from the letter page and the rest of the
--                      site while the browser remembers the code
--   scan_alert_claims  "this side effect already happened" — one row per
--                      record per key (e.g. 'first_scan', 'video_complete:2027-01-20');
--                      the primary key makes the once-per-day rule atomic
--   scan_photo_checks  cached Street View answer per record (has_photo)
--   storage bucket scan-photos (private): the cached Street View JPEGs
--
-- Needs mail_records.scan_code etc. from 2026-12-03_second_list.sql (Task 1).
-- Idempotent — safe to re-run.
-- Applied with: node scripts/run-migration.mjs supabase/migrations/2026-12-03_scan_events.sql

create table if not exists public.scan_events (
  id             bigint generated always as identity primary key,
  created_at     timestamptz not null default now(),
  mail_record_id uuid not null references public.mail_records(id) on delete cascade,
  campaign_id    uuid not null,
  scan_code      text not null,
  visitor_id     text not null,
  session_id     text,
  event          text not null,
  path           text,
  detail         jsonb not null default '{}'::jsonb,
  referrer       text,
  user_agent     text,
  device         text,
  country        text,
  region         text,
  city           text,
  is_test        boolean not null default false,
  constraint scan_events_event_name check (event ~ '^[a-z0-9_]{1,40}$'),
  constraint scan_events_device check (device is null or device in ('iphone', 'android', 'tablet', 'desktop', 'other'))
);

create index if not exists scan_events_record_created_idx on public.scan_events (mail_record_id, created_at);
create index if not exists scan_events_campaign_created_idx on public.scan_events (campaign_id, created_at);
create index if not exists scan_events_code_idx on public.scan_events (scan_code);

alter table public.scan_events enable row level security;
-- No policies on purpose: only the service role (Mission Control) reads or writes.

create table if not exists public.scan_alert_claims (
  mail_record_id uuid not null references public.mail_records(id) on delete cascade,
  claim_key      text not null,
  created_at     timestamptz not null default now(),
  primary key (mail_record_id, claim_key)
);

alter table public.scan_alert_claims enable row level security;

create table if not exists public.scan_photo_checks (
  mail_record_id uuid primary key references public.mail_records(id) on delete cascade,
  status         text not null,               -- ok | none
  stored         boolean not null default false, -- JPEG saved in the scan-photos bucket
  checked_at     timestamptz not null default now(),
  constraint scan_photo_checks_status check (status in ('ok', 'none'))
);

alter table public.scan_photo_checks enable row level security;

-- Private bucket for the cached Street View photos, keyed by record id.
insert into storage.buckets (id, name, public)
values ('scan-photos', 'scan-photos', false)
on conflict (id) do nothing;
