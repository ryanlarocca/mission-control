# Warm text round (agent funnel, phase 5) — build brief, 2026-12-06

## What Ryan asked for (his words, 12-5 / 12-6)

- Agents on ladder **C with no email** get "one text every 4 months".
- "Use an AI system based on the actual relationship to craft that text." He worries that repeated similar texts look robotic ("you start to lose instant credibility"), so every draft must come from that person's real history and must not repeat an earlier text to them.
- "For the warm text, I really want to go hands off." A **text-round screen**: all drafts on one page, each with approve / edit / skip, then **one Release**. Sends are **spread out**, never a burst.
- "I'm going to give these people a short rope": **two rounds in a row with no answer → let go** (ladder E). The let-go notices go out **batched on one day**, on the campaign Telegram bot.
- Texts go from **whichever number that person's history is on** (his cell through the Mac mini sidecar, or the business-card line). Someone with no history at all → the business-card line, never his cell.
- Nothing is ever sent without his Release. Today there are 11 such agents; none is due before late January 2027.

## Ground rules for this build

- Work only on your own branch in your own worktree. **Do not push, do not merge, do not deploy.**
- **No production writes of any kind**: no migration applied, no rows inserted/updated, no texts, no Telegram messages. Tests use fakes. Write the migration file; the lead applies it.
- Reuse the existing plumbing below. Do not write a second drafting engine, a second send path or a second reply detector.
- `npx tsc --noEmit` must be clean for every file you touch (errors in ZipCutMap / photoQr / photo-brain tests are old and not yours). Add vitest unit tests for every pure function. Run `npx vitest run` on your new tests and the suites you touched.
- UI copy is for a non-technical reader: plain words, no jargon, dates with the year.
- Never put real people's names in commit messages, code comments or tests.

## Existing plumbing to reuse (read these first)

- Ladder: `lib/agentLadder.ts` (`setLadder`, `LADDER_LABEL`, `QUEUE_LADDERS`), `lib/relationships.ts` (`REL_COLUMNS`, `fetchAllRelationships`, `cadenceDaysFor`). For agents `tier` always equals `ladder`.
- The sorter page, the model for a new mode inside the Relationships tab: `components/widgets/CleanupMode.tsx`, mounted in `components/widgets/CRMSTab.tsx` (search `CleanupMode`), API `app/api/crms/cleanup/route.ts`.
- Drafting a text from a card's history: `app/api/crms/generate/route.ts` (and whatever it calls). All LLM calls go through `lib/llm.ts` only. The model must never write phone numbers.
- Sending a text for a card: `app/api/crms/send/route.ts` (his cell through the sidecar by default; the business-card line when the card has `use_card_line`; it already checks do-not-contact via `lib/dnc`). Extract a shared function if the route body is not callable; keep the route's behaviour identical.
- Logging the touch: `app/api/crms/log/route.ts` and the `relationship_touches` table (columns: relationship_id, occurred_at, modality, action, message, generated_message, was_edited, tier_at_touch, category_at_touch, replied_at, twilio_number).
- Reply detection already exists: `scripts/detect-relationship-replies.mjs` fills `relationship_touches.replied_at` daily; business-card-line inbound texts are logged as touches with `action = "inbound"`. "No answer" = the warm text's touch has no `replied_at` and no inbound touch after it.
- Telegram: `sendCampaignAlert` in `lib/campaignAlerts.ts`.
- Scheduled work runs on the Mac mini, not on Vercel (there are no Vercel crons). The agent email engine `scripts/campaign-engine.mjs` runs every 20 minutes there and is the right place for one small extra pass (see `roundPass` for the shape: its own once-per-tick logic, `runPass("…", fn)` at the bottom). Migrations: `supabase/migrations/*.sql`, RLS enabled in every migration (see recent ones).

## What to build

1. **Migration** `supabase/migrations/2026-12-06_warm_texts.sql`: table `warm_texts` — id, relationship_id (fk), round (text, e.g. `2027-02`), draft (text), final_text (text), status (`draft` | `approved` | `skipped` | `scheduled` | `sent` | `failed`), route (`cell` | `card_line`), send_at, sent_at, touch_id, error, created_at, updated_at; one open row per card per round (unique index); RLS on, no policies (service role only); idempotent.
2. **Pure rules** in `lib/warmTexts.ts`, fully unit-tested:
   - who is in the pool (Agent, ladder C, active, a textable phone, no email);
   - who is due: 120 days since `last_contacted_at`, or since the last warm text, whichever is later; never-contacted counts as due;
   - the round key for a date;
   - route choice: the number their history is on — business-card line if the card has `use_card_line` or their latest text touch has a `twilio_number`; his cell if they have cell history; **no history → business-card line**;
   - spreading: given N approved texts and a release time, assign send times at most 3 per day per route, weekdays and weekends alike, between 9:30 AM and 4:30 PM Pacific, at uneven minutes, starting no sooner than 20 minutes after release;
   - short rope: a card whose last two warm texts were both sent at least 21 days ago with no answer is **let go** instead of drafted.
3. **API** `app/api/crms/warm-texts/route.ts`: GET = the current round (drafts with card name, last contact date, the last few history lines used, route in plain words, status) plus the list of anyone about to be let go; POST actions: `build` (create this round's drafts for everyone due; idempotent), `edit`, `approve`, `skip`, `redraft` (with an optional typed note), `release` (approved → scheduled with send times; returns the schedule). No action sends anything directly.
4. **Screen** `components/widgets/WarmTextRound.tsx`, a mode in the Relationships tab next to Cleanup, named **Text round**: header with counts (due, approved, skipped, scheduled, sent); one card per person: name, last contact, which number it goes from, the draft in an editable box, Approve / Skip / Redraft; a single **Release N texts** button that states over how many days they will go out; after release, each row shows its send day and then Sent. Empty state: "Nobody is due for a warm text. Next one is due <date>."
5. **Sender pass** in `scripts/campaign-engine.mjs` (`warmTextPass`, wired with `runPass`): each tick, send `scheduled` rows whose `send_at` has arrived, at most 1 per tick, re-checking at send time that the card is still ladder C, active and not do-not-contact (else mark `skipped` with the reason); log the touch the same way the tab does; on failure mark `failed` with the error and alert once. Respect `--dry-run` (log only) and never run in the judge-only / verify-only modes.
6. **Short rope**: when `build` runs, cards that fail the two-unanswered rule are set to ladder E through `setLadder` and collected into **one** Telegram message ("Let go after two unanswered texts: …"), sent once for the round.
7. **Round-ready nudge**: on the 1st of a month, if anyone is due and no round exists, the engine pass sends one Telegram line with the count and the link to the Relationships tab. Once per month at most.

## Report back

List every file touched, the test results (paste the summary lines), anything you could not verify without production, and every place where you chose between two reasonable readings of this brief.
