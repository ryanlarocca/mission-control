// Deal tracker watcher (briefs/BRIEF_deal-tracker-build_2026-11-30.md, Task 3).
// Fakes for the Pile feed, Supabase (an in-memory store), Telegram, Gmail, the model and the clock.
import { describe, expect, it } from "vitest"
import * as clockMod from "../scripts/deal-tracker/clock.mjs"
import * as cardsMod from "../scripts/deal-tracker/cards.mjs"
import * as draftMod from "../scripts/deal-tracker/draft.mjs"
import * as sourcesMod from "../scripts/deal-tracker/sources.mjs"
import * as watchMod from "../scripts/deal-tracker/watch.mjs"

// The .mjs modules carry no types; JS inference from default parameters is too narrow for fakes.
const { ACK_WORDS, isAck, addDays, advanceNudge, applyMessages, batchDue, daysQuiet, enterTheirMove, enterYourMove, isNoise, isQuietHours, owedDue, pacificDate, unpausePatch } = clockMod as any
const { alertSubjectRow, batchHeader, buttonsFor, money, nudgeCardText, owedCardText, replyCardText } = cardsMod as any
const { draftAcceptable, draftNudge, fallbackDraft } = draftMod as any
const { fetchTexts, ourMailboxes, textRowMatches, textsSince, threadToMessages, touchesToMessages } = sourcesMod as any
const { CHECK_EVERY_MS, runDealTracker } = watchMod as any

type Deal = Record<string, any>
const ID1 = "11111111-1111-4111-8111-111111111111"
const ID2 = "22222222-2222-4222-8222-222222222222"
const ID3 = "33333333-3333-4333-8333-333333333333"
const REL = "99999999-9999-4999-8999-999999999999"

// Nov 30 2026 is PST (UTC−8).
const AT_0830 = new Date("2026-11-30T16:30:00.000Z")
const AT_NOON = new Date("2026-11-30T20:00:00.000Z")
const AT_2200 = new Date("2026-12-01T06:00:00.000Z") // Nov 30, 22:00 PT
const AT_0730 = new Date("2026-11-30T15:30:00.000Z")

function deal(over: Deal = {}): Deal {
  return {
    id: ID1, address: "12 Oak St", contact_name: "Pat Agent", contact_phone: "+14085550101", contact_email: null,
    relationship_id: null, channel: "cell", chat_key: null, chat_guid: null, gmail_thread_id: null, mailbox: null, twilio_line: null,
    ask_price: 1180000, my_price: 1050000, price_note: null,
    state: "their_move", clock_at: "2026-11-23T19:00:00.000Z", last_msg_at: "2026-11-23T19:00:00.000Z", last_msg_from: "ryan", last_msg_text: "Would you take $1.05M?",
    watch_through: "2026-11-23T19:00:00.000Z", nudge_stage: 0, next_nudge_on: "2026-11-26", nudge_draft: null,
    card_message_id: null, card_kind: null, reply_card_at: null, owed_reminded_on: null, call_hold_until: null, paused_until: null,
    ...over,
  }
}

function harness({ deals = [] as Deal[], texts = [] as any[], settings = {} as any, now = AT_NOON, textsFail = null as null | "timeout" | "500", touches = [] as any[], thread = null as any, draft = "Any movement on 12 Oak St, would they look at $1.05M?" as string | Error } = {}) {
  const rows = new Map(deals.map((d) => [d.id, { ...d }]))
  const events: any[] = []
  const posts: { text: string; rows: any[]; id: number }[] = []
  const cleared: number[] = []
  const ops: string[] = []
  const subjects: any[] = []
  const store = { setting: { ...settings } as any }
  let nextId = 100
  const fetchCalls: string[] = []
  const deps = {
    store: {
      listDeals: async () => Array.from(rows.values()).map((d) => ({ ...d })),
      updateDeal: async (id: string, patch: any) => { rows.set(id, { ...rows.get(id), ...patch }) },
      insertEvent: async (row: any) => { events.push(row) },
      lineTouches: async () => touches,
      rememberSubject: async (row: any) => { subjects.push(row) },
      getSetting: async () => ({ ...store.setting }),
      setSetting: async (patch: any) => { store.setting = { ...store.setting, ...patch } },
    },
    telegram: {
      send: async (text: string, { rows: r = [] }: any = {}) => { const id = nextId++; posts.push({ text, rows: r, id }); return id },
      clearButtons: async (id: number) => { cleared.push(id) },
    },
    ops: async (t: string) => { ops.push(t) },
    fetch: async (url: string, init: any) => {
      fetchCalls.push(url)
      if (textsFail === "500") return { ok: false, status: 500, json: async () => ({}) }
      if (textsFail === "timeout") return new Promise((_, rej) => init?.signal?.addEventListener("abort", () => rej(new Error("aborted"))))
      return { ok: true, status: 200, json: async () => texts }
    },
    gmailThread: async () => thread,
    complete: async () => { if (draft instanceof Error) throw draft; return draft },
    now: () => now,
    sleep: async () => {},
    log: () => {},
    warn: () => {},
    inboxMailbox: "owner@example.com",
    campaignConfig: { "info@example.com": { source: "X" }, "alias@example.com": { mailbox: "hub@example.com" } },
  }
  return { deps, rows, events, posts, cleared, ops, subjects, store, fetchCalls }
}

// ------------------------------------------------------------------ clock rules

