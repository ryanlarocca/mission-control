-- Warm owners page: three-pile pre-sort (2026-12-07). Suggestions only —
-- `decision` (Ryan's pick) is never written by scripts/warm-owner-presort.mjs.
alter table public.warm_owner_review add column if not exists presort text check (presort in ('cut', 'warm', 'call'));
alter table public.warm_owner_review add column if not exists presort_why text;
alter table public.warm_owner_review add column if not exists last_talk date;
