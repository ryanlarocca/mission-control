-- Warm list sort (2026-12-07). The mailbox search of info@ + ryan@ (12-6/12-7)
-- found ~760 agent addresses Ryan has really dealt with. Before anyone joins
-- the warm email list he sorts them on the Relationships tab's "Warm list"
-- screen: Warm / Cold / Cut, one tap each. Every row arrives pre-sorted
-- (suggestion + reason) and cross-checked against the live data (card,
-- ladder, cold list status, suppression) by scripts/warm-list-import.mjs.
--
--   suggestion  warm | cold | cut | done   (done = already warm or higher on a card)
--   decision    null (not sorted yet) | warm | cold | cut   — his pick
--   applied_at  set once his pick has been carried into the card / cold list
--
-- Service role only: RLS on, no policies (the app reads/writes through
-- /api/crms/warm-list). Idempotent — safe to re-run.
-- Applied with: node scripts/run-migration.mjs supabase/migrations/2026-12-07_warm_candidates.sql

create table if not exists public.warm_candidates (
  id               uuid primary key default gen_random_uuid(),
  email            text not null,
  name             text,
  brokerage        text,
  last_exchange    date,
  kind             text,
  said             text,
  mailboxes        text[] not null default '{}',
  confidence       text,
  suggestion       text not null,
  reason           text,
  flags            text[] not null default '{}',
  relationship_id  uuid references public.relationships(id) on delete set null,
  card_ladder      text,
  cold_status      text,
  duplicate_of     text,
  decision         text,
  decided_at       timestamptz,
  applied_at       timestamptz,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);

create unique index if not exists warm_candidates_email_key on public.warm_candidates (email);  -- stored lowercase by the import

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'warm_candidates_suggestion_check') then
    alter table public.warm_candidates add constraint warm_candidates_suggestion_check
      check (suggestion in ('warm','cold','cut','done'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'warm_candidates_decision_check') then
    alter table public.warm_candidates add constraint warm_candidates_decision_check
      check (decision is null or decision in ('warm','cold','cut'));
  end if;
end $$;

alter table public.warm_candidates enable row level security;