describe("clock rules", () => {
  it("Pacific dates and day math", () => {
    expect(pacificDate("2026-12-01T06:00:00.000Z")).toBe("2026-11-30")
    expect(addDays("2026-11-30", 3)).toBe("2026-12-03")
    expect(daysQuiet("2026-09-26T20:00:00Z", "2026-11-30")).toBe(65)
  })
  it("entering their move: fresh clock, first card 3 days later", () => {
    expect(enterTheirMove("2026-11-30T20:00:00.000Z")).toMatchObject({ state: "their_move", nudge_stage: 0, next_nudge_on: "2026-12-03", call_hold_until: null, reply_card_at: null })
  })
  it("entering your move clears the nudge clock and the pause", () => {
    expect(enterYourMove("2026-11-30T20:00:00.000Z")).toMatchObject({ state: "your_move", next_nudge_on: null, owed_reminded_on: null, paused_until: null })
  })
  it("stages 0→1→2→3 then auto-pause", () => {
    const d = deal({ clock_at: "2026-11-20T20:00:00Z", next_nudge_on: "2026-11-23" })
    const s1 = advanceNudge(d, "2026-11-23")!
    expect(s1).toMatchObject({ action: "card", day: 3, last: false, patch: { nudge_stage: 1, next_nudge_on: "2026-11-27" } })
    const s2 = advanceNudge({ ...d, ...s1.patch }, "2026-11-27")!
    expect(s2).toMatchObject({ action: "card", day: 7, patch: { nudge_stage: 2, next_nudge_on: "2026-12-04" } })
    const s3 = advanceNudge({ ...d, ...s2.patch }, "2026-12-04")!
    expect(s3).toMatchObject({ action: "card", day: 14, last: true, patch: { nudge_stage: 3, next_nudge_on: "2026-12-05" } })
    const s4 = advanceNudge({ ...d, ...s3.patch }, "2026-12-05")!
    expect(s4).toEqual({ action: "auto_pause", patch: { state: "paused", paused_until: "2027-01-04" } })
  })
  it("65 days quiet first load: Day 65 card today, next = today + 4", () => {
    const d = deal({ clock_at: "2026-09-26T20:00:00Z", next_nudge_on: "2026-09-29" })
    expect(advanceNudge(d, "2026-11-30")).toMatchObject({ action: "card", day: 65, patch: { nudge_stage: 1, next_nudge_on: "2026-12-04" } })
  })
  it("I'll call holds the nudge; not due yet → nothing", () => {
    expect(advanceNudge(deal({ call_hold_until: "2026-12-01" }), "2026-11-30")).toBeNull()
    expect(advanceNudge(deal({ next_nudge_on: "2026-12-01" }), "2026-11-30")).toBeNull()
  })
  it("unpause → their move with a card due today", () => {
    expect(unpausePatch("2026-11-30T16:30:00.000Z", "2026-11-30")).toMatchObject({ state: "their_move", nudge_stage: 0, next_nudge_on: "2026-11-30", clock_at: "2026-11-30T16:30:00.000Z" })
  })
  it("quiet hours and the batch window", () => {
    expect(isQuietHours(AT_2200)).toBe(true)
    expect(isQuietHours(new Date("2026-11-30T14:00:00Z"))).toBe(true) // 06:00 PT
    expect(isQuietHours(AT_0730)).toBe(false)
    expect(batchDue(AT_0730, null)).toBe(false)
    expect(batchDue(AT_0830, null)).toBe(true)
    expect(batchDue(AT_0830, "2026-11-30")).toBe(false)
  })
})

describe("messages", () => {
  it("tapbacks and blanks are ignored", () => {
    for (const t of ["", "   ", 'Liked “Would you take $1.05M?”', 'Loved "ok"', 'Emphasized “x”', 'Laughed at “x”']) expect(isNoise(t)).toBe(true)
    expect(isNoise("Liked it, let's talk")).toBe(false)
    const { patch, events } = applyMessages(deal(), [{ at: "2026-11-29T18:00:00Z", from: "them", text: 'Liked “Would you take $1.05M?”' }])
    expect(events).toEqual([])
    expect(patch).toEqual({ watch_through: "2026-11-29T18:00:00.000Z" })
  })
  it("their message flips their move → your move; his flips back with a fresh clock", () => {
    const d = deal()
    const a = applyMessages(d, [{ at: "2026-11-29T18:00:00Z", from: "them", text: "Seller wants $1.1M" }])
    expect(a.patch).toMatchObject({ state: "your_move", clock_at: "2026-11-29T18:00:00.000Z", last_msg_from: "them", last_msg_text: "Seller wants $1.1M", watch_through: "2026-11-29T18:00:00.000Z" })
    expect(a.events.map((e: any) => e.kind)).toEqual(["inbound"])
    const b = applyMessages({ ...d, ...a.patch }, [{ at: "2026-11-30T17:00:00Z", from: "ryan", text: "Best I can do is $1.07M" }])
    expect(b.patch).toMatchObject({ state: "their_move", clock_at: "2026-11-30T17:00:00.000Z", nudge_stage: 0, next_nudge_on: "2026-12-03", last_msg_from: "ryan" })
  })
  it("oldest first, newest decides; messages at or before watch_through are skipped", () => {
    const r = applyMessages(deal(), [
      { at: "2026-11-30T17:00:00Z", from: "ryan", text: "ok, talk tomorrow" },
      { at: "2026-11-29T18:00:00Z", from: "them", text: "Can you do $1.1M?" },
      { at: "2026-11-23T19:00:00.000+00:00", from: "ryan", text: "old" },
    ])
    expect(r.events.map((e: any) => e.kind)).toEqual(["inbound", "outbound"])
    expect(r.patch.state).toBe("their_move")
  })
  it("a message from them while paused ends the pause; passed deals ignore it", () => {
    expect(applyMessages(deal({ state: "paused", paused_until: "2026-12-20" }), [{ at: "2026-11-30T17:00:00Z", from: "them", text: "Back on" }]).patch).toMatchObject({ state: "your_move", paused_until: null })
    expect(applyMessages(deal({ state: "passed" }), [{ at: "2026-11-30T17:00:00Z", from: "them", text: "Back on" }]).patch.state).toBeUndefined()
  })
  it("a second message from them keeps the clock but re-arms the reply card", () => {
    const d = deal({ state: "your_move", clock_at: "2026-11-29T18:00:00Z", reply_card_at: "2026-11-29T18:01:00Z", watch_through: "2026-11-29T18:00:00Z" })
    const r = applyMessages(d, [{ at: "2026-11-30T17:00:00Z", from: "them", text: "Any thoughts?" }])
    expect(r.patch.clock_at).toBeUndefined()
    expect(r.patch.reply_card_at).toBeNull()
  })
})

