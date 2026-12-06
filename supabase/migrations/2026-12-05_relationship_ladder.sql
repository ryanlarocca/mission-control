-- Relationships ladder (2026-12-05) — Ryan's new sort of his contacts, taken
-- on the Cleanup page:
--   A = call/text about monthly      B = call/text about every 60 days
--   C = warm email                   D = cold email
--   E = let go (off every list; not blocked)
-- Do-not-contact stays where it is (status = 'do_not_contact').
--
-- Recorded only: nothing reads this column yet, so the daily queue (which runs
-- on `tier`) and the email senders are unchanged until the rest is built.
--
-- Columns only on an existing table (RLS already enabled). Idempotent.
alter table public.relationships add column if not exists ladder text;
alter table public.relationships add column if not exists ladder_at timestamptz;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'relationships_ladder_check') then
    alter table public.relationships add constraint relationships_ladder_check
      check (ladder is null or ladder in ('A','B','C','D','E'));
  end if;
end $$;
comment on column public.relationships.ladder is 'Ryan''s ladder pick from the Cleanup sorter: A/B phone, C warm email, D cold email, E let go. Null = not sorted yet.';
comment on column public.relationships.ladder_at is 'When the ladder pick was last set.';
