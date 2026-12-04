# MF January 2027 — second mailing list + letter scan page (2026-12-03)

Owner's go: 2026-12-03 ("let's go ahead and start everything"). Three tasks, three
branches, disjoint files. **No task applies a migration, writes to the production
database, deploys, opens a PR or merges.** Push your branch, stop, and report:
what you built, what you could not verify without a database, and anything in
this brief that turned out to be wrong about the code.

Repos are public: no personal data, no real names, no secrets in code, tests,
fixtures or commit messages. Commit messages describe the change only.

## Background

- The January 2027 multifamily mailing is ~15,500 letters in 4 batches. Half get
  letter **A**, half letter **B**. B carries a small QR code in the corner; each B
  letter has its own 7-character code (lowercase letters + digits).
- The QR opens `https://www.lrghomes.com/q/<code>` — a page on the public website
  (repo `lrg-homes-website`, static HTML + Vercel functions) that shows the owner
  their building, a short video, Call / Text buttons and a few one-tap answers.
- Mission Control holds the list (`mail_records`), the lead cards, Telegram alerts
  and the do-not-contact list. All tracking lands here.
- The owner's standing rule for this project: **over-track; collect everything,
  work out what it means later.** But never show a seller that we saw them watch.
- The two phone lines printed on the letters are the April lines being reused:
  `+16504364279` (label `MFM-A`) and `+16506803671` (label `MFM-B`).
- The list is loaded **before** the mailing starts. A list whose campaign has no
  `first_drop_date` must be completely inert for live intake (see Task 1).
- Existing campaign row for this mailing (already used by the zip-cut page):
  `e49dfeef-c98a-41fa-a855-6715c22c0973`. It becomes the parent.

## Shared contract (all three tasks build to this)

### Columns added to `mail_records` (Task 1's migration)

| column | type | meaning |
|---|---|---|
| `scan_code` | text, unique on `lower(scan_code)` where not null | the code printed on a B letter |
| `printed_name` | text | the name as printed on the letter |
| `owned_since` | int | year shown on the page ("You've owned it since 1998"); null = line not shown |
| `units` | int | units in the building named in the letter |
| `latitude`, `longitude` | double precision | of that building |

One `mail_records` row = one **letter**. The typed site columns are the building
the letter names. The owner's other buildings ride in the existing `parcels`
column (pipe-separated `street, city`), which the matcher already reads
(`auto_parcel`).

### Table `scan_events` (Task 2's migration)

```
id bigint identity pk · created_at timestamptz default now()
mail_record_id uuid not null → mail_records(id) on delete cascade
campaign_id uuid not null · scan_code text not null
visitor_id text not null     -- random id kept in the browser (localStorage): one per device/browser
session_id text              -- random id per tab session
event text not null          -- ^[a-z0-9_]{1,40}$
path text · detail jsonb not null default '{}'
referrer text · user_agent text · device text   -- iphone | android | tablet | desktop | other
country text · region text · city text          -- Vercel geo headers, forwarded by the website function
is_test boolean not null default false
```
Indexes on `(mail_record_id, created_at)`, `(campaign_id, created_at)`,
`(scan_code)`. RLS enabled, no policies (service role only) — every migration in
this repo enables RLS.

`is_test` = the record is a seed, OR its campaign has no `first_drop_date`, OR
today (Pacific) is before it. Test events are stored, shown, and alerted with a
"TEST" prefix, but never counted in stats and never cause a do-not-contact write
or a lead.

Event names the page sends today (the server accepts any name matching the
pattern, so new ones need no server change):

`scan` (the letter page opened) · `page_view` (any other site page, while the
browser remembers the code) · `video_play` · `video_progress` (`detail.pct` 25 /
50 / 75) · `video_complete` · `video_replay` · `tap_call` · `tap_text` ·
`tap_option` (`detail.option` = `number` | `curious`) · `checkback`
(`detail.when` = `6m` | `1y` | `2y`) · `form_open` · `form_submit`
(`detail.option`, `detail.phone`, `detail.note`) · `optout` · `link_click`
(`detail.href`, `detail.text`) · `time_on_page` (`detail.seconds`) ·
`scroll_depth` (`detail.pct`)

### Mission Control endpoints (Task 2) — called only by the website's own function

Both check header `x-website-secret` against `WEBSITE_FORM_SECRET` exactly the way
`app/api/leads/website-form/route.ts` does, and are added to `PUBLIC_PATHS`.

