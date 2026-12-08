-- Warm owners: conversation review (2026-12-07). A SEPARATE list from
-- warm_owner_review: helpers read each person's whole card (texts, call
-- transcripts, notes, county data) and suggest VIP / Warm / Cold / Cut with
-- the quote that decided it. Suggestions only — nothing here changes Ryan's
-- picks on the Warm owners page. Loaded by scripts/warm-owner-conv-load.mjs.
create table if not exists public.warm_owner_conv_review (
  ref text primary key,
  num integer,
  pick text not null check (pick in ('vip', 'warm', 'cold', 'cut')),
  reason text,
  quote text,
  quote_src text,
  unsure boolean not null default false,
  needs_address boolean not null default false,
  reviewed_at timestamptz not null default now()
);
alter table public.warm_owner_conv_review enable row level security;
