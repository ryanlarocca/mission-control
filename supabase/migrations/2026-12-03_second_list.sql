-- Second mailing list (MF January 2027) — briefs/BRIEF_MF_JAN27_LIST_AND_SCAN_PAGE_2026-12-03.md
-- Task 1, and "Phase 2" of briefs/BRIEF_MAILER_CREDIT_RULE_2026-11-09.md.
--
-- 1. mail_records: the columns the letter page needs (scan code, the name and
--    building as printed on the letter, owned-since year, units, location).
--    One mail_records row = one letter.
-- 2. leads.credit_record_id: the record a row's mailer credit came from.
--    Written with the credit (lib/mailCredit) and never rewritten, so when a
--    person's person-wide mail_record_id later moves to a newer list, the old
--    list keeps its responders. Backfilled for rows already credited.
-- 3. campaigns.line_label: a reused response line's label (MFM-A / MFM-B). A
--    lead whose source is that label resolves to the campaign with the latest
--    first_drop_date on or before the lead's date (lib/campaigns).
-- 4. Segment / timing SQL read the per-row credit:
--    coalesce(credit_record_id, mail_record_id). With the backfill below that
--    equals mail_record_id on every row today, so every number is unchanged
--    until a link moves to a newer list.
--
-- Columns only on existing tables (RLS already enabled on all three).
-- Idempotent — safe to re-run.

-- ── 1. mail_records: letter-page columns ────────────────────────────────────
alter table public.mail_records add column if not exists scan_code text;
alter table public.mail_records add column if not exists printed_name text;
alter table public.mail_records add column if not exists owned_since integer;
alter table public.mail_records add column if not exists units integer;
alter table public.mail_records add column if not exists latitude double precision;
alter table public.mail_records add column if not exists longitude double precision;
comment on column public.mail_records.scan_code is 'Code printed on a letter-B QR (7 chars, a-z0-9); unique case-insensitively. Null = no QR.';
comment on column public.mail_records.printed_name is 'The name as printed on the letter.';
comment on column public.mail_records.owned_since is 'Year shown on the letter page ("You''ve owned it since 1998"); null = line not shown.';
comment on column public.mail_records.units is 'Units in the building the letter names.';
comment on column public.mail_records.latitude is 'Latitude of the building the letter names.';
comment on column public.mail_records.longitude is 'Longitude of the building the letter names.';
create unique index if not exists mail_records_scan_code_key
  on public.mail_records (lower(scan_code)) where scan_code is not null;

-- ── 2. leads.credit_record_id ───────────────────────────────────────────────
alter table public.leads add column if not exists credit_record_id uuid references public.mail_records(id) on delete set null;
comment on column public.leads.credit_record_id is 'Mailed record this row''s campaign credit came from (lib/mailCredit). Written with the credit, never rewritten; mail_record_id stays person-wide.';
create index if not exists idx_leads_credit_record on public.leads(credit_record_id);

-- Backfill: every row already in a list's campaign family (the list's parent
-- campaign or one of its A/B children) that is linked to a record of that
-- same list. Exactly the rows the segment funnel counts today.
update public.leads l
set credit_record_id = l.mail_record_id
from public.campaigns c, public.mail_records m
where l.credit_record_id is null
  and l.mail_record_id is not null
  and l.campaign_id = c.id
  and m.id = l.mail_record_id
  and m.campaign_id = coalesce(c.parent_campaign_id, c.id);

-- ── 3. campaigns.line_label ─────────────────────────────────────────────────
alter table public.campaigns add column if not exists line_label text;
comment on column public.campaigns.line_label is 'Reused response line label (e.g. MFM-A). A lead with source = this label resolves to the campaign declaring it with the latest first_drop_date <= the lead''s date.';
create index if not exists idx_campaigns_line_label on public.campaigns(line_label) where line_label is not null;