`GET /api/scan/page?code=<code>` (code matched case-insensitively)
```json
{ "ok": true, "code": "abc1234", "version": "B", "test": true, "opted_out": false,
  "property": { "address": "123 Main St", "city": "San Jose", "state": "CA", "zip": "95112" },
  "owned_since": 1998, "units": 4, "has_photo": false,
  "call_number": "+16506803671", "call_display": "(650) 680-3671",
  "text_number": "+16506803671", "text_body": "Hi Ryan, I got your letter about 123 Main St.",
  "video": { "id": "letter-jan27", "src": "/assets/videos/got-a-letter-safe.mp4?v=2",
             "src_small": null, "poster": "/assets/images/got-a-letter-poster.jpg", "label": "About 1 minute" },
  "nearby": null }
```
Unknown code → 404 `{ "ok": false }`. **Never** returns the owner's name, the
mailing address, or anything else about the person: only what was printed on
their own letter about the building. Phone numbers and the video come from a new
`config/scan-page.json` keyed by parent campaign id (default entry as above; the
video is a stand-in until the real one is shot).

`GET /api/scan/photo?code=<code>` → the building's Street View photo (JPEG,
640x360, cached) or 404. Only works when env `GOOGLE_MAPS_API_KEY` is set (it is
not yet): check the free Street View metadata endpoint first, fetch the static
image once, cache the bytes in a private Supabase Storage bucket `scan-photos`
keyed by record id, serve with a long `Cache-Control`. `has_photo` in the page
payload is true only when the key is set and metadata said OK (cache the answer).

`POST /api/scan/event`
```json
{ "code": "abc1234", "visitor_id": "…", "session_id": "…", "referrer": "…",
  "user_agent": "…", "geo": { "country": "US", "region": "CA", "city": "San Jose" },
  "events": [ { "event": "scan", "path": "/q/abc1234", "detail": {}, "ts": 1764800000000 } ] }
```
Always 204 (unknown code, bad body, bots: 204 and nothing stored). Max 50 events
per call, `detail` capped at 2 KB each.

Side effects (each at most once per record per event type per Pacific day):
- first `scan` ever for the record → Telegram alert through the existing
  `sendTelegramAlert` (read how other alerts name the person and record who the
  alert is about; follow that): who (printed name), the building, letter version,
  "first scan".
- `video_complete`, `tap_option`, `checkback`, `form_submit`, `optout`, and a
  **second device** (a new `visitor_id` on a code that already has one) → alert.
- `optout` → add the building and the mailing address to the do-not-contact
  master list using the same function the phone/text opt-out path uses, source
  `scan-page`. `opted_out` is then true in the page payload.
