-- Warm owner review (2026-12-07). The January 2027 multifamily campaign's warm
-- list (owners who ever answered a mailer, called, texted or filled the web
-- form) gets one review pass by Ryan before the big list is rebuilt: one row
-- per person with name (links to the lead card), mailing + property address,
-- a one-line history, and his pick: Cut / Cold / Warm / VIP.
--
--   cut   nothing goes to them
--   cold  they get the regular big-list letter
--   warm  they get a warm letter
--   vip   a VIP letter written one at a time
--
--   suggestion  what the 12-6 plan does today (dashed button on the page)
--   decision    null (not picked yet) | cut | cold | warm | vip  — his pick
--
-- Rows come from scripts/warm-owner-review-import.mjs, which reads the
-- campaign files on the Mac mini (names stay out of the repo). Re-running it
-- refreshes everything except decision / decided_at. Picks are only recorded
-- here; carrying them into the mailing list is the rebuild's job.
--
-- Service role only: RLS on, no policies (the app reads/writes through
-- /api/crms/warm-owners). Idempotent — safe to re-run.
-- Apply with: node scripts/run-migration.mjs supabase/migrations/2026-12-07_warm_owner_review.sql

create table if not exists public.warm_owner_review (
  ref           text primary key,                 -- R52 / T4 (warm list ref) or L27-… (big-list letter shown for context)
  num           integer,                          -- warm list number (#1–#218); null for big-list rows
  name          text,
  section       text not null,                    -- vip | regular | missing | off | extra
  phone         text,
  email         text,
  property      text,
  mails_to      text,
  on_title      text,
  summary       text,
  said          text,
  question      text,
  flag          text,
  note          text,
  tags          text[] not null default '{}',
  big_list_ids  text[] not null default '{}',
  group_name    text,
  status        text,                             -- GREEN | YELLOW | RED (12-6 draft check)
  suggestion    text,
  decision      text,
  decided_at    timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'warm_owner_review_section_check') then
    alter table public.warm_owner_review add constraint warm_owner_review_section_check
      check (section in ('vip','regular','missing','off','extra'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'warm_owner_review_suggestion_check') then
    alter table public.warm_owner_review add constraint warm_owner_review_suggestion_check
      check (suggestion is null or suggestion in ('cut','cold','warm','vip'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'warm_owner_review_decision_check') then
    alter table public.warm_owner_review add constraint warm_owner_review_decision_check
      check (decision is null or decision in ('cut','cold','warm','vip'));
  end if;
end $$;

alter table public.warm_owner_review add column if not exists why text;  -- plain reason for the suggestion

alter table public.warm_owner_review enable row level security;