-- ── 4. Segment / timing SQL on the per-row credit ───────────────────────────
-- Body = 2026-11-09_mailer_credit.sql with every leads → record join keyed on
-- coalesce(l.credit_record_id, l.mail_record_id) instead of l.mail_record_id.
create or replace function mail_segment_funnel(p_campaign uuid, p_piece text default null)
returns table(
  dimension text, segment text, pieces bigint,
  responses bigint, removals bigint, real_responses bigint, leads bigint,
  appointments bigint, offers bigint, pending bigint, closed bigint
)
language sql stable as $$
  with fam as (
    select id from campaigns where id = p_campaign or parent_campaign_id = p_campaign
  ),
  start as (
    select first_drop_date as d from campaigns where id = p_campaign
  ),
  -- the people (by record) who answered: a credited inbound row on/after the start
  answered as (
    select distinct coalesce(l.credit_record_id, l.mail_record_id) as rec
    from leads l, start
    where coalesce(l.credit_record_id, l.mail_record_id) is not null
      and l.campaign_id in (select id from fam)
      and (l.twilio_number is not null or l.lead_type = 'form')
      and start.d is not null
      and (l.created_at at time zone 'America/Los_Angeles')::date >= start.d
  ),
  lr as (
    select coalesce(l.credit_record_id, l.mail_record_id) as rec,
      bool_or(coalesce(l.is_dnc, false)) as r_dnc,
      bool_or(not coalesce(l.is_junk, false) and l.campaign_id in (select id from fam)) as r_nonjunk,
      bool_or(l.became_lead_at is not null and (l.became_lead_at at time zone 'America/Los_Angeles')::date >= (select d from start)) as r_lead,
      bool_or(l.appointment_at is not null and (l.created_at at time zone 'America/Los_Angeles')::date >= (select d from start)) as r_appt,
      bool_or(l.offer_verbalized_at is not null and (l.offer_verbalized_at at time zone 'America/Los_Angeles')::date >= (select d from start)) as r_offer,
      bool_or(l.pending_at is not null and (l.pending_at at time zone 'America/Los_Angeles')::date >= (select d from start)) as r_pending,
      bool_or(l.deal_closed_at is not null and (l.deal_closed_at at time zone 'America/Los_Angeles')::date >= (select d from start)) as r_closed
    from leads l
    where coalesce(l.credit_record_id, l.mail_record_id) in (select rec from answered)
    group by coalesce(l.credit_record_id, l.mail_record_id)
  ),
  mailed as (
    select m.*,
      (lr.rec is not null) as r_any,
      coalesce(lr.r_dnc, false) as r_dnc,
      coalesce(lr.r_nonjunk, false) as r_nonjunk,
      coalesce(lr.r_lead, false) as r_lead,
      coalesce(lr.r_appt, false) as r_appt,
      coalesce(lr.r_offer, false) as r_offer,
      coalesce(lr.r_pending, false) as r_pending,
      coalesce(lr.r_closed, false) as r_closed
    from mail_records m
    left join lr on lr.rec = m.id
    where m.campaign_id = p_campaign and m.is_seed = false and m.arm in ('A', 'B', 'C')
      and (p_piece is null or m.piece = p_piece)
  ),
  dims as (
    select d.dimension, d.segment, m.r_any, m.r_dnc, m.r_nonjunk, m.r_lead, m.r_appt, m.r_offer, m.r_pending, m.r_closed
    from mailed m
    cross join lateral (values
      ('arm', m.arm),
      ('county', m.county),
      ('batch', m.batch::text),
      ('tenure_bucket', m.tenure_bucket),
      ('imp_tercile', m.imp_tercile),
      ('year_built_bucket', m.year_built_bucket),
      ('owner_type', m.owner_type),
      ('estate_language', case when m.estate_language then 'yes' else 'no' end),
      ('family_transfer', case when m.family_transfer then 'yes' else 'no' end),
      ('out_of_state', case when m.out_of_state then 'yes' else 'no' end),
      ('multi_parcel_personal', case when m.multi_parcel_personal then 'yes' else 'no' end),
      ('any_signal', case when m.any_signal then 'yes' else 'no' end),
      ('po_box', case when m.po_box then 'yes' else 'no' end),
      ('managed', case when m.managed then 'yes' else 'no' end),
      ('out_of_county', case when m.out_of_county then 'yes' else 'no' end),
      ('prior_mail', coalesce(m.prior_mail, 'fresh')),
      ('prior_pieces', case when m.prior_pieces is null then 'unknown' when m.prior_pieces >= 4 then '4+' else m.prior_pieces::text end),
      ('piece', coalesce(m.piece, 'unknown'))
    ) as d(dimension, segment)
  )
  select dimension, coalesce(segment, 'unknown') as segment,
    count(*) as pieces,
    count(*) filter (where r_any) as responses,
    count(*) filter (where r_dnc) as removals,
    count(*) filter (where r_nonjunk and not r_dnc) as real_responses,
    count(*) filter (where r_lead) as leads,
    count(*) filter (where r_appt) as appointments,
    count(*) filter (where r_offer) as offers,
    count(*) filter (where r_pending) as pending,
    count(*) filter (where r_closed) as closed
  from dims
  group by 1, 2
  order by 1, 2;
