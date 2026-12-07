-- Warm January 2027 — the campaign row for the warm letter line (lib/warmLine.ts,
-- config/warm-line.json). NOT APPLIED. Run it on launch day, before the deploy
-- that flips config/warm-line.json `active` to true
-- (briefs/RUNBOOK_MF_JAN27_SCAN_CARD_AND_WARM_LINE.md).
--
-- Data only: no new table or column (campaigns already has RLS enabled). The
-- row declares source_label 'WARM-JAN-2027', so lib/campaigns.ts
-- resolveCampaignId credits every row on 408-493-0632 to it (step 0: one
-- label, one campaign — campaigns.source_label is unique).
--
-- Idempotent: inserts only when no campaign carries the label yet; re-running
-- changes nothing. Applied with:
--   node scripts/run-migration.mjs supabase/migrations/2026-12-06_warm_jan27_campaign.sql

insert into public.campaigns (name, channel, source_label, notes)
select
  'Warm January 2027',
  'direct_mail',
  'WARM-JAN-2027',
  'Personal letters to past leads (everyone who ever answered a mailer). One number on every letter: (408) 493-0632, routed as a mailer line once config/warm-line.json active = true. Set drop_date / first_drop_date / pieces_sent / total_cost when the letters go out.'
where not exists (select 1 from public.campaigns where source_label = 'WARM-JAN-2027');
