# Brief — Deal tracker: Core build (2026-11-30)

Approved by the owner 11-30 ("Go"). Audit: `briefs/BRIEF_deal-tracker-audit_2026-11-30.md`.
Three tasks, three sessions, **disjoint files**. Each session does ONE task: no PR, no merge, no deploy,
no database access, no sends. Push your branch, stop, and report what you could not verify.
No real people's names in code, tests, comments or commit messages (use "Pat Agent", "12 Oak St").
`npx tsc --noEmit` clean for your files + `npx vitest run <your tests>` green before pushing.

## What it is
A list of property deals that agents, wholesalers and personal contacts bring the owner, tracked from the
moment HE makes a move (offer, showing request, "let me know if it gets to $X"). **Never** mailer leads,
website leads or any row from the `leads` table — those live in Leads / Follow Ups. Do not read or write
`leads` anywhere in this build.

- **Their move** (he spoke last): Telegram nudge cards at day 3, day 7 and a last one at day 14 of silence,
  all posted in ONE morning batch (08:00 Pacific). Every card shows the drafted nudge and the same buttons:
  **✅ Send nudge · Pause 30 days · Pass · I'll call**. Nothing sends without his ✅. No answer to the
  day-14 card by the next morning → the deal pauses itself for 30 days.
- **They reply → your move**: a Telegram card right away with their message (held to the morning batch
  during quiet hours 21:00–07:00 Pacific). Still unanswered next morning → a reminder card in the batch,
  every morning until he answers / passes / pauses. His replies are never drafted or sent by this build.
- **He replies** (seen in the thread, any route) → their move, fresh clock.
- **Pause 30** → back once, in a morning batch, as a nudge card. **Pass** → gone, price remembered.
- Seen in a **Deals** section at the top of the Relationships tab: Your move / Their move / Paused.

## Contract (shared by all three tasks — do not change it; report a problem instead)

### Tables (Task 1 writes the migration; RLS enabled, no policies — service role only)
`tracked_deals`
| column | type | notes |
|---|---|---|
| id | uuid pk default gen_random_uuid() | |
| created_at, updated_at | timestamptz default now() | updated_at set by every writer |
| address | text not null | display label; may be loose ("Reed St portfolio") |
| street_key | text | `normStreetDir(parseFreeAddress(address).street)` from lib/mailNorm when it has a number, else null |
| relationship_id | uuid null references relationships(id) on delete set null | |
| contact_name | text not null | |
| contact_phone | text | E.164 |
| contact_email | text | lowercased |
| channel | text not null check in ('cell','cell_group','email','line') | where the thread lives = where a nudge goes |
| chat_key | text | cell_group: the Pile's `group.chat` value |
| chat_guid | text | cell_group: Messages chat guid for sending |
| gmail_thread_id | text | email |
| mailbox | text | email: the mailbox the thread is in |
| twilio_line | text | line: E.164 of the business line |
| ask_price, my_price | numeric | dollars |
| price_note | text | free text ("$650k non-contingent") |
| state | text not null check in ('your_move','their_move','paused','passed','dead','contract') | |
| clock_at | timestamptz not null | when the current state began (their_move: his last real message) |
| last_msg_at | timestamptz | |
| last_msg_from | text check in ('ryan','them') | |
| last_msg_text | text | trimmed to 500 chars |
| watch_through | timestamptz not null default now() | newest thread message already processed |
| nudge_stage | int not null default 0 | 0 none · 1 day-3 card posted · 2 day-7 · 3 day-14 (last) |
| next_nudge_on | date | their_move: the morning the next card is due |
| nudge_draft | text | wording on the latest nudge card |
| card_message_id | bigint | Telegram message id of the latest card for this deal |
| card_kind | text | 'nudge' · 'reply' · 'owed' |
| reply_card_at | timestamptz | when the your-move card for the current inbound was posted (null = not yet) |
| owed_reminded_on | date | last morning an owed reminder was posted |
| call_hold_until | date | "I'll call": no cards before this date |
| paused_until | date | |
| passed_at | timestamptz | |
| passed_price | numeric | |
| closed_reason | text | |
| notes | text | |
| source | text not null default 'manual' | |