describe("tapbacks from the feed and acknowledgements", () => {
  it("curly-quote tapbacks from either side, cut-off quotes, bare attachments", () => {
    expect(isNoise("Liked “Will give you updates as I get them - Thanks ”")).toBe(true)
    expect(isNoise("Disliked “cut off")).toBe(true)
    expect(isNoise('Questioned "x"')).toBe(true)
    expect(isNoise("\uFFFC")).toBe(true)
    expect(isNoise(" \uFFFC ")).toBe(true)
    const r = applyMessages(deal(), [
      { at: "2026-11-29T18:00:00Z", from: "ryan", text: "Liked “Will give you updates as I get them - Thanks ”" },
      { at: "2026-11-29T18:01:00Z", from: "them", text: "Loved “Would you take $1.05M?”" },
    ])
    expect(r.events).toEqual([])
    expect(r.patch).toEqual({ watch_through: "2026-11-29T18:01:00.000Z" })
  })
  it("isAck", () => {
    expect(ACK_WORDS.length).toBeGreaterThan(10)
    for (const t of ["Will do.", "Got it", "Thank you 🙏", "Ok", "👍", "Sounds good, thanks!"]) expect([t, isAck(t)]).toEqual([t, true])
    for (const t of ["Let's talk after I get those reports", "725k?", "No", "Ok?", "Ok 5pm", "ok will send the OM tomorrow"]) expect([t, isAck(t)]).toEqual([t, false])
  })
  it("an acknowledgement from them is logged but does not flip the deal", () => {
    const d = deal()
    const r = applyMessages(d, [{ at: "2026-11-29T18:00:00Z", from: "them", text: "Will do." }])
    expect(r.patch).toEqual({ last_msg_at: "2026-11-29T18:00:00.000Z", last_msg_from: "them", last_msg_text: "Will do.", watch_through: "2026-11-29T18:00:00.000Z" })
    expect(r.events).toEqual([{ kind: "inbound", detail: { at: "2026-11-29T18:00:00.000Z", text: "Will do.", source: null, ack: true } }])
    expect(applyMessages(d, [{ at: "2026-11-29T18:00:00Z", from: "them", text: "No" }]).patch.state).toBe("your_move")
  })
})

