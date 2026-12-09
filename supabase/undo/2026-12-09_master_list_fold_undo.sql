-- UNDO the 2026-12-09 "one row per property" fold of the master list.
-- Puts every master_list row's state back exactly as it was before the fold,
-- from the copy taken inside the fold transaction
-- (public.master_list_backup_20261209), and removes the new columns.
--
-- Run in this order:
--   1. node scripts/run-migration.mjs supabase/undo/2026-12-09_master_list_fold_undo.sql
--   2. re-create the 2026-12-07 functions (all idempotent):
--        node scripts/run-migration.mjs supabase/migrations/2026-12-07_master_list.sql
--        node scripts/run-migration.mjs supabase/migrations/2026-12-07_master_list_lead_trigger.sql
--        node scripts/run-migration.mjs supabase/migrations/2026-12-07_master_list_drops.sql
--   3. git revert the code commit that came with the fold (lib/masterList.ts reads property_key).
-- Lead links / statuses written AFTER the fold are lost by step 1: check
-- master_list_fold_log and leads.mail_record_id changes since the fold first.
-- Rows added after the fold (new loads) are kept as they are.

begin;
update public.master_list m set
  is_current = b.is_current, mailers_received = b.mailers_received, last_mailed = b.last_mailed,
  status = b.status, talked_to_on = b.talked_to_on, lead_id = b.lead_id, notes = b.notes, updated_at = now()
from public.master_list_backup_20261209 b where b.id = m.id;

drop function if exists public.master_list_refresh_current(text);
drop aggregate if exists public.array_agg_flat(text[]);
drop function if exists public.array_agg_flat_sfunc(text[], text[]);
alter table public.master_list drop constraint if exists master_list_status_values;
drop index if exists public.master_list_property;
drop index if exists public.master_list_property_current;
drop index if exists public.master_list_owner_match;
alter table public.master_list
  drop column if exists property_key, drop column if exists other_addresses,
  drop column if exists previous_owner, drop column if exists previous_owner_date, drop column if exists previous_owner_source,
  drop column if exists folded_into, drop column if exists fold_batch,
  drop column if exists owner_match_key, drop column if exists mail_match_key;
-- The 12-07 trigger function (step 2) replaces the new one; these helpers go after it.
alter table if exists public.master_list_fold_log rename to master_list_fold_log_undone_20261209;
commit;
-- after step 2:
--   drop function if exists public.master_status_rank(text);
--   drop function if exists public.master_owner_same(text, text);
