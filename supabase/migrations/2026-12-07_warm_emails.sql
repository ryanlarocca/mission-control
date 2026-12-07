-- Warm email (2026-12-07). Once a month every warm agent (Relationships card,
-- Agent, ladder C, with an email) gets one email from ryan@lrghomesoffers.com:
-- Ryan approves the month's template once, each person gets their own opener
-- line (from the card), the send is spread over the month at a daily cap.
-- scripts/warm-email.mjs builds a round (verify + opener), Ryan approves it,
-- the campaign engine's warm-email pass sends approved rows when due.
--
--   status  draft → approved → sent
--           held    (address check unknown, or contacted in the last 7 days; not this round)
--           skipped (his skip, or the send-time re-check said no: card no longer C, do-not-contact, suppressed)
--           failed  (the send failed; error says why)
--
-- One row per card per round (unique), so building twice never doubles.
-- Service role only: RLS on, no policies. Idempotent — safe to re-run.
-- Applied with: node scripts/run-migration.mjs supabase/migrations/2026-12-07_warm_emails.sql

create table if not exists public.warm_emails (
  id               uuid primary key default gen_random_uuid(),
  round            text not null,
  relationship_id  uuid not null references public.relationships(id) on delete cascade,
  email            text not null,
  first_name       text,
  opener           text,
  subject          text not null,
  body             text not null,
  status           text not null default 'draft',
  send_on          date,
  sent_at          timestamptz,
  gmail_message_id text,
  gmail_thread_id  text,
  verify_result    text,
  note             text,
  error            text,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);

create unique index if not exists warm_emails_round_card_key on public.warm_emails (round, relationship_id);
create index if not exists warm_emails_due_idx on public.warm_emails (status, send_on);

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'warm_emails_status_check') then
    alter table public.warm_emails add constraint warm_emails_status_check
      check (status in ('draft','approved','held','skipped','sent','failed'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'warm_emails_round_check') then
    alter table public.warm_emails add constraint warm_emails_round_check
      check (round ~ '^[0-9]{4}-[0-9]{2}$');
  end if;
end $$;

alter table public.warm_emails enable row level security;
