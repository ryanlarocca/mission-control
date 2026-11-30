# Brief — Deal tracker: audit how deals come in + design the system (2026-11-30)

**Phase: AUDIT + DESIGN ONLY.** Nothing gets built, deployed, scheduled or sent until Ryan approves the plan
(agent memory `feedback-talk-before-building`, `PROJECTS/BIG_BUILD_PLAYBOOK.md` — read both first).
Talk to Ryan in plain words; he is not technical (`user-ryan-not-computer-advanced`).

## Why
Deals that agents, wholesalers, attorneys and contacts bring Ryan slip through the cracks once a thread goes
quiet. Examples from this week alone:
- **84 Foxwell Ct** (Victor Barra + Edgar, group text): Ryan said 11-23 "if it gets closer to $700k let me know";
  only resurfaced because THEY texted again 11-30 at $725k. Ryan offered $650k non-contingent 11-30.
  Notes: `PROJECTS/deals/84-foxwell-ct.md`.
- **88 Topeka Ave** (Chris Shaheen, Coldwell Banker): $1.3M offer emailed 11-25 from ryan@lrghomesoffers.com;
  nobody followed up for 5 days. Notes: `PROJECTS/deals/88-topeka-ave.md`.
- **Tony, the trust attorney** — text back-and-forth about a property; Ryan only caught it by scrolling the
  Relationships tab (his one fail-safe).
- **2183 Nola Dr** (Tami Lantis, Compass, email) — showing request sent 11-30. `PROJECTS/deals/2183-nola-dr.md`.
- Networking events slip too (SIREN meetup Dec 1 was missed in the morning sweep; fixed in memory
  `feedback-day-workflow-morning-sweep` step 4b — check whether the system should own this as well).
A helper in the parent session is scanning the Pile for every quiet deal thread since Sep 1; its list will be
sent to you when it lands — use it as the first real data set.

## What Ryan decided so far (don't re-ask)
- A deal goes on the tracker when Ryan **makes a move** (offer, showing request, "send me more", "let me know
  if it gets to $X") — not every blast (≈400 pitched properties/yr; see memory
  `agent-pitch-flow-review-2026-11-11` + `PROJECTS/deal-analysis/runs/2026-11-11-agent-pitches-ytd/`).
- **Their move:** Telegram nudge card at **day 3** and **day 7** of silence. EVERY card carries the same
  buttons: **✅ Send nudge** (goes out in the same thread — group text stays group text, email stays email)
  · **Pause 30 days** · **Pass** · **I'll call**. Not fully automatic: nothing sends without his ✅.
- **They reply → his move:** Telegram shows him their message; if he hasn't answered by the next day,
  remind him (`owed-followups-next-day-rule`). His replies are never auto-sent.
- **He replies →** back to their move, fresh 3-day clock. Live conversations never fall off.
- **Leaves the tracker:** Pass (gone; if the same property comes back from anyone, flag "you passed on <date>
  at $X" so trash deals don't recirculate) · Pause 30 (comes back once as a ✅ check-in) · Under contract →
  deal file (+ Board card only if Ryan asks — Board rules in CLAUDE.md) · Dead (sold elsewhere / withdrawn).
- **Where he sees it:** a **Deals** section inside the **Relationships tab** (sub-tab), grouped Your move /
  Their move / Paused, each row: address, who brought it (linked to their card), prices, last message, days.

## What to audit (the real question: how does the system notice deals as they come in?)
Every channel a deal can arrive or continue on, what already watches it, how often, and what it costs the mini:
1. **Texts to his personal cell** — the Pile / chat.db via the sidecar (`localhost:5799`, never probe chat.db
   directly: memory `mini-privacy-service-wedge-chatdb-hang`), `scripts/pile/ask.mjs`, how fresh the Pile is.
2. **Lead / office lines (Twilio)** — business-card office line (408) 458-5442, Office—Info, website line
   650-670-3914, campaign lines; `/api/leads/sms`, `/api/leads/voice`, `relationship_touches`, office-line
   contact creation (memory index-infra-gotchas / relationships notes).
3. **Email** — ryan@ (inbox agent: `inbox_deal_screens`, memory `index-inbox-agent`), info@ (via `gog`),
   ryan@lrghomesoffers.com + campaign mailboxes (DWD), `campaign_events` triage=deal. Note the email
   screener's buy box is stale (auto-passes SFR fixers — see agent-pitch review).
4. **Calls** (his cell call log in the Pile; lead-line calls + Jackie transcripts).
5. **Group texts** (sidecar `/groups`, `/send-group`; RCS groups can't be sent from the mini).
6. **What already runs on the mini and how often** — launchd jobs (`launchctl list | grep lrghomes`), the
   hourly drip engine/autopilot, inbox agent, sidecar, Pile sync, backups. Ryan's worry: don't burn out the
   mini with too many hourly jobs. Find the sweet spot (piggyback on existing runs vs. a new job; event-driven
   where a webhook already exists; how often each channel really needs checking).
7. **Matching** — how a new message is tied to an existing deal row (address parsing, same thread, same
   person, same property from a different sender), using existing pieces (`lib/mailMatch`, `lib/dnc`
   address helpers, Relationships cards).
8. **Sending the nudge** from the right place: his cell via sidecar `/send` / `/send-group` (iMessage only),
   ryan@ / offers mailbox via Gmail API, lead lines via `sendLeadSms` (memory `feedback-text-leads-from-their-line`).
   Telegram ✅ cards: existing patterns in `lib/reply/telegram.ts` and the Reply Planner.
9. Anything already half-built that overlaps (Relationships pins, Follow Ups, Autopilot, judge, Pile watchers).

## Deliverable (back to Ryan, in plain words, short)
- A one-page map: channel → what watches it today → gap → proposal → how often → mini load.
- **Core vs Later** lists (playbook §1). Core = the smallest version that catches Foxwell/Topeka/Tony-type
  threads and puts the ✅ card in front of him. Rough size per stage.
- The first rows: the quiet deal threads (from the helper's list + email/offers mailbox + deal files), split
  into "you owe a reply" (clear these with him first) and "waiting on them".
- Open questions for Ryan, one line each.
Then stop and wait for his go. When building later: cloud credit for code work where possible
(`feedback-use-cloud-credit-for-code-work`); no real names in commits.