Indexes: (state), (street_key), (relationship_id).

`tracked_deal_events` — id uuid pk, deal_id uuid references tracked_deals(id) on delete cascade, at timestamptz
default now(), kind text (created · inbound · outbound · nudge_card · reply_card · owed_card · nudge_sent ·
send_failed · pause · unpause · auto_pause · pass · call_hold · draft_edit · edit · dead · contract), actor text
('ryan' | 'system' | 'code'), detail jsonb default '{}'.

### Clock rules (identical in TS and mjs; "today" = the Pacific calendar date)
- Entering `their_move` (he replied, or created that way): `clock_at = his message time`, `nudge_stage = 0`,
  `next_nudge_on = pacificDate(clock_at) + 3 days`, `call_hold_until = null`, `reply_card_at = null`.
- Morning batch, deal in `their_move`, `next_nudge_on <= today`, and (`call_hold_until` null or `<= today`):
  - stage 0 → post nudge card "Day N", set stage 1, `next_nudge_on = max(clockDate + 7, today + 4)`
  - stage 1 → card, stage 2, `next_nudge_on = max(clockDate + 14, today + 7)`
  - stage 2 → LAST card (header says it is the last one), stage 3, `next_nudge_on = today + 1`
  - stage 3 → auto-pause: `state = paused`, `paused_until = today + 30`, event `auto_pause`, clear the old
    card's buttons, no new card.
  N = whole Pacific days between clockDate and today (so a deal loaded 65 days quiet says "Day 65").
- ✅ Send nudge does NOT change `clock_at`, `nudge_stage` or `next_nudge_on` (it only logs + sets last_msg_*).
  A message he sends himself in the thread DOES reset the clock (rule one).
- Entering `your_move` (they wrote): `clock_at = their message time`, `nudge_stage = 0`, `next_nudge_on = null`,
  `call_hold_until = null`, `reply_card_at = null`, `owed_reminded_on = null`.
- Paused deal with `paused_until <= today` in the batch → `state = their_move`, `clock_at = now`,
  stage 0, `next_nudge_on = today` (so it gets a nudge card in the same batch, header "Back from pause").
- Pause 30 button → `paused`, `paused_until = today + 30`. Pass → `passed`, `passed_at = now`,
  `passed_price = my_price ?? ask_price`. I'll call → `call_hold_until = today + 2` and, when in their_move,
  `next_nudge_on = max(next_nudge_on, today + 2)`; state unchanged.
- A message from them while `paused` → `your_move` (pause ends). While `passed`/`dead`/`contract` → ignored.

### Telegram (Marketing bot: `CAMPAIGN_BOT_TOKEN || TELEGRAM_BOT_TOKEN`, chat `TELEGRAM_CHAT_ID`, HTML)
Callback data: `dt:<a>:<uuid>` with a = `s` send nudge · `p` pause 30 · `x` pass · `c` I'll call.
Button row 1: `✅ Send nudge` (nudge cards only). Row 2: `Pause 30 days` · `Pass` · `I'll call`.
Card text (HTML-escaped; total under 3500 chars):
```
⏰ <b>Day 7 — 12 Oak St</b> · Pat Agent            (nudge; last card: "⏰ <b>Day 14, last card — …")
Their move · you: $1.05M · ask $1.18M               (omit prices that are null; price_note if set)
Last: you, Nov 13 2026 — "…last_msg_text, 200 chars…"
Nudge (text from your cell):                         (or "group text from your cell" / "email from <mailbox>" / "text from <line>")
<i>…nudge_draft…</i>
Reply to this card to change the wording.
```
```
💬 <b>12 Oak St</b> · Pat Agent — your move        (reply card)
Nov 30 2026, 10:45 AM: "…their message, up to 900 chars…"
you: $650k · ask $725k
```
```
🔔 <b>You owe a reply — 12 Oak St</b> · Pat Agent  (owed reminder, morning batch)
They wrote Nov 28 2026 (2 days ago): "…200 chars…"
```
Dates always show the year. Every card posts with an alert subject so typed replies resolve to the person:
when `relationship_id` is set, record `{kind:"relationship", relationshipId, phone, line}` the way existing
alerts do (`rememberAlertSubject` / `telegram_alert_subjects`, lib/alertSubject.ts). The mini side writes that
table row directly (same columns the TS helper writes — read lib/alertSubject.ts).

