-- Warm owners page reads mailing addresses from the master list (2026-12-07):
-- each review row points at its master_list row(s); /api/crms/warm-owners
-- returns those rows' mailing addresses live. Filled by
-- scripts/warm-owner-master-link.mjs. Idempotent.
alter table public.warm_owner_review add column if not exists master_ids uuid[] not null default '{}';
