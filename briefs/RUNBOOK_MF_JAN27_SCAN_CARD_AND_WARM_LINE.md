# Runbook — scan cards (MF January 2027) + the warm letter line (Warm January 2027)

Branch `mf-jan27-scan-card-warm-line` (2026-12-06). Nothing here is applied yet.

## 1. "A scan makes a card" (letter page)

No migration. The card is a `leads` row with `lead_type = 'scan'`, source
`Letter scan`, no phone / email / `twilio_number`, linked to the letter
(`mail_record_id`, `auto_code`) and its A/B campaign. Find them later with
`select * from leads where lead_type = 'scan'` (warm-campaign list:
`... and coalesce(is_dnc, false) = false`). Check-back cards carry a
`followup_reason` starting `Asked on the letter page to hear back in`.

Steps:
1. Merge + deploy the branch **before** the first `stamp-arrived --drop`.
   Before the drop every scan is a test scan: no card is ever made, so the
   deploy changes nothing live until the list starts.
2. Mac mini: pull the repo so `scripts/judge.js` (skips scan rows),
   `scripts/drip-engine.js` and `scripts/autopilot.js` (export-only change)
   run the new code. The judge is the one sweep that would otherwise read a
   check-back card's phone.
3. Website builder: the page sends `checkback` (`{ when: "3m" | "6m" | "1y" }`)
   on the chip and, optionally, `checkback_contact`
   (`{ when, name?, phone?, property?, note?, hp?, elapsed_ms? }`). `hp` /
   `elapsed_ms` are optional spam guards (same rules as the letter form) —
   send them if the mini form has a trap box / a start time.
4. Daylight check after the drop, on one real letter: scan → a card appears
   (Leads tab, source "Letter scan"), not on Follow Ups; tap 3 months → card
   due in 3 months; call the letter's line from the number given → the call
   joins that card.

## 2. The warm letter line — (408) 493-0632

What routes / labels that number today:
- Twilio: friendly name "Office - Info (ex info@ GV)"; Voice webhook
  `POST https://mission-control-three-chi.vercel.app/api/leads/voice`
  (fallback: twimlets echo dialing Ryan's cell); Messaging webhook
  `POST .../api/leads/sms`. It is in the A2P messaging service sender pool.
  (Read-only check 2026-12-06.)
- `lib/leads.ts`: `CAMPAIGN_MAP` → "Office — Info"; `OFFICE_NUMBERS` (office
  line: Relationships contacts go to the Relationships pipeline, unknown
  callers become Relationships contacts, no drip stamp); owned number (never a
  lead when it is the *sender*). Not in `JACKIE_LINES`.
- `lib/office-inbound.ts` `isOfficeLine`, `lib/office-reply.ts` (replies from
  the office line), `components/widgets/LeadsTab.tsx` badge colour,
  `scripts/backfill-seller-history-2026-09-24.mjs` (info@ mailbox → this line,
  one-off), tests (`card-line`, `jackie-routing`, `office-inbound`,
  `owned-numbers`). `config/email-campaigns.json` maps `info@lrghomes.com` to
  AGENT-DRIP (email, unrelated to the phone line).
- Traffic so far: 2 lead rows ever (Sep 2026).

Switched on (`config/warm-line.json` `active: true`, lib/warmLine.ts): label
`WARM-JAN-2027`, out of `OFFICE_NUMBERS`, into `SOURCE_OVERRIDE_NUMBERS` and
`JACKIE_LINES`. A past lead's call / text is a new row on their existing card
(cards group by phone) with the warm label (their old rows keep theirs),
status back to New unless do-not-contact, credited to "Warm January 2027".
Jackie follows the mailer-line rules (`lib/jackie.ts` `decideArm`): a known
caller goes to Ryan's voicemail, a number we've never seen gets Jackie.

Launch steps, in order:
1. `node scripts/run-migration.mjs supabase/migrations/2026-12-06_warm_jan27_campaign.sql`
   (inserts the campaign row "Warm January 2027", `source_label`
   `WARM-JAN-2027`; idempotent).
2. Set `config/warm-line.json` `"active": true`, commit, merge, deploy.
3. Twilio: **no webhook change** (both already point at `/api/leads/voice` and
   `/api/leads/sms`). Optional: rename the number to "Warm January 2027".
4. When the letters go out: on the campaign row set `drop_date`,
   `first_drop_date`, `pieces_sent`, `total_cost`.
5. Test from a non-owned phone that is NOT on any card (Jackie answers if
   Ryan doesn't), then from a past lead's number if one is available → the
   row lands on that card with the WARM-JAN-2027 chip.

To turn it off: `active: false`, deploy. Rows already written keep their label.