## Task 1 — Mission Control side (branch `cloud/deal-tracker-api`)
Owns: `supabase/migrations/2026-11-30_tracked_deals.sql`, `lib/dealTracker.ts`, `lib/dealTrackerSend.ts`,
`app/api/deal-tracker/route.ts`, the `dt:` branch + typed-reply hook in `app/api/campaign/telegram/route.ts`
(touch nothing else in that file), `tests/deal-tracker.unit.test.ts`.
1. Migration as above. Read an existing migration (`supabase/migrations/2026-11-20_board_items.sql`) for house
   style; RLS on.
2. `lib/dealTracker.ts`: row type, pure clock functions (`enterTheirMove`, `enterYourMove`, `advanceNudge`,
   `applyPause`, `applyPass`, `applyCallHold`, `pacificDate`, `daysQuiet`), `streetKeyFor(address)`, card text
   builders (`nudgeCardText`, `replyCardText`, `owedCardText`, `buttonsFor(kind, id)`), DB helpers
   (`listDeals`, `getDeal`, `createDeal`, `updateDeal`, `logDealEvent`), and
   `findPassedMatches(sb, street_key)` (passed deals with the same street_key — used by create to return
   `passedBefore: [{passed_at, passed_price, contact_name}]`). Client-safe types in a file the UI can import
   without pulling server code (memory note: a client-imported lib must not reach lib/leads) — put shared
   types + pure functions in `lib/dealTracker.ts` with NO server imports, DB helpers in `lib/dealTrackerDb.ts`
   (also yours).
3. `lib/dealTrackerSend.ts` — `sendNudge(dealId): Promise<{ok, service?, error?}>`, sends `nudge_draft` in the
   SAME thread:
   - `email`: reply in `gmail_thread_id` from `mailbox` (use `getGmailClient(mailbox)` lib/gmail.ts,
     `buildEmailMime`/`toGmailRaw` lib/emailMime.ts; fetch the thread's last message for Message-ID /
     References / Subject; reply-all to the original To+Cc minus our own mailboxes). If `relationship_id` is set,
     also log the touch the way `sendRelationshipEmail` does (read lib/relationshipEmail.ts and reuse its
     bookkeeping; do not duplicate a send).
   - `cell`: POST `${sidecar}/send` `{phone, message}` with `sidecarHeaders()` (find how other server code
     resolves the sidecar URL, e.g. lib/relationship-messages.ts). Success = `{success:true}`.
   - `cell_group`: POST `${sidecar}/send-group` `{chatGuid, message, allowGreen:true}`.
   - `line`: use the existing Relationships business-line text sender (find what `sendRelationshipDraft` calls
     for office/agents lines); if `relationship_id` is null return `{ok:false, error:"no card for this line"}`.
   On success: event `nudge_sent`, `last_msg_at/from/text`, and `watch_through = now` so the watcher does not
   read the nudge back as a fresh reply from him. On failure: event `send_failed`, leave the card's buttons,
   tell him why in plain words.