$$;

CREATE OR REPLACE FUNCTION mail_response_timing(p_campaign uuid)
RETURNS TABLE(batch int, pieces bigint, responders bigint, median_days numeric, p25_days numeric, p75_days numeric, weekly jsonb)
LANGUAGE sql STABLE AS $$
  WITH fam AS (
    SELECT id FROM campaigns WHERE id = p_campaign OR parent_campaign_id = p_campaign
  ),
  start AS (
    SELECT first_drop_date AS d FROM campaigns WHERE id = p_campaign
  ),
  mailed AS (
    SELECT m.batch,
           coalesce(m.arrived_at, m.drop_date) AS arrived,
           (SELECT min(l.created_at) FROM leads l
             WHERE coalesce(l.credit_record_id, l.mail_record_id) = m.id AND coalesce(l.is_junk, false) = false
               AND l.campaign_id IN (SELECT id FROM fam)
               AND (l.twilio_number IS NOT NULL OR l.lead_type = 'form')
               AND (l.created_at AT TIME ZONE 'America/Los_Angeles')::date >= (SELECT d FROM start)) AS first_inbound
    FROM mail_records m
    WHERE m.campaign_id = p_campaign AND m.is_seed = false AND m.arm IN ('A', 'B', 'C')
  ),
  timed AS (
    SELECT batch, first_inbound,
           CASE WHEN arrived IS NOT NULL AND first_inbound IS NOT NULL
                THEN (first_inbound AT TIME ZONE 'America/Los_Angeles')::date - arrived
           END AS days
    FROM mailed
  ),
  weeks AS (
    SELECT batch, floor(days / 7.0)::int AS week, count(*) AS n
    FROM timed WHERE days IS NOT NULL GROUP BY 1, 2
  ),
  weekly AS (
    SELECT batch, jsonb_object_agg(week::text, n ORDER BY week) AS weekly FROM weeks GROUP BY 1
  ),
  stats AS (
    SELECT batch,
           count(*) AS pieces,
           count(*) FILTER (WHERE first_inbound IS NOT NULL) AS responders,
           round((percentile_cont(0.5)  WITHIN GROUP (ORDER BY days))::numeric, 1) AS median_days,
           round((percentile_cont(0.25) WITHIN GROUP (ORDER BY days))::numeric, 1) AS p25_days,
           round((percentile_cont(0.75) WITHIN GROUP (ORDER BY days))::numeric, 1) AS p75_days
    FROM timed GROUP BY 1
  )
  SELECT s.batch, s.pieces, s.responders, s.median_days, s.p25_days, s.p75_days,
         coalesce(w.weekly, '{}'::jsonb) AS weekly
  FROM stats s
  LEFT JOIN weekly w ON w.batch IS NOT DISTINCT FROM s.batch
  ORDER BY s.batch NULLS LAST;
$$;

