-- Guest lists (2026-12-04): a call-down list Ryan works from his phone at
-- /lists/<key> (first one: 'birthday-2026', his Dec 19 dinner, table of 10).
-- One row per person: three taps (called / confirmed / out) + an optional note.
-- Rows are added by a chat (or the page's add box). Service role only:
-- RLS on, no policies (the app reads/writes through /api/lists).
-- Idempotent — safe to re-run.
-- Applied with: node scripts/run-migration.mjs supabase/migrations/2026-12-04_guest_lists.sql

create table if not exists public.guest_list_people (
  id          uuid primary key default gen_random_uuid(),
  list_key    text not null,
  name        text not null,
  is_sub      boolean not null default false,
  sort        integer not null default 0,
  called      boolean not null default false,
  confirmed   boolean not null default false,
  is_out      boolean not null default false,
  note        text,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  constraint guest_list_people_key check (list_key ~ '^[a-z0-9-]{1,40}$'),
  constraint guest_list_people_name check (length(name) between 1 and 80)
);

create index if not exists guest_list_people_list_idx on public.guest_list_people (list_key, is_sub, sort);

alter table public.guest_list_people enable row level security;
