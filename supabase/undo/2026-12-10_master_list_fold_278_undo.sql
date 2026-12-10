-- UNDO the 2026-12-10 fold of the 267 review APNs (scripts/master-list-fold-278.mjs,
-- fold_batch 'fold-278-2026-12-10'). Only that batch is reversed; the 12-9 fold stays.
-- Every step logged the row's values just before it changed them, so the steps are
-- reversed newest first. Afterwards letters are recounted.
--   node scripts/run-migration.mjs supabase/undo/2026-12-10_master_list_fold_278_undo.sql
-- Last resort: the full export taken just before, in
-- marketing-machine/january-2027/data/master-audit-2026-12-09/backup_before_fold278/.

begin;
-- 5. previous owner
with f as (select distinct on (row_id) row_id, before from public.master_list_fold_log
            where fold_batch = 'fold-278-2026-12-10' and action = 'previous-owner' order by row_id, id)
update public.master_list m set previous_owner = f.before->>'previous_owner', previous_owner_date = f.before->>'previous_owner_date',
       previous_owner_source = f.before->>'previous_owner_source', updated_at = now()
  from f where m.id = f.row_id;

-- 4. units / sq ft / price
with f as (select distinct on (row_id) row_id, before from public.master_list_fold_log
            where fold_batch = 'fold-278-2026-12-10' and action = 'facts-copied' order by row_id, id)
update public.master_list m set number_of_units = f.before->>'number_of_units', building_area = f.before->>'building_area',
       sales_price = f.before->>'sales_price', updated_at = now()
  from f where m.id = f.row_id;

-- 3. owner + mailbox + last sale
with f as (select distinct on (row_id) row_id, before from public.master_list_fold_log
            where fold_batch = 'fold-278-2026-12-10' and action = 'owner-from-latest-sale' order by row_id, id)
update public.master_list m set
  owner_name = f.before->>'owner_name', owner_name2 = f.before->>'owner_name2',
  owner1_first_name = f.before->>'owner1_first_name', owner1_last_name = f.before->>'owner1_last_name',
  owner2_first_name = f.before->>'owner2_first_name', owner2_last_name = f.before->>'owner2_last_name',
  owner_type = f.before->>'owner_type', owner_occupied = f.before->>'owner_occupied',
  full_mail_address = f.before->>'full_mail_address', mail_address = f.before->>'mail_address',
  mail_address_city = f.before->>'mail_address_city', mail_address_state = f.before->>'mail_address_state',
  mail_address_zip = f.before->>'mail_address_zip', mail_address_zip4 = f.before->>'mail_address_zip4',
  mail_carrier_route = f.before->>'mail_carrier_route', sale_date = f.before->>'sale_date',
  sales_price = f.before->>'sales_price', deed_type = f.before->>'deed_type',
  seller1_first_name = f.before->>'seller1_first_name', seller1_last_name = f.before->>'seller1_last_name', updated_at = now()
  from f where m.id = f.row_id;

-- 2. current row + our columns
with f as (select distinct on (row_id) row_id, before from public.master_list_fold_log
            where fold_batch = 'fold-278-2026-12-10' and action in ('kept', 'moved-from') order by row_id, id)
update public.master_list m set
  is_current = (f.before->>'is_current')::boolean, status = f.before->>'status', lead_id = (f.before->>'lead_id')::uuid,
  talked_to_on = (f.before->>'talked_to_on')::date, notes = f.before->>'notes',
  mailers_received = coalesce((f.before->>'mailers_received')::int, 0), last_mailed = f.before->>'last_mailed',
  other_addresses = case when f.before->'other_addresses' = 'null'::jsonb then null else array(select jsonb_array_elements_text(f.before->'other_addresses')) end,
  previous_owner = f.before->>'previous_owner', previous_owner_date = f.before->>'previous_owner_date', previous_owner_source = f.before->>'previous_owner_source',
  folded_into = (f.before->>'folded_into')::uuid, fold_batch = f.before->>'fold_batch', updated_at = now()
  from f where m.id = f.row_id;

-- 1. property keys
with f as (select distinct on (row_id) row_id, before from public.master_list_fold_log
            where fold_batch = 'fold-278-2026-12-10' and action = 'property-key' order by row_id, id)
update public.master_list m set property_key = f.before->>'property_key', updated_at = now()
  from f where m.id = f.row_id;

update public.master_list_fold_log set fold_batch = 'fold-278-2026-12-10-undone' where fold_batch = 'fold-278-2026-12-10';
select public.master_list_recount_letters();
commit;