describe("matching thread rows to deals", () => {
  const cell = deal({ channel: "cell", contact_phone: "+1 (408) 555-0101" })
  const group = deal({ id: ID2, channel: "cell_group", chat_key: "ff45abc", contact_phone: "+14085550101" })
  it("1:1 cell rows by last 10 digits, never group rows", () => {
    expect(textRowMatches({ at: "x", number: "4085550101", group: null, from_me: false }, cell)).toBe(true)
    expect(textRowMatches({ at: "x", number: "4085550101", group: null, from_me: true }, cell)).toBe(true)
    expect(textRowMatches({ at: "x", number: "4085550101", group: { chat: "ff45abc", label: "", size: 3 }, from_me: false }, cell)).toBe(false)
    expect(textRowMatches({ at: "x", number: "4085550199", group: null }, cell)).toBe(false)
  })
  it("group rows by chat, including his own (number null)", () => {
    expect(textRowMatches({ at: "x", number: null, from_me: true, group: { chat: "ff45abc" } }, group)).toBe(true)
    expect(textRowMatches({ at: "x", number: "6505550000", from_me: false, group: { chat: "ff45abc" } }, group)).toBe(true)
    expect(textRowMatches({ at: "x", number: "4085550101", from_me: false, group: null }, group)).toBe(false)
    expect(textRowMatches({ at: "x", number: null, from_me: true, group: { chat: "other" } }, group)).toBe(false)
  })
  it("texts since = the oldest watch_through among active text deals", () => {
    expect(textsSince([cell, { ...group, watch_through: "2026-11-01T00:00:00+00:00" }, deal({ id: ID3, channel: "email", watch_through: "2026-01-01T00:00:00Z" })])).toBe("2026-11-01T00:00:00.000Z")
    expect(textsSince([deal({ channel: "email" })])).toBeNull()
  })
  it("email: from him = any of our mailboxes", () => {
    const ours = ourMailboxes({ mailbox: "deals@example.com" }, "owner@example.com", { "info@example.com": {}, "alias@example.com": { mailbox: "hub@example.com" } })
    expect(Array.from(ours as Set<string>).sort()).toEqual(["alias@example.com", "deals@example.com", "hub@example.com", "info@example.com", "owner@example.com"])
    const msgs = threadToMessages({ messages: [
      { id: "a", internalDate: String(Date.parse("2026-11-28T18:00:00Z")), snippet: "Here&#39;s the OM", payload: { headers: [{ name: "From", value: "Pat Agent <pat@brokerage.example>" }] } },
      { id: "b", internalDate: String(Date.parse("2026-11-29T18:00:00Z")), snippet: "Thanks", payload: { headers: [{ name: "From", value: "Owner <Owner@Example.com>" }] } },
      { id: "c", internalDate: String(Date.parse("2026-11-29T19:00:00Z")), snippet: "draft", labelIds: ["DRAFT"], payload: { headers: [{ name: "From", value: "owner@example.com" }] } },
    ] }, ours)
    expect(msgs.map((m: any) => [m.from, m.text])).toEqual([["them", "Here's the OM"], ["ryan", "Thanks"]])
  })
  it("business lines: inbound → them, sent with a line → him, other lines skipped", () => {
    const d = deal({ channel: "line", relationship_id: REL, twilio_line: "+16505550123" })
    const m = touchesToMessages([
      { relationship_id: REL, occurred_at: "2026-11-29T18:00:00+00:00", action: "inbound", modality: "sms", message: "hi", twilio_number: "+16505550123" },
      { relationship_id: REL, occurred_at: "2026-11-29T19:00:00+00:00", action: "sent", modality: "sms", message: "yo", twilio_number: "+16505550123" },
      { relationship_id: REL, occurred_at: "2026-11-29T20:00:00+00:00", action: "sent", modality: "sms", message: "from cell", twilio_number: null },
      { relationship_id: REL, occurred_at: "2026-11-29T21:00:00+00:00", action: "inbound", modality: "sms", message: "other line", twilio_number: "+16509990000" },
    ], d)
    expect(m.map((x: any) => x.from)).toEqual(["them", "ryan"])
  })
})

describe("sidecar", () => {
  it("a timeout returns an error and does not throw", async () => {
    const hang = (_u: string, init: any) => new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(new Error("aborted"))))
    const r = await fetchTexts({ fetch: hang as any, since: "2026-11-01T00:00:00Z", timeoutMs: 20 })
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/timed out|aborted/)
  })
  it("a fetch that throws is an error, not a crash", async () => {
    const r = await fetchTexts({ fetch: (async () => { throw new Error("ECONNREFUSED") }) as any, since: null })
    expect(r).toEqual({ ok: false, error: "ECONNREFUSED" })
  })
})

// ------------------------------------------------------------------ cards

describe("card text", () => {
  it("money", () => {
    expect([money(1050000), money(1180000), money(650000), money(652500), money(1500000), money(null)]).toEqual(["$1.05M", "$1.18M", "$650k", "$652.5k", "$1.5M", null])
  })
  it("nudge card", () => {
    const d = deal({ clock_at: "2026-11-23T19:00:00Z", last_msg_at: "2026-11-13T19:00:00Z", nudge_draft: "Any movement on 12 Oak St at $1.05M?" })
    expect(nudgeCardText(d, { today: "2026-11-30" })).toBe(
      "⏰ <b>Day 7 — 12 Oak St</b> · Pat Agent\n" +
      "Their move · you: $1.05M · ask $1.18M\n" +
      'Last: you, Nov 13 2026 — "Would you take $1.05M?"\n' +
      "Nudge (text from your cell):\n" +
      "<i>Any movement on 12 Oak St at $1.05M?</i>\n" +
      "Reply to this card to change the wording.",
    )
    expect(nudgeCardText({ ...d, channel: "email", mailbox: "owner@example.com", price_note: "<non-contingent>" }, { today: "2026-12-07", last: true })).toContain("⏰ <b>Day 14, last card — 12 Oak St</b>")
    expect(nudgeCardText({ ...d, channel: "line", twilio_line: "+16505550123" }, { today: "2026-11-30", fallback: true })).toContain("Nudge (text from (650) 555-0123) — fallback wording")
    expect(nudgeCardText({ ...d, channel: "cell_group" }, { today: "2026-11-30", backFromPause: true })).toMatch(/^⏰ <b>Back from pause — 12 Oak St<\/b>[\s\S]*group text from your cell/)
    expect(nudgeCardText({ ...d, my_price: null, ask_price: null, price_note: "$650k non-contingent" }, { today: "2026-11-30" })).toContain("Their move · $650k non-contingent")
    expect(nudgeCardText({ ...d, nudge_draft: "x".repeat(5000) }, { today: "2026-11-30" }).length).toBeLessThan(3500)
  })
  it("reply card and owed card", () => {
    const d = deal({ state: "your_move", my_price: 650000, ask_price: 725000, clock_at: "2026-11-28T18:45:00Z", last_msg_at: "2026-11-30T18:45:00Z", last_msg_from: "them", last_msg_text: "Seller says <yes> & 30 days" })
    expect(replyCardText(d)).toBe('💬 <b>12 Oak St</b> · Pat Agent — your move\nNov 30 2026, 10:45 AM: "Seller says &lt;yes&gt; &amp; 30 days"\nyou: $650k · ask $725k')
    expect(owedCardText(d, "2026-11-30")).toBe('🔔 <b>You owe a reply — 12 Oak St</b> · Pat Agent\nThey wrote Nov 28 2026 (2 days ago): "Seller says &lt;yes&gt; &amp; 30 days"')
  })
  it("buttons and callback data", () => {
    expect(buttonsFor("nudge", ID1)).toEqual([[{ text: "✅ Send nudge", data: `dt:s:${ID1}` }], [{ text: "Pause 30 days", data: `dt:p:${ID1}` }, { text: "Pass", data: `dt:x:${ID1}` }], [{ text: "📞 Call", data: `dt:c:${ID1}` }, { text: "✔️ Handled", data: `dt:h:${ID1}` }]])
    expect(buttonsFor("reply", ID1)[0]).toEqual([{ text: "✍️ Draft a text", data: `dt:r:${ID1}` }])
    expect(buttonsFor("owed", ID1, "email")[0]).toEqual([{ text: "✍️ Draft an email", data: `dt:r:${ID1}` }])
  })
  it("header", () => {
    expect(batchHeader({ owe: 3, nudges: 5, paused: 2 })).toBe("Deals this morning: 3 you owe · 5 nudges ready · 2 paused")
    expect(batchHeader({ owe: 0, nudges: 1, paused: 0 })).toBe("Deals this morning: 1 nudge ready")
    expect(batchHeader({})).toBeNull()
  })
  it("alert subject row only with a Relationships card", () => {
    expect(alertSubjectRow(5, deal(), "owner@example.com")).toBeNull()
    expect(alertSubjectRow(5, deal({ relationship_id: REL, channel: "line", twilio_line: "+16509104007" }), "x")).toEqual({ message_id: 5, kind: "relationship", relationship_id: REL, phone: "+14085550101", line: "agents", lead_id: null, email: null })
    expect(alertSubjectRow(5, deal({ relationship_id: REL, channel: "email", mailbox: "owner@example.com" }), "owner@example.com")!.line).toBe("email")
    expect(alertSubjectRow(5, deal({ relationship_id: REL, channel: "email", mailbox: "info@example.com" }), "owner@example.com")!.line).toBe("campaign")
  })
})