-- Same, one creative (A/B piece children). Keep in lockstep with the above;
-- the only difference is `AND m.piece = p_piece`.
CREATE OR REPLACE FUNCTION mail_response_timing_piece(p_campaign uuid, p_piece text)
RETURNS TABLE(batch int, pieces bigint, responders bigint, median_days numeric, p25_days numeric, p75_days numeric, weekly jsonb)
LANGUAGE sql STABLE AS $$
  WITH fam AS (
    SELECT id FROM campaigns WHERE id = p_campaign OR parent_campaign_id = p_campaign
  ),
  start AS (
    SELECT first_drop_date AS d FROM campaigns WHERE id = p_campaign
  ),
  mailed AS (
    SELECT m.batch,
           coalesce(m.arrived_at, m.drop_date) AS arrived,
           (SELECT min(l.created_at) FROM leads l
             WHERE coalesce(l.credit_record_id, l.mail_record_id) = m.id AND coalesce(l.is_junk, false) = false
               AND l.campaign_id IN (SELECT id FROM fam)
               AND (l.twilio_number IS NOT NULL OR l.lead_type = 'form')
               AND (l.created_at AT TIME ZONE 'America/Los_Angeles')::date >= (SELECT d FROM start)) AS first_inbound
    FROM mail_records m
    WHERE m.campaign_id = p_campaign AND m.is_seed = false AND m.arm IN ('A', 'B', 'C')
      AND m.piece = p_piece
  ),
  timed AS (
    SELECT batch, first_inbound,
           CASE WHEN arrived IS NOT NULL AND first_inbound IS NOT NULL
                THEN (first_inbound AT TIME ZONE 'America/Los_Angeles')::date - arrived
           END AS days
    FROM mailed
  ),
  weeks AS (
    SELECT batch, floor(days / 7.0)::int AS week, count(*) AS n
    FROM timed WHERE days IS NOT NULL GROUP BY 1, 2
  ),
  weekly AS (
    SELECT batch, jsonb_object_agg(week::text, n ORDER BY week) AS weekly FROM weeks GROUP BY 1
  ),
  stats AS (
    SELECT batch,
           count(*) AS pieces,
           count(*) FILTER (WHERE first_inbound IS NOT NULL) AS responders,
           round((percentile_cont(0.5)  WITHIN GROUP (ORDER BY days))::numeric, 1) AS median_days,
           round((percentile_cont(0.25) WITHIN GROUP (ORDER BY days))::numeric, 1) AS p25_days,
           round((percentile_cont(0.75) WITHIN GROUP (ORDER BY days))::numeric, 1) AS p75_days
    FROM timed GROUP BY 1
  )
  SELECT s.batch, s.pieces, s.responders, s.median_days, s.p25_days, s.p75_days,
         coalesce(w.weekly, '{}'::jsonb) AS weekly
  FROM stats s
  LEFT JOIN weekly w ON w.batch IS NOT DISTINCT FROM s.batch
  ORDER BY s.batch NULLS LAST;
$$;

