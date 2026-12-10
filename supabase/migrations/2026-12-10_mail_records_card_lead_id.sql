-- The card a letter was written to (2026-12-10). The January warm letters
-- carry no parcel and often no building, so a scan couldn't find the
-- person's card by address and would make a new blank one. With this set,
-- lib/scanCard ensureScanCard links the scan to that card (knownCardForRecord).
-- Idempotent.
alter table public.mail_records add column if not exists card_lead_id uuid references public.leads(id) on delete set null;
create index if not exists mail_records_card_lead_id_idx on public.mail_records (card_lead_id) where card_lead_id is not null;
