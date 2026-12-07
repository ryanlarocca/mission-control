-- One letter-scan card per letter (MF January 2027, lib/scanCard.ts). NOT
-- APPLIED. Run it before the deploy that makes scan cards
-- (briefs/RUNBOOK_MF_JAN27_SCAN_CARD_AND_WARM_LINE.md).
--
-- The app claims "scan_card" once per letter before it makes the card; this
-- index is the guarantee behind it: two requests racing on the same letter
-- can't both insert. The loser gets unique_violation (23505), and
-- ensureScanCard returns the card that won.
--
-- Partial: only rows with lead_type = 'scan'. Calls, texts and forms linked
-- to the same letter are unaffected. No new table or column (leads already
-- has RLS). Idempotent. Applied with:
--   node scripts/run-migration.mjs supabase/migrations/2026-12-06_one_scan_card_per_letter.sql

create unique index if not exists leads_one_scan_card_per_letter
  on public.leads (mail_record_id)
  where lead_type = 'scan' and mail_record_id is not null;
