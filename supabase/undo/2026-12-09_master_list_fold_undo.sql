-- UNDO the 2026-12-09 "one row per property" fold of the master list.
-- The fold logged every row whose own columns it changed in
-- public.master_list_fold_log (fold_batch 'fold-2026-12-09'): the row's
-- is_current, status, lead_id, talked_to_on and notes BEFORE the fold. This puts
-- them back and removes the new columns. (Last resort: the full CSV/SQL export
-- in marketing-machine/january-2027/data/master-audit-2026-12-09/backup_before_fold/.)
--
-- Run in this order:
--   1. node scripts/run-migration.mjs supabase/undo/2026-12-09_master_list_fold_undo.sql
--   2. re-create the 2026-12-07 functions (all idempotent):
--        node scripts/run-migration.mjs supabase/migrations/2026-12-07_master_list.sql
--        node scripts/run-migration.mjs supabase/migrations/2026-12-07_master_list_lead_trigger.sql
--        node scripts/run-migration.mjs supabase/migrations/2026-12-07_master_list_drops.sql
--   3. recount letters the old way: select public.master_list_recount_letters();
--   4. drop function if exists public.master_status_rank(text);
--      drop function if exists public.master_owner_same(text, text);
--   5. git revert the code commit that came with the fold (lib/masterList.ts reads property_key).
-- Lead links / statuses written AFTER the fold stay only if they're on rows
-- the fold never touched: check leads changed since the fold first.

begin;
with first as (
  select distinct on (row_id) row_id, before
    from public.master_list_fold_log
   where fold_batch = 'fold-2026-12-09' and action in ('kept', 'moved-from')
   order by row_id, id
)
update public.master_list m set
  is_current = (f.before->>'is_current')::boolean,
  status = f.before->>'status',
  lead_id = (f.before->>'lead_id')::uuid,
  talked_to_on = (f.before->>'talked_to_on')::date,
  notes = f.before->>'notes',
  updated_at = now()
from first f where m.id = f.row_id;

drop trigger if exists master_list_keys on public.master_list;
drop function if exists public.master_list_keys();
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
alter table if exists public.master_list_fold_log rename to master_list_fold_log_undone_20261209;
commit;