4. Telegram: `dt:` callbacks in the webhook route → `handleDealCallback(cb)` in lib/dealTrackerDb.ts or a new
   `lib/dealTrackerTelegram.ts` (yours). Follow the existing `ix:` pattern for toast / edit-message / clear
   buttons. After a tap, edit the card: keep its text, append one line (`✅ Sent as iMessage · 12:03 PM`,
   `⏸ Paused to Dec 30 2026`, `🚫 Passed`, `📞 You're calling — back on the list Dec 2 2026 if nothing moves`),
   and clear buttons (keep them after `c`, minus I'll call, and after a failed send). Double-taps must not
   double-send: claim the send atomically (e.g. set `card_message_id = null` / a `sending_at` guard with a
   conditional update) before sending.
   Typed reply to a nudge card (reply_to_message.message_id = a deal's `card_message_id`, card_kind 'nudge') →
   the text becomes the new `nudge_draft` verbatim, event `draft_edit`, and the card is edited in place to show
   it. Hook this BEFORE the generic typed-reply handling, and only when the message id matches a deal.
5. `app/api/deal-tracker/route.ts` (dashboard-authenticated like `app/api/crms/pin/route.ts`):
   `GET` → `{yourMove, theirMove, paused, recentClosed}` (closed = passed/dead/contract in the last 14 days),
   each row with `relationship_name` when linked and `days` (whole Pacific days since `clock_at`).
   `POST {action:"create", …fields}` · `{action:"update", id, …fields}` · `{action:"pause"|"pass"|"call"|
   "dead"|"contract"|"reopen", id}` · `{action:"send", id}` (same path as the ✅ button).
6. Tests: every clock rule above incl. the 65-days-quiet first load (stage 0 → card today, next = today+4),
   send-does-not-reset, auto-pause after the last card, pause return, card text snapshots, double-tap guard.

## Task 2 — the Deals section (branch `cloud/deal-tracker-ui`)
Owns: `components/widgets/DealTracker.tsx` (new) and ONE mount line + import in
`components/widgets/CRMSTab.tsx` (above the amber Pinned box in the main render; not in the Cleanup view).
Build against the Task 1 API contract above (mock it in tests; do not wait for Task 1).
- Collapsible section "Deals" with counts; groups **Your move** (red dot, first), **Their move**, **Paused**;
  a quiet "Recently closed" line at the bottom.
- Row: address (bold) · who brought it (tap → opens their Relationships card when `relationship_id` is set —
  use the tab's existing select-contact mechanism; plain text otherwise) · prices ("you $650k · ask $725k") ·
  last message (who, date with year, 1–2 lines) · "Day N" chip (their move) or "they wrote N days ago" (your
  move) or "back <date>" (paused) · channel icon.
- Row actions (small menu): Pause 30 · Pass · I'll call · Mark dead · Under contract · Edit (address, prices,
  note) · and on their-move rows "Send nudge now" only when `nudge_draft` exists (confirm first, showing it).
- "+ Add deal" form: address, who (search existing cards via the tab's existing search API, or free name +
  phone/email), channel, ask, my number, whose move. If the create response has `passedBefore`, show
  "You passed on this <date with year> at $X (from <name>)" before saving.
- Phone first (iPhone Safari, bottom address bar; 390 px wide) and his laptop (~1536×730 at 125%). Match the
  tab's existing dark styling and the Pinned box's look. Optimistic updates with rollback like `handlePin`.
- A small grey line under the section: "updated <time> · <n> deals" + a retry link when the fetch fails,
  with the HTTP status shown.
- Tests: a render test with mocked fetch for the three groups + the passed-before warning.

## Task 3 — the watcher on the Mac mini (branch `cloud/deal-tracker-watch`)
Owns: `scripts/deal-tracker/*.mjs` (new), ONE call in `scripts/inbox-agent/index.mjs` `main()` (after
`resolveLoops`, wrapped in `.catch` so a failure never stops the inbox pass), `tests/deal-tracker-watch.unit.test.ts`.
You cannot reach the mini, the database or Telegram: build against the shapes below with injected fakes, and
ship a `--dry-run` flag that prints every write and every Telegram card instead of doing it. Reuse
`scripts/inbox-agent/{env,telegram,gmail,llm}.mjs` helpers and the Supabase client the inbox agent builds.
Standalone entry too: `node scripts/deal-tracker/run.mjs [--dry-run] [--batch-now] [--texts-now]`.
1. **Texts** — at most every 14 minutes (timestamp in the inbox agent's settings store). ONE request:
   `GET http://localhost:5799/pile/texts?since=<oldest watch_through among active cell/cell_group deals, ISO>&limit=2000`
   → array, newest first, of
   `{"at":"2026-11-30T18:45:21.975Z","number":"4016881535"|null,"name":null,"from_me":false,"text":"…","group":null|{"chat":"ff45…","label":"…","size":3},"source":"history"|"live"}`.
   `number` is the other party's last 10 digits (null on his own messages inside a group). Match a row to a deal:
   `cell_group` → `group.chat === chat_key`; `cell` → `group === null` and `number` = last 10 of `contact_phone`.
   Skip the request entirely when no active deal is on a text channel. 8 s timeout; a failed/slow request is
   logged and skipped (never retried in the same pass); after 4 failed checks in a row send ONE ops alert
   (find the ops-alert helper the mini scripts use; machine alerts never go to the Marketing bot).
2. **Email** — same 14-minute gate: for each active `email` deal, Gmail `threads.get` (metadata + snippet) as
   `mailbox` via the DWD client in `scripts/inbox-agent/gmail.mjs` (extend it to take a mailbox if it only does
   one; keep its default). Messages newer than `watch_through`; "from him" = From is any of our mailboxes
   (the deal's `mailbox`, the inbox agent's mailbox, and any address in `config/email-campaigns.json`).
3. **Business lines** — one query: `relationship_touches` for the deals' `relationship_id`s,
   `occurred_at > watch_through`, modality `sms`, `action` inbound → from them; `sent` with `twilio_number`
   set → from him. Only for deals whose channel is `line`.
4. Apply per deal, oldest message first, with the clock rules: newest message from them → `your_move`; from
   him → `their_move`. Always advance `watch_through`, set `last_msg_*`, log `inbound` / `outbound` events.
   Ignore blank texts and tapback-style rows (`Liked "…"`, `Loved "…"`, `Emphasized "…"`, `Laughed at "…"`).
5. **Reply cards** — a deal in `your_move` with `reply_card_at` null: post the reply card (buttons row 2 only)
   unless it is quiet hours (then the morning batch posts it); set `reply_card_at`, `card_message_id`,
   `card_kind`, event `reply_card`.
6. **Morning batch** — first pass at or after 08:00 Pacific, once per Pacific day (date in settings):
   unpause → auto-pause → held reply cards → owed reminders (your_move, their message before today, not yet
   reminded today) → nudge cards (clock rules). Before the cards, one header line:
   `Deals this morning: 3 you owe · 5 nudges ready · 2 paused`. Skip the header when there is nothing.
   Post "you owe" first, then nudges, oldest clock first. 400 ms between Telegram posts.
7. **Nudge draft** — one Sonnet call per nudge card through `scripts/inbox-agent/llm.mjs` (same client, same
   spend-ledger lane conventions). Input: the deal row + the thread's last ~12 messages (texts: from the same
   `/pile/texts` feed with `phone=` or filtered by chat, `since` 60 days; email: thread snippets/bodies).
   Rules in the prompt: sound like his own messages in that thread; texts 1–2 short sentences, emails 2–4
   plain sentences with no numbered or bulleted lists and no sign-off block; name the property; restate his
   number only if he gave one; ask one clear question; no pressure, no apology, no "just checking in";
   never invent facts, prices or dates; NEVER write a phone number or a link; in a group text address the
   group. The day-14 draft says plainly that he will take silence as a no for now. If the call fails, post
   the card with a plain fallback draft ("Any update on <address>?") and say on the card that it is the
   fallback.
8. Tests (fakes for fetch / Supabase / Telegram / clock): row→deal matching incl. groups and his own group
   messages, tapbacks ignored, state flips both ways, 14-minute gate, quiet-hours hold, batch ordering and
   once-per-day, 65-days-quiet first batch, auto-pause, sidecar timeout does not throw.

## After the three branches land (done on the mini, not by these sessions)
Merge, read every diff, apply the migration, seed the first rows, dry-run the watcher against live data,
turn it on, first cards to the owner.