describe("nudge draft", () => {
  it("fallback when the call fails", async () => {
    const r = await draftNudge(deal(), [], { complete: async () => { throw new Error("overloaded") } })
    expect(r).toEqual({ text: "Any update on 12 Oak St?", fallback: true })
  })
  it("a draft with a phone number or a link is never used", () => {
    expect(draftAcceptable("Call me at 408-555-0101 about 12 Oak St?", deal())).toBe(false)
    expect(draftAcceptable("See https://x.example about 12 Oak St?", deal())).toBe(false)
    expect(draftAcceptable("- one\n- two", deal())).toBe(false)
    expect(draftAcceptable("Any movement on 12 Oak St?", deal())).toBe(true)
    expect(fallbackDraft(deal())).toBe("Any update on 12 Oak St?")
  })
})

// ------------------------------------------------------------------ the pass

const replyText = (at: string, text: string, over: any = {}) => ({ at, number: "4085550101", name: null, from_me: false, text, group: null, source: "live", ...over })

describe("watcher pass", () => {
  it("a reply flips the deal to your move and posts NO card (he already got the text)", async () => {
    const h = harness({ deals: [deal({ relationship_id: REL })], texts: [replyText("2026-11-30T19:30:00.000Z", "Seller will take $1.1M"), replyText("2026-11-30T19:31:00.000Z", 'Liked “Would you take $1.05M?”')], settings: { batch_on: "2026-11-30" } })
    await runDealTracker(h.deps as any, {})
    const d = h.rows.get(ID1)!
    expect(d).toMatchObject({ state: "your_move", clock_at: "2026-11-30T19:30:00.000Z", watch_through: "2026-11-30T19:31:00.000Z" })
    expect(h.posts).toHaveLength(0)
    expect(h.events.map((e) => e.kind)).toEqual(["inbound"])
    expect(h.subjects).toHaveLength(0)
    expect(h.fetchCalls[0]).toContain("since=2026-11-23T19%3A00%3A00.000Z")
    expect(h.fetchCalls[0]).toContain("limit=2000")
  })

  it("an acknowledgement in the feed posts no card and keeps their move", async () => {
    const h = harness({ deals: [deal()], texts: [replyText("2026-11-30T19:30:00.000Z", "Thank you 🙏")], settings: { batch_on: "2026-11-30" } })
    await runDealTracker(h.deps as any, {})
    expect(h.rows.get(ID1)).toMatchObject({ state: "their_move", clock_at: "2026-11-23T19:00:00.000Z", nudge_stage: 0, next_nudge_on: "2026-11-26", last_msg_from: "them", watch_through: "2026-11-30T19:30:00.000Z" })
    expect(h.posts).toHaveLength(0)
    expect(h.events).toEqual([{ deal_id: ID1, kind: "inbound", actor: "system", detail: expect.objectContaining({ ack: true }) }])
  })

  it("his own group message resets the clock (their move again)", async () => {
    const g = deal({ channel: "cell_group", chat_key: "ff45abc", state: "your_move", clock_at: "2026-11-28T18:00:00Z", reply_card_at: "2026-11-28T18:01:00Z", watch_through: "2026-11-28T18:00:00Z" })
    const h = harness({ deals: [g], texts: [replyText("2026-11-30T19:00:00.000Z", "Let's do $1.07M", { number: null, from_me: true, group: { chat: "ff45abc", label: "Oak", size: 3 } })] })
    await runDealTracker(h.deps as any, {})
    expect(h.rows.get(ID1)).toMatchObject({ state: "their_move", clock_at: "2026-11-30T19:00:00.000Z", nudge_stage: 0, next_nudge_on: "2026-12-03" })
    expect(h.posts).toHaveLength(0)
  })

  it("14-minute gate: no second Pile request inside the window; --texts-now skips it", async () => {
    const recent = new Date(AT_NOON.getTime() - CHECK_EVERY_MS + 60_000).toISOString()
    const h = harness({ deals: [deal()], settings: { checked_at: recent, batch_on: "2026-11-30" } })
    await runDealTracker(h.deps as any, {})
    expect(h.fetchCalls).toHaveLength(0)
    await runDealTracker(h.deps as any, { textsNow: true })
    expect(h.fetchCalls).toHaveLength(1)
    expect(h.store.setting.checked_at).toBe(AT_NOON.toISOString())
    const old = harness({ deals: [deal()], settings: { checked_at: new Date(AT_NOON.getTime() - CHECK_EVERY_MS).toISOString(), batch_on: "2026-11-30" } })
    await runDealTracker(old.deps as any, {})
    expect(old.fetchCalls).toHaveLength(1)
  })

  it("no request when no active deal is on a text channel", async () => {
    const h = harness({ deals: [deal({ channel: "line", relationship_id: REL })], settings: { batch_on: "2026-11-30" } })
    await runDealTracker(h.deps as any, {})
    expect(h.fetchCalls).toHaveLength(0)
  })

  it("an unanswered reply shows up once, as a you-owe card in the next morning's batch", async () => {
    const h = harness({ now: AT_2200, deals: [deal()], texts: [replyText("2026-12-01T05:50:00.000Z", "Counter at $1.12M")], settings: { batch_on: "2026-11-30" } })
    await runDealTracker(h.deps as any, {})
    expect(h.rows.get(ID1)).toMatchObject({ state: "your_move", reply_card_at: null })
    expect(h.posts).toHaveLength(0)
    // next morning 08:30
    ;(h.deps as any).now = () => new Date("2026-12-01T16:30:00.000Z")
    await runDealTracker(h.deps as any, {})
    expect(h.posts.map((p) => p.text.split("\n")[0])).toEqual(["Deals this morning: 1 you owe", "🔔 <b>You owe a reply — 12 Oak St</b> · Pat Agent"])
    expect(h.posts[1].rows).toHaveLength(3)
    expect(h.rows.get(ID1)!.owed_reminded_on).toBe("2026-12-01")
  })

  it("sidecar timeout: logged, counted, no throw; one ops alert after 4 in a row", async () => {
    const h = harness({ deals: [deal()], textsFail: "500", settings: { batch_on: "2026-11-30" } })
    for (let i = 0; i < 5; i++) await runDealTracker(h.deps as any, { textsNow: true })
    expect(h.store.setting.texts_failures).toBe(5)
    expect(h.ops).toHaveLength(1)
    expect(h.posts).toHaveLength(0)
  }, 10_000)

  it("a hanging sidecar does not throw the pass", async () => {
    const h = harness({ deals: [deal()], textsFail: "timeout", settings: { batch_on: "2026-11-30" } })
    const orig = globalThis.setTimeout
    // shrink the 8 s timeout for the test
    ;(globalThis as any).setTimeout = (fn: any, ms: number) => orig(fn, Math.min(ms, 10))
    try {
      await expect(runDealTracker(h.deps as any, {})).resolves.toMatchObject({ textsError: expect.stringMatching(/timed out|aborted/) })
    } finally {
      ;(globalThis as any).setTimeout = orig
    }
  })

  it("morning batch: order, header, once per day, 400 ms gaps", async () => {
    const sleeps: number[] = []
    const deals = [
      // nudge due, newer clock
      deal({ id: ID1, clock_at: "2026-11-23T19:00:00Z", next_nudge_on: "2026-11-26" }),
      // 65 days quiet first load (older clock → its nudge first)
      deal({ id: ID2, address: "9 Elm Ave", clock_at: "2026-09-26T20:00:00Z", next_nudge_on: "2026-09-29", watch_through: "2026-11-30T00:00:00Z" }),
      // owed: they wrote 2 days ago, card posted 2 days ago
      deal({ id: ID3, address: "5 Pine Ct", state: "your_move", clock_at: "2026-11-28T18:00:00Z", reply_card_at: "2026-11-28T18:01:00Z", last_msg_from: "them", last_msg_text: "Can you do $1.1M?", card_message_id: 42 }),
    ]
    const h = harness({ now: AT_0830, deals })
    ;(h.deps as any).sleep = async (ms: number) => { sleeps.push(ms) }
    await runDealTracker(h.deps as any, {})
    expect(h.posts.map((p) => p.text.split("\n")[0])).toEqual([
      "Deals this morning: 1 you owe · 2 nudges ready",
      "🔔 <b>You owe a reply — 5 Pine Ct</b> · Pat Agent",
      "⏰ <b>Day 65 — 9 Elm Ave</b> · Pat Agent",
      "⏰ <b>Day 7 — 12 Oak St</b> · Pat Agent",
    ])
    expect(sleeps).toEqual([400, 400, 400])
    expect(h.rows.get(ID2)).toMatchObject({ nudge_stage: 1, next_nudge_on: "2026-12-04", card_kind: "nudge", nudge_draft: "Any movement on 12 Oak St, would they look at $1.05M?" })
    expect(h.rows.get(ID1)).toMatchObject({ nudge_stage: 1, next_nudge_on: "2026-12-04" })
    expect(h.rows.get(ID3)).toMatchObject({ owed_reminded_on: "2026-11-30", card_kind: "owed" })
    expect(h.cleared).toContain(42)
    expect(h.store.setting.batch_on).toBe("2026-11-30")
    expect(h.posts[2].rows[0][0].data).toBe(`dt:s:${ID2}`)
    // second pass the same morning: nothing new
    const before = h.posts.length
    await runDealTracker(h.deps as any, {})
    expect(h.posts.length).toBe(before)
    // --batch-now forces it, but nothing is due any more
    await runDealTracker(h.deps as any, { batchNow: true })
    expect(h.posts.length).toBe(before)
  })

  it("no header when nothing is due; batch still marks the day", async () => {
    const h = harness({ now: AT_0830, deals: [deal({ next_nudge_on: "2026-12-10" })] })
    await runDealTracker(h.deps as any, {})
    expect(h.posts).toHaveLength(0)
    expect(h.store.setting.batch_on).toBe("2026-11-30")
  })

  it("before 08:00 no batch", async () => {
    const h = harness({ now: AT_0730, deals: [deal()] })
    await runDealTracker(h.deps as any, {})
    expect(h.posts).toHaveLength(0)
    expect(h.store.setting.batch_on).toBeUndefined()
  })

  it("auto-pause after the unanswered last card: buttons cleared, no new card", async () => {
    const h = harness({ now: AT_0830, deals: [deal({ nudge_stage: 3, next_nudge_on: "2026-11-30", card_message_id: 77, card_kind: "nudge" })] })
    await runDealTracker(h.deps as any, {})
    expect(h.rows.get(ID1)).toMatchObject({ state: "paused", paused_until: "2026-12-30" })
    expect(h.events.map((e) => e.kind)).toEqual(["auto_pause"])
    expect(h.cleared).toEqual([77])
    expect(h.posts.map((p) => p.text)).toEqual(["Deals this morning: 1 paused"])
  })

  it("pause return: back in the same batch with a 'Back from pause' nudge card", async () => {
    const h = harness({ now: AT_0830, deals: [deal({ state: "paused", paused_until: "2026-11-30", nudge_stage: 3 })] })
    await runDealTracker(h.deps as any, {})
    expect(h.posts[1].text.split("\n")[0]).toBe("⏰ <b>Back from pause — 12 Oak St</b> · Pat Agent")
    expect(h.rows.get(ID1)).toMatchObject({ state: "their_move", clock_at: AT_0830.toISOString(), nudge_stage: 1, next_nudge_on: "2026-12-07" })
    expect(h.events.map((e) => e.kind)).toEqual(["unpause", "nudge_card"])
  })

  it("draft call fails → fallback wording, card says so", async () => {
    const h = harness({ now: AT_0830, deals: [deal()], draft: new Error("overloaded") })
    await runDealTracker(h.deps as any, {})
    expect(h.posts[1].text).toContain("fallback wording")
    expect(h.posts[1].text).toContain("<i>Any update on 12 Oak St?</i>")
  })

  it("email deal: a reply from them in the thread flips it", async () => {
    const thread = { messages: [
      { id: "m1", internalDate: String(Date.parse("2026-11-23T19:00:00Z")), snippet: "Would you take $1.05M?", payload: { headers: [{ name: "From", value: "owner@example.com" }] } },
      { id: "m2", internalDate: String(Date.parse("2026-11-30T19:00:00Z")), snippet: "They countered at $1.12M", payload: { headers: [{ name: "From", value: "Pat Agent <pat@brokerage.example>" }] } },
    ] }
    const h = harness({ deals: [deal({ channel: "email", gmail_thread_id: "t1", mailbox: "owner@example.com" })], thread, settings: { batch_on: "2026-11-30" } })
    await runDealTracker(h.deps as any, {})
    expect(h.rows.get(ID1)).toMatchObject({ state: "your_move", last_msg_text: "They countered at $1.12M" })
  })

  it("email deal: a NEW email from the contact (not on the saved thread) flips it — Nola 12-2", async () => {
    const thread = { messages: [
      { id: "m1", internalDate: String(Date.parse("2026-11-23T19:00:00Z")), snippet: "Can I see it this week?", payload: { headers: [{ name: "From", value: "owner@example.com" }] } },
    ] }
    const h = harness({ deals: [deal({ channel: "email", gmail_thread_id: "t1", mailbox: "owner@example.com", contact_email: "patagent@brokerage.example", state: "their_move" })], thread, settings: { batch_on: "2026-11-30" } })
    const queries: string[] = []
    ;(h.deps as any).gmailSearch = async (_mb: string, q: string) => {
      queries.push(q)
      return [{ id: "n1", internalDate: String(Date.parse("2026-11-30T02:10:00Z")), snippet: "Here is the link for the inspection reports", payload: { headers: [{ name: "From", value: "Pat Agent <pat.agent@brokerage.example>" }, { name: "Subject", value: "12 Oak Inspections" }] } }]
    }
    await runDealTracker(h.deps as any, {})
    expect(queries[0]).toContain("from:patagent@brokerage.example")
    expect(queries[0]).toContain('from:"Pat Agent"')
    expect(h.rows.get(ID1)).toMatchObject({ state: "your_move", last_msg_text: "Here is the link for the inspection reports" })
  })

  it("email search: someone else's mail and a shared agent's other deal don't count", async () => {
    const other = { id: "x1", internalDate: String(Date.parse("2026-11-30T02:10:00Z")), snippet: "Pat Agent said hi", payload: { headers: [{ name: "From", value: "Someone Else <se@example.com>" }] } }
    const otherDeal = { id: "x2", internalDate: String(Date.parse("2026-11-30T03:10:00Z")), snippet: "Update on 99 Elm", payload: { headers: [{ name: "From", value: "Pat Agent <pat@brokerage.example>" }, { name: "Subject", value: "99 Elm" }] } }
    const a = deal({ channel: "email", gmail_thread_id: "t1", mailbox: "owner@example.com", contact_email: "pat@brokerage.example", state: "their_move" })
    const b = deal({ id: ID2, address: "99 Elm St", channel: "email", gmail_thread_id: "t2", mailbox: "owner@example.com", contact_email: "pat@brokerage.example", state: "their_move" })
    const h = harness({ deals: [a, b], thread: { messages: [] }, settings: { batch_on: "2026-11-30" } })
    ;(h.deps as any).gmailSearch = async () => [other, otherDeal]
    await runDealTracker(h.deps as any, {})
    expect(h.rows.get(ID1)!.state).toBe("their_move")
    expect(h.rows.get(ID2)).toMatchObject({ state: "your_move", last_msg_text: "Update on 99 Elm" })
  })

  it("dry run: prints every write and card, changes nothing", async () => {
    const out: string[] = []
    const h = harness({ now: AT_0830, deals: [deal()], texts: [] })
    ;(h.deps as any).print = (s: string) => out.push(s)
    await runDealTracker(h.deps as any, { dry: true })
    expect(h.posts).toHaveLength(0)
    expect(h.events).toHaveLength(0)
    expect(h.store.setting).toEqual({})
    expect(h.rows.get(ID1)!.nudge_stage).toBe(0)
    const all = out.join("\n")
    expect(all).toContain("---- DEAL CARD (dry run")
    expect(all).toContain("⏰ <b>Day 7 — 12 Oak St</b>")
    expect(all).toContain("[dry-run] UPDATE tracked_deals " + ID1)
    expect(all).toContain("[dry-run] INSERT tracked_deal_events")
    expect(all).toContain('[dry-run] inbox_settings.deal_tracker ← {"batch_on":"2026-11-30"}')
  })
})