-- The older segment reports (no route calls them since 2026-10-24; kept in
-- step so nothing that does call them counts a moved person twice). Body =
-- 2026-10-10_mail_records_piece.sql / 2026-10-12_noo_q4_ab_children.sql with
-- the per-row key.
CREATE OR REPLACE FUNCTION mail_segment_stats(p_campaign uuid)
RETURNS TABLE(dimension text, segment text, pieces bigint, responders bigint)
LANGUAGE sql STABLE AS $$
  WITH mailed AS (
    SELECT m.*,
           EXISTS (SELECT 1 FROM leads l WHERE coalesce(l.credit_record_id, l.mail_record_id) = m.id AND coalesce(l.is_junk, false) = false) AS responded
    FROM mail_records m
    WHERE m.campaign_id = p_campaign AND m.is_seed = false AND m.arm IN ('A', 'B', 'C')
  ),
  dims AS (
    SELECT d.dimension, d.segment, m.responded
    FROM mailed m
    CROSS JOIN LATERAL (VALUES
      ('arm', m.arm),
      ('county', m.county),
      ('batch', m.batch::text),
      ('tenure_bucket', m.tenure_bucket),
      ('imp_tercile', m.imp_tercile),
      ('year_built_bucket', m.year_built_bucket),
      ('owner_type', m.owner_type),
      ('estate_language', CASE WHEN m.estate_language THEN 'yes' ELSE 'no' END),
      ('family_transfer', CASE WHEN m.family_transfer THEN 'yes' ELSE 'no' END),
      ('out_of_state', CASE WHEN m.out_of_state THEN 'yes' ELSE 'no' END),
      ('multi_parcel_personal', CASE WHEN m.multi_parcel_personal THEN 'yes' ELSE 'no' END),
      ('any_signal', CASE WHEN m.any_signal THEN 'yes' ELSE 'no' END),
      ('po_box', CASE WHEN m.po_box THEN 'yes' ELSE 'no' END),
      ('managed', CASE WHEN m.managed THEN 'yes' ELSE 'no' END),
      ('out_of_county', CASE WHEN m.out_of_county THEN 'yes' ELSE 'no' END),
      ('prior_mail', coalesce(m.prior_mail, 'fresh')),
      ('piece', coalesce(m.piece, 'unknown'))
    ) AS d(dimension, segment)
  )
  SELECT dimension, coalesce(segment, 'unknown') AS segment, count(*) AS pieces, count(*) FILTER (WHERE responded) AS responders
  FROM dims
  GROUP BY 1, 2
  ORDER BY 1, 2;
$$;

CREATE OR REPLACE FUNCTION mail_segment_stats_piece(p_campaign uuid, p_piece text)
RETURNS TABLE(dimension text, segment text, pieces bigint, responders bigint)
LANGUAGE sql STABLE AS $$
  WITH mailed AS (
    SELECT m.*,
           EXISTS (SELECT 1 FROM leads l WHERE coalesce(l.credit_record_id, l.mail_record_id) = m.id AND coalesce(l.is_junk, false) = false) AS responded
    FROM mail_records m
    WHERE m.campaign_id = p_campaign AND m.is_seed = false AND m.arm IN ('A', 'B', 'C')
      AND m.piece = p_piece
  ),
  dims AS (
    SELECT d.dimension, d.segment, m.responded
    FROM mailed m
    CROSS JOIN LATERAL (VALUES
      ('arm', m.arm),
      ('county', m.county),
      ('batch', m.batch::text),
      ('tenure_bucket', m.tenure_bucket),
      ('imp_tercile', m.imp_tercile),
      ('year_built_bucket', m.year_built_bucket),
      ('owner_type', m.owner_type),
      ('estate_language', CASE WHEN m.estate_language THEN 'yes' ELSE 'no' END),
      ('family_transfer', CASE WHEN m.family_transfer THEN 'yes' ELSE 'no' END),
      ('out_of_state', CASE WHEN m.out_of_state THEN 'yes' ELSE 'no' END),
      ('multi_parcel_personal', CASE WHEN m.multi_parcel_personal THEN 'yes' ELSE 'no' END),
      ('any_signal', CASE WHEN m.any_signal THEN 'yes' ELSE 'no' END),
      ('po_box', CASE WHEN m.po_box THEN 'yes' ELSE 'no' END),
      ('managed', CASE WHEN m.managed THEN 'yes' ELSE 'no' END),
      ('out_of_county', CASE WHEN m.out_of_county THEN 'yes' ELSE 'no' END),
      ('prior_mail', coalesce(m.prior_mail, 'fresh')),
      ('piece', coalesce(m.piece, 'unknown'))
    ) AS d(dimension, segment)
  )
  SELECT dimension, coalesce(segment, 'unknown') AS segment, count(*) AS pieces, count(*) FILTER (WHERE responded) AS responders
  FROM dims
  GROUP BY 1, 2
  ORDER BY 1, 2;
$$;
