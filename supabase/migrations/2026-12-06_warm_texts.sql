-- Warm text round (2026-12-06, agent funnel phase 5): agents on ladder C with
-- no email get one text about every 4 months. Each round (a Pacific month,
-- e.g. '2027-02') the Relationships tab's Text round screen drafts one text
-- per person who is due, Ryan approves / edits / skips each, then one Release
-- schedules them (at most 3 a day per number, 9:30 AM–4:30 PM Pacific). The
-- campaign engine on the Mac mini sends scheduled rows when their time comes.
--
--   status  draft → approved → scheduled → sent
--           skipped (his skip, or the send-time re-check said no)
--           failed  (the send failed; error says why)
--   route   cell      = his cell through the Mac mini sidecar
--           card_line = the business-card line (Twilio)
--
-- history (jsonb): the last few lines of the text thread the draft was written
-- from, shown on the screen next to the draft ([{ at, fromMe, text, via? }]).
--
-- One row per card per round (unique index), so building a round twice
-- never makes a second draft. Service role only: RLS on, no policies (the
-- app reads/writes through /api/crms/warm-texts). Idempotent — safe to re-run.
-- Applied with: node scripts/run-migration.mjs supabase/migrations/2026-12-06_warm_texts.sql

create table if not exists public.warm_texts (
  id               uuid primary key default gen_random_uuid(),
  relationship_id  uuid not null references public.relationships(id) on delete cascade,
  round            text not null,
  draft            text,
  final_text       text,
  status           text not null default 'draft',
  route            text not null,
  history          jsonb not null default '[]'::jsonb,
  send_at          timestamptz,
  sent_at          timestamptz,
  touch_id         uuid references public.relationship_touches(id) on delete set null,
  error            text,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'warm_texts_status_check') then
    alter table public.warm_texts add constraint warm_texts_status_check
      check (status in ('draft','approved','skipped','scheduled','sent','failed'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'warm_texts_route_check') then
    alter table public.warm_texts add constraint warm_texts_route_check
      check (route in ('cell','card_line'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'warm_texts_round_check') then
    alter table public.warm_texts add constraint warm_texts_round_check
      check (round ~ '^[0-9]{4}-[0-9]{2}$');
  end if;
end $$;

-- One row per card per round.
create unique index if not exists warm_texts_card_round_uidx on public.warm_texts (relationship_id, round);
-- The engine's pick: scheduled rows by send time.
create index if not exists warm_texts_due_idx on public.warm_texts (send_at) where status = 'scheduled';
create index if not exists warm_texts_round_idx on public.warm_texts (round);

alter table public.warm_texts enable row level security;

comment on table public.warm_texts is 'Warm text round: one text per ladder-C agent with no email, about every 4 months. Drafted and released on the Relationships tab (Text round), sent by scripts/campaign-engine.mjs.';