describe("owed rule", () => {
  it("never the day they wrote; every morning after until handled", () => {
    const d = deal({ state: "your_move", clock_at: "2026-11-30T20:00:00Z", reply_card_at: null })
    expect(owedDue(d, "2026-11-30")).toBe(false)
    expect(owedDue(d, "2026-12-01")).toBe(true)
    expect(owedDue({ ...d, owed_reminded_on: "2026-12-01" }, "2026-12-01")).toBe(false)
  })
})

describe("trackedDealFor — an email about a tracked deal is never a new lead (2026-12-02 Nola)", () => {
  const nola = { id: "n", address: "2183 Nola Dr, San Jose, CA", contact_email: "tami.lantis@compass.com", contact_name: "Tami Lantis", state: "their_move" }
  const other = { id: "o", address: "5764 Halleck Dr, San Jose", contact_email: "michelle@ctt.com", contact_name: "Michelle Santiago", state: "your_move" }
  const deals = [other, nola]

  it("HomeLight packet email naming the street matches the deal", () => {
    const hit = sourcesMod.trackedDealFor({ fromEmail: "no-reply@homelight.com", fromName: "HomeLight", subject: "2183 Nola Drive: Tami Lantis shared access to the property info packet", text: "", dealAddress: "2183 Nola Drive, San Jose, CA" }, deals)
    expect(hit?.id).toBe("n")
  })

  it("the deal's contact with no other property named matches", () => {
    expect(sourcesMod.trackedDealFor({ fromEmail: "tamilantis@compass.com", fromName: "Tami Lantis", subject: "Disclosures", text: "here you go", dealAddress: "" }, deals)?.id).toBe("n")
  })

  it("the same agent pitching a different property is still screened", () => {
    expect(sourcesMod.trackedDealFor({ fromEmail: "tami.lantis@compass.com", fromName: "Tami Lantis", subject: "New listing", text: "", dealAddress: "88 Elm St, Campbell" }, deals)).toBeNull()
  })

  it("a different house number on the same street doesn't match", () => {
    expect(sourcesMod.trackedDealFor({ fromEmail: "x@y.com", subject: "12183 Nola Dr for sale", text: "", dealAddress: "12183 Nola Dr" }, deals)).toBeNull()
    expect(sourcesMod.trackedDealFor({ fromEmail: "x@y.com", subject: "2185 Nola Dr", text: "", dealAddress: "2185 Nola Dr" }, deals)).toBeNull()
  })
})