- `form_submit` → create a website-form lead through the same intake the website
  form uses (so the usual alert, Call button and reminders happen), with the
  building's address, and link it to the record with `mail_match_method =
  'auto_code'`. Do this without editing `lib/mailMatch.ts` or `lib/mailCredit.ts`
  (Task 1 owns them and adds `auto_code` there as a strong method).
- Test events: alert with a `TEST · ` prefix, no do-not-contact write, no lead.

## Task 1 — second list (branch `cloud/mf-jan27-second-list`, repo mission-control)

Owns: `lib/mailMatch.ts`, `lib/mailCredit.ts`, `lib/campaigns.ts`,
`lib/campaignPerf.ts`, `lib/leads.ts` (only the line/label parts),
`scripts/import-mail-records.mjs`, `scripts/stamp-arrived.mjs`, new scripts, the
SQL functions behind Campaign Performance, their tests. Does **not** touch
`components/`, `middleware.ts`, `app/api/scan/`.

Read first: `briefs/BRIEF_MAILER_CREDIT_RULE_2026-11-09.md` (whole file; "Phase 2"
is this task), `lib/mailCredit.ts` header, `lib/mailMatch.ts` header + `autoLinkInner`.

1. **Migration** `supabase/migrations/2026-12-03_second_list.sql`: the
   `mail_records` columns in the contract; `leads.credit_record_id uuid` → the
   record a row's credit came from, written with the credit and never rewritten;
   backfill it for rows already credited (their current `mail_record_id`, when
   that record belongs to the row's campaign family); `campaigns.line_label text`
   (see 4). RLS unchanged. Idempotent.
2. **Per-row credit.** Segment / timing / funnel SQL (`mail_segment_stats`,
   `mail_segment_stats_piece`, `mail_segment_funnel`, and anything else that joins
   leads to records for a campaign) reads `credit_record_id`, so when a person's
   `mail_record_id` later moves to a newer list the old list keeps its responders.
   `mail_record_id` stays person-wide ("which house").
3. **Newest started list wins.** At intake, among lists whose campaign has
   started (`first_drop_date` ≤ today, Pacific): find the person's house on the
   newest one first (parcel number, then street + city, then the `parcels` other
   buildings); group by house before tie-breaking; a mailed record outranks
   `arm='none'`. A manual link is never overwritten; `rejected` stays rejected.
   When a person linked to an older list's record calls after a newer list
   containing their house has started, the person-wide link moves to the newer
   record and the newer mailing takes the credit for rows from its start on;
   older rows keep theirs.
   **A list whose campaign has not started is inert:** never searched, never a
   candidate, never linked or credited by any intake path. The only ways to link
   to it are a manual pick on the card and `auto_code` (Task 2). Add `auto_code`
   to `MailMatchMethod` and `STRONG_LINK_METHODS`.
4. **Reused lines.** Today `MFM-A` / `MFM-B` resolve through the variant fallback
   in `resolveCampaignId`. Add: a campaign may declare `line_label`; a lead whose
   `source` equals it resolves to the campaign with the latest `first_drop_date`
   ≤ the lead's date among those declaring that label (after the exact
   `source_label` step, before the legacy fallback). From January's first drop
   date every call / text on those two lines is January A or B, **including
   people who called in April** (their April rows keep April). Find where a
   returning caller inherits source / campaign at intake (voice, SMS) and make
   the newer started campaign on that line win, the way `SOURCE_OVERRIDE_NUMBERS`
   does for the NOO lines. Leave `config/email-campaigns.json` alone (the owner
   has not decided the email addresses).
5. **Campaign rows**: `scripts/setup-mf-jan27.mjs` (dry run by default,
   `--commit` writes): rename `e49dfeef-…` to "MF January 2027" (direct mail, no
   drop dates), create children "MF January 2027 — A" (`piece` A, `line_label`
   MFM-A) and "— B" (`piece` B, `line_label` MFM-B) the way
   `2026-10-12_noo_q4_ab_children.sql` did for NOO Q4. Must not disturb
   `campaign_zips` / `campaign_list_params` rows on the parent.
6. **Importer**: add the contract columns to `MAP` (CSV headers `scan_code`,
   `printed_name`, `owned_since`, `units`, `latitude`, `longitude`; `parcels` is
   already there). Remove the one-list guard. Everything else as is (arms A / B /
   seed; `piece`; batches 1–4). `stamp-arrived.mjs --drop` stamps
   `mail_records.drop_date` per batch and sets the campaign's `first_drop_date`
   on the first batch if it does not already.
7. **Opt-out by phone/text finds the letter**: the opt-out path's own match must
   work across started lists and write the matched record's building and mailing
   address to the do-not-contact master list (today some requests were saved with
   only a phone number, which cannot stop a letter). Show where this already
   happens for NOO and close the gap.
8. `scripts/unmatched-callers.mjs --campaign <parent id>`: people credited to
   the campaign family by line with no linked record (name, phone, address
   heard, newest row), for a daily hand check.
9. **Tests** (vitest, pure functions + the fake client used by existing tests):
   list not started = byte-for-byte the same decisions as today; house on both
   lists → newest started list; old list keeps its responders through
   `credit_record_id`; manual never overwritten; line label by date (April lead
   on line A stays April, January lead on line A is January A, returning April
   caller in January is January); `auto_code` is strong. `tsc --noEmit` and the
   whole vitest suite green.

**Acceptance the lead will check in production:** with the January list loaded
and not started, every number on Campaign Performance and every existing link is
unchanged.

## Task 2 — scan back end (branch `cloud/mf-jan27-scan-backend`, repo mission-control)

Owns: `supabase/migrations/2026-12-03_scan_events.sql`, `lib/scan.ts`,
`config/scan-page.json`, `app/api/scan/**`, one line in `middleware.ts`, the new
card section in `components/widgets/LeadsTab.tsx`, a new page
`app/campaigns/scans/`, tests. Does **not** touch the files Task 1 owns. Assume
the Task 1 `mail_records` columns exist.

1. Migration, endpoints and side effects exactly as in the contract.
2. `lib/scan.ts`: pure `summarizeScans(events)` → scans, first / last scan,
   days between scans, devices (distinct `visitor_id`, with device type), video
   furthest % / completed / replays, taps by kind, check-back answer, pages
   visited after the letter page (in order, with seconds on each), links clicked,
   total seconds, rough location, and a one-line **heat flag** in plain words
   ("Scanned 3 times over 9 days, watched the whole video, never called").
   Unit-tested.
3. **Card section** on the lead card, next to the "Mailed record" row, for any
   lead linked to a record with scan events: its own block, separate from notes,
   filled automatically: the heat line, then a timeline (newest first) in plain
   words, test events marked. `GET /api/scan/summary?mail_record_id=` (normal
   session auth) feeds it.
4. **Scans page** `/campaigns/scans?campaign=<parent id>`: every record with scan
   events: building, printed name, version, first scan, scans, devices, video
   furthest, taps, last activity, heat line; newest activity first; a toggle to
   show / hide test events (hidden by default once the campaign has started,
   shown before). Tap a row → the full timeline. Phone-first layout; match the
   look of `/campaigns/zips`. Link to it from Campaign Performance.
5. Tests: endpoint auth (no secret → 401), unknown code, test-mode rules, the
   once-per-day alert rule, second-device detection, `summarizeScans`.
   `tsc --noEmit` + vitest green.

## Task 3 — the letter page (branch `cloud/letter-scan-page`, repo lrg-homes-website)

The full Task 3 spec is in the session prompt (the website repo is separate).
It builds `/q/<code>`, the site-wide tracker, and `api/scan.js`, a thin proxy to
the two Mission Control endpoints above.

## Addendum — 2026-12-03 evening (approved by the owner, sent to the Task 2 and Task 3 sessions)

**Three more signals**
- `video_sound` (`detail.on` true / false): sent when the video first plays and on
  each real change. Summary: sound on / muted the whole time / turned on partway.
- `section_view` (`detail.section`) once per section per page load after half of it
  has been on screen for 2 s, and `section_time` (`detail.sections` = id → seconds)
  when the page is hidden. Section ids: `top`, `video`, `contact`, `how`, `options`,
  `reviews`, `nearby`, `optout`.
- `cold_feet`: written by the server, not the page. A `tap_call` with no inbound
  call on the tapped line in the 10 minutes after it. Found by a scheduled sweep
  (`app/api/scan/sweep`), one row per tap. `tap_call` / `tap_text` are sent by
  beacon before the phone leaves the page and carry `detail.number`.

**Alerts** (Telegram, each at most once per record per event type per Pacific day)
- `scan` on any day (first ever = "first scan"; later days = "back again: visit N,
  D days after the first"), `video_complete`, `tap_option`, `checkback`,
  `form_submit`, `optout`, second device, `tap_call`, `tap_text`, `cold_feet`.
- Each says who, the building, the letter version, what happened, and one line of
  context from the summary.
- Off switch per parent campaign in `config/scan-page.json`: `alerts` (true / false)
  and `alert_events` (the list). No code change to turn one kind or all of them off.

**Card block**: its own block, never written into `leads.notes`, a transcript or any
other free-text field. Collapsed to the heat line + last seen; tap for the timeline.

---

## As shipped (2026-12-03, late)

- **Mission Control.** Migrations `2026-12-03_second_list.sql`, `2026-12-03_scan_events.sql` and
  `2026-12-03_scan_sweep_cron.sql` are applied. Every Campaign Performance function returned the same
  output before and after, and no existing lead link changed. The January list is loaded on the parent
  campaign (15,520 rows: 15,516 letters and 4 seeds; 7,756 letter codes) and is **not started**. Do not run
  `stamp-arrived --drop` until the letters are really in the mail: that is what starts the list.
- **One change from the contract above: the page does not stay at `/q/<code>`.** Google's tag reads the
  page address by itself on some requests (`top=`, `dl=`, `form_destination`), whatever `page_location`
  says. So a script at the top of `letter.html` moves the address to `/letter` first (the code is kept for
  the tab in sessionStorage, with the browser's last scanned code as a fallback) and the Google tag is only
  loaded once the address is clean. Google is told `/letter`. Events to Mission Control keep
  `path: /q/<code>`.
- **Fixed in review.** A test opt-out no longer hides the page from the real owner after the drop
  (`optedOut(record, isTest)`).
- **Proven on the live sites.** The page payload has no owner name or mailing address. Test events are
  stored with `is_test`. Each alert kind fires once per record per day. The cold-feet sweep runs from
  pg_cron every minute. The website proxy passes device and city. `scripts/letter-check.cjs` (website
  repo) passes 106 checks. With the real Google tag, no request to another host carries a code, an address
  or a phone number.
- **Not proven live** (both need a started list; covered by unit tests and one insert that was rolled
  back): the do-not-contact write from a real opt-out, and the lead from a real form. Run both once in
  daylight before the drop: the form path texts the phone number it is given.
- **Still open.** Street View key (photos are off), the real video, the extra phone lines, the
  nearby-building list, a privacy page, and the Google Analytics side (register the `letter_*` fields and
  make the "scanned a letter" audience).
- Test scan rows from before the drop are flagged `is_test` and never counted. Clear them with
  `delete from scan_alert_claims; delete from scan_events where is_test;` if a clean page is wanted.
