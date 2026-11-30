import { describe, expect, it } from "vitest"
import {
  addDays,
  advanceNudge,
  applyCallHold,
  applyMessage,
  applyPass,
  applyPause,
  buttonsFor,
  daysQuiet,
  enterTheirMove,
  enterYourMove,
  fmtPrice,
  nudgeCardText,
  owedCardText,
  pacificDate,
  parseDealCallback,
  parseNudgeHeader,
  replyCardText,
  returnFromPause,
  streetKeyFor,
  tapResultLine,
  type TrackedDeal,
} from "@/lib/dealTracker"
import { cleanDealFields, parsePrice, planDealAction } from "@/lib/dealTrackerDb"
import { addressesIn, replyAllRecipients, senderHeaderFor, sendNudge, supabaseSendStore, type SendStore, type SendTransport } from "@/lib/dealTrackerSend"
import { handleDealCallback, handleDealDraftReply, type TgCall } from "@/lib/dealTrackerTelegram"
import type { SupabaseClient } from "@supabase/supabase-js"

// Noon Pacific on a date (Pacific is UTC-8 in Nov/Dec).
const at = (date: string, hhmm = "12:00") => new Date(`${date}T${hhmm}:00-08:00`)
const ID = "11111111-2222-4333-8444-555555555555"

function deal(over: Partial<TrackedDeal> = {}): TrackedDeal {
  return {
    id: ID,
    created_at: "2026-11-01T20:00:00.000Z",
    updated_at: "2026-11-01T20:00:00.000Z",
    address: "12 Oak St",
    street_key: "12 OAK ST",
    relationship_id: null,
    contact_name: "Pat Agent",
    contact_phone: "+14155550143",
    contact_email: null,
    channel: "cell",
    chat_key: null,
    chat_guid: null,
    gmail_thread_id: null,
    mailbox: null,
    twilio_line: null,
    ask_price: 1_180_000,
    my_price: 1_050_000,
    price_note: null,
    state: "their_move",
    clock_at: at("2026-11-01").toISOString(),
    last_msg_at: at("2026-11-01").toISOString(),
    last_msg_from: "ryan",
    last_msg_text: "I could do 1.05 if they can close in 30.",
    watch_through: at("2026-11-01").toISOString(),
    nudge_stage: 0,
    next_nudge_on: "2026-11-04",
    nudge_draft: "Any word from the seller on 12 Oak St at 1.05?",
    card_message_id: 900,
    card_kind: "nudge",
    reply_card_at: null,
    owed_reminded_on: null,
    call_hold_until: null,
    paused_until: null,
    passed_at: null,
    passed_price: null,
    closed_reason: null,
    notes: null,
    source: "manual",
    sending_at: null,
    ...over,
  }
}

/** Apply a patch the way the DB would. */
const apply = (d: TrackedDeal, p: Partial<TrackedDeal>): TrackedDeal => ({ ...d, ...p })

describe("Pacific dates", () => {
  it("uses the Pacific calendar day, not UTC", () => {
    // 2026-11-30 03:00 UTC is still Nov 29 in California.
    expect(pacificDate(new Date("2026-11-30T03:00:00Z"))).toBe("2026-11-29")
    expect(pacificDate(new Date("2026-11-30T09:00:00Z"))).toBe("2026-11-30")
  })
  it("adds days across a month end", () => {
    expect(addDays("2026-11-29", 3)).toBe("2026-12-02")
  })
  it("counts whole Pacific days quiet", () => {
    expect(daysQuiet(at("2026-11-01", "23:30").toISOString(), at("2026-11-02", "00:10"))).toBe(1)
    expect(daysQuiet(at("2026-11-30").toISOString(), at("2026-11-30", "18:00"))).toBe(0)
  })
})

describe("clock rules", () => {
  it("entering their move: fresh clock, first card due day 3", () => {
    const p = enterTheirMove(at("2026-11-20", "21:30"))
    expect(p).toMatchObject({ state: "their_move", nudge_stage: 0, next_nudge_on: "2026-11-23", call_hold_until: null, reply_card_at: null })
    expect(p.clock_at).toBe(at("2026-11-20", "21:30").toISOString())
  })

  it("entering your move: their message time, no nudges", () => {
    const p = enterYourMove("2026-11-28T18:45:00.000Z")
    expect(p).toMatchObject({ state: "your_move", clock_at: "2026-11-28T18:45:00.000Z", nudge_stage: 0, next_nudge_on: null, call_hold_until: null, reply_card_at: null, owed_reminded_on: null })
  })

  it("day 3 → day 7 → day 14 (last) → auto-pause", () => {
    let d = deal()
    expect(advanceNudge(d, at("2026-11-03"))).toEqual({ action: "none" })

    const s1 = advanceNudge(d, at("2026-11-04", "08:00"))
    expect(s1).toEqual({ action: "card", day: 3, last: false, patch: { nudge_stage: 1, next_nudge_on: "2026-11-08" } })
    d = apply(d, (s1 as { patch: Partial<TrackedDeal> }).patch)

    expect(advanceNudge(d, at("2026-11-07"))).toEqual({ action: "none" })
    const s2 = advanceNudge(d, at("2026-11-08", "08:00"))
    expect(s2).toEqual({ action: "card", day: 7, last: false, patch: { nudge_stage: 2, next_nudge_on: "2026-11-15" } })
    d = apply(d, (s2 as { patch: Partial<TrackedDeal> }).patch)

    const s3 = advanceNudge(d, at("2026-11-15", "08:00"))
    expect(s3).toEqual({ action: "card", day: 14, last: true, patch: { nudge_stage: 3, next_nudge_on: "2026-11-16" } })
    d = apply(d, (s3 as { patch: Partial<TrackedDeal> }).patch)

    // No answer to the last card by the next morning → pauses itself for 30 days.
    const s4 = advanceNudge(d, at("2026-11-16", "08:00"))
    expect(s4).toEqual({ action: "auto_pause", patch: { state: "paused", paused_until: "2026-12-16" } })
    d = apply(d, (s4 as { patch: Partial<TrackedDeal> }).patch)
    expect(advanceNudge(d, at("2026-11-17"))).toEqual({ action: "none" })
  })

  it("a deal loaded 65 days quiet gets a card today saying Day 65, next one in 4 days", () => {
    const today = at("2026-11-30", "08:05")
    const clock = at("2026-09-26", "10:00")
    const d = apply(deal(), { ...enterTheirMove(clock), nudge_stage: 0 } as Partial<TrackedDeal>)
    expect(d.next_nudge_on).toBe("2026-09-29")
    const s = advanceNudge(d, today)
    expect(s).toEqual({ action: "card", day: 65, last: false, patch: { nudge_stage: 1, next_nudge_on: "2026-12-04" } })
    const d2 = apply(d, (s as { patch: Partial<TrackedDeal> }).patch)
    // Second card: max(clock+14, today+7) = Dec 11.
    expect(advanceNudge(d2, at("2026-12-04", "08:00"))).toEqual({ action: "card", day: 69, last: false, patch: { nudge_stage: 2, next_nudge_on: "2026-12-11" } })
    expect(nudgeCardText(d, { day: 65, now: today })).toContain("⏰ <b>Day 65 — 12 Oak St</b>")
  })

  it("I'll call holds cards two days and pushes the next card", () => {
    const d = deal({ next_nudge_on: "2026-11-04" })
    const p = applyCallHold(d, at("2026-11-04", "09:00"))
    expect(p).toEqual({ call_hold_until: "2026-11-06", next_nudge_on: "2026-11-06" })
    const held = apply(d, p)
    expect(advanceNudge(held, at("2026-11-05"))).toEqual({ action: "none" })
    expect(advanceNudge(held, at("2026-11-06"))).toMatchObject({ action: "card", day: 5 })
    // A later next card is left alone; your-move deals keep next_nudge_on.
    expect(applyCallHold(deal({ next_nudge_on: "2026-11-20" }), at("2026-11-04"))).toEqual({ call_hold_until: "2026-11-06", next_nudge_on: "2026-11-20" })
    expect(applyCallHold(deal({ state: "your_move", next_nudge_on: null }), at("2026-11-04"))).toEqual({ call_hold_until: "2026-11-06" })
  })

  it("a call hold blocks a due card even when next_nudge_on has passed", () => {
    const d = deal({ next_nudge_on: "2026-11-04", call_hold_until: "2026-11-06" })
    expect(advanceNudge(d, at("2026-11-05"))).toEqual({ action: "none" })
  })

  it("pause 30 / pass", () => {
    expect(applyPause(at("2026-11-30"))).toEqual({ state: "paused", paused_until: "2026-12-30" })
    const now = at("2026-11-30")
    expect(applyPass(deal(), now)).toEqual({ state: "passed", passed_at: now.toISOString(), passed_price: 1_050_000 })
    expect(applyPass(deal({ my_price: null }), now).passed_price).toBe(1_180_000)
    expect(applyPass(deal({ my_price: null, ask_price: null }), now).passed_price).toBeNull()
  })

  it("a pause that runs out comes back once as a nudge card that same morning", () => {
    const d = deal({ state: "paused", paused_until: "2026-12-30", nudge_stage: 3 })
    expect(returnFromPause(d, at("2026-12-29"))).toBeNull()
    const now = at("2026-12-30", "08:00")
    const p = returnFromPause(d, now)!
    expect(p).toMatchObject({ state: "their_move", clock_at: now.toISOString(), nudge_stage: 0, next_nudge_on: "2026-12-30" })
    const back = apply(d, p)
    expect(advanceNudge(back, now)).toEqual({ action: "card", day: 0, last: false, patch: { nudge_stage: 1, next_nudge_on: "2027-01-06" } })
    expect(nudgeCardText(back, { backFromPause: true, now })).toMatch(/^⏰ <b>Back from pause — 12 Oak St<\/b> · Pat Agent/)
  })

  it("messages flip the state both ways; closed deals ignore them", () => {
    expect(applyMessage({ state: "their_move" }, { from: "them", at: "2026-11-05T18:00:00Z" })).toMatchObject({ state: "your_move" })
    expect(applyMessage({ state: "paused" }, { from: "them", at: "2026-11-05T18:00:00Z" })).toMatchObject({ state: "your_move", paused_until: null })
    expect(applyMessage({ state: "your_move" }, { from: "ryan", at: "2026-11-05T18:00:00Z" })).toMatchObject({ state: "their_move", next_nudge_on: "2026-11-08" })
    for (const s of ["passed", "dead", "contract"] as const) expect(applyMessage({ state: s }, { from: "them", at: "2026-11-05T18:00:00Z" })).toBeNull()
  })
})

describe("dashboard actions", () => {
  it("plans each action and refuses ones that don't apply", () => {
    const now = at("2026-11-30")
    expect(planDealAction(deal(), "pause", now)).toMatchObject({ patch: { state: "paused", paused_until: "2026-12-30" }, event: "pause" })
    expect(planDealAction(deal(), "pass", now)).toMatchObject({ patch: { state: "passed", passed_price: 1_050_000 }, event: "pass" })
    expect(planDealAction(deal(), "call", now)).toMatchObject({ event: "call_hold" })
    expect(planDealAction(deal(), "contract", now, { reason: "signed" })).toMatchObject({ patch: { state: "contract", closed_reason: "signed" } })
    expect(planDealAction(deal({ state: "passed" }), "pause", now)).toEqual({ error: "already passed" })
    expect(planDealAction(deal({ state: "paused" }), "call", now)).toEqual({ error: "deal is paused" })
    expect(planDealAction(deal(), "reopen", now)).toEqual({ error: "deal is already open" })
    expect(planDealAction(deal({ state: "paused" }), "reopen", now)).toMatchObject({ patch: { state: "their_move", next_nudge_on: "2026-12-03" }, event: "unpause" })
    expect(planDealAction(deal({ state: "dead" }), "reopen", now)).toMatchObject({ event: "edit", detail: { action: "reopen", from: "dead" } })
  })
})

describe("addresses + input", () => {
  it("street key: normalized when there is a number, else null", () => {
    expect(streetKeyFor("12 Oak Street, Santa Cruz CA 95060")).toBe("12 OAK ST")
    expect(streetKeyFor("765 North Branciforte Avenue")).toBe(streetKeyFor("765 N Branciforte Ave"))
    expect(streetKeyFor("Reed St portfolio")).toBeNull()
  })
  it("parses prices", () => {
    expect(parsePrice("$650k")).toBe(650_000)
    expect(parsePrice("1.05M")).toBe(1_050_000)
    expect(parsePrice("725,000")).toBe(725_000)
    expect(parsePrice(5)).toBe(5)
    expect(parsePrice("")).toBeNull()
    expect(parsePrice("lots")).toBeUndefined()
  })
  it("cleans create input and warns when the thread can't be followed", () => {
    const out = cleanDealFields({ address: "12 Oak St", contact_name: "Pat Agent", channel: "email", contact_email: "Pat@Example.com", ask_price: "$725k" }, { create: true })
    expect(out.ok).toBe(true)
    if (!out.ok) return
    expect(out.fields).toMatchObject({ address: "12 Oak St", street_key: "12 OAK ST", contact_email: "pat@example.com", ask_price: 725_000, channel: "email" })
    expect(out.warnings.join(" ")).toMatch(/Gmail thread/)
    expect(cleanDealFields({ address: "12 Oak St", contact_name: "Pat Agent", channel: "fax" }, { create: true })).toMatchObject({ ok: false })
    expect(cleanDealFields({ contact_phone: "12" }, { create: false })).toMatchObject({ ok: false })
    expect(cleanDealFields({ contact_phone: "(415) 555-0143" }, { create: false })).toMatchObject({ ok: true, fields: { contact_phone: "+14155550143" } })
  })
})

describe("cards", () => {
  const now = at("2026-11-08", "08:00")

  it("nudge card (snapshot)", () => {
    expect(nudgeCardText(deal({ last_msg_at: at("2026-11-01").toISOString() }), { day: 7, now })).toMatchInlineSnapshot(`
      "⏰ <b>Day 7 — 12 Oak St</b> · Pat Agent
      Their move · you: $1.05M · ask $1.18M
      Last: you, Nov 1 2026 — "I could do 1.05 if they can close in 30."
      Nudge (text from your cell):
      <i>Any word from the seller on 12 Oak St at 1.05?</i>
      Reply to this card to change the wording."
    `)
  })

  it("last nudge card, email route, price note, escaping", () => {
    const t = nudgeCardText(
      deal({ address: "4 <Elm> & Co", channel: "email", mailbox: "info@example.com", price_note: "$650k non-contingent", last_msg_from: "them", my_price: null }),
      { day: 14, last: true, now },
    )
    expect(t).toMatchInlineSnapshot(`
      "⏰ <b>Day 14, last card — 4 &lt;Elm&gt; &amp; Co</b> · Pat Agent
      Their move · ask $1.18M · $650k non-contingent
      Last: Pat Agent, Nov 1 2026 — "I could do 1.05 if they can close in 30."
      Nudge (email from info@example.com):
      <i>Any word from the seller on 12 Oak St at 1.05?</i>
      Reply to this card to change the wording."
    `)
    expect(parseNudgeHeader(t.replace(/<[^>]+>/g, ""))).toEqual({ day: 14, last: true, backFromPause: false })
  })

  it("group and business-line routes; no prices → bare 'Their move'", () => {
    expect(nudgeCardText(deal({ channel: "cell_group", my_price: null, ask_price: null }), { day: 3, now })).toContain("\nTheir move\n")
    expect(nudgeCardText(deal({ channel: "cell_group" }), { day: 3, now })).toContain("Nudge (group text from your cell):")
    expect(nudgeCardText(deal({ channel: "line", twilio_line: "+14155550100" }), { day: 3, now })).toContain("Nudge (text from (415) 555-0100):")
  })

  it("stays under 3500 characters with a huge draft", () => {
    expect(nudgeCardText(deal({ nudge_draft: "x".repeat(10_000) }), { day: 3, now }).length).toBeLessThan(3500)
  })

  it("reply card (snapshot)", () => {
    expect(replyCardText(deal({ my_price: 650_000, ask_price: 725_000 }), { at: "2026-11-30T18:45:00.000Z", text: "Seller says yes if you can close by the 15th." })).toMatchInlineSnapshot(`
      "💬 <b>12 Oak St</b> · Pat Agent — your move
      Nov 30 2026, 10:45 AM: "Seller says yes if you can close by the 15th."
      you: $650k · ask $725k"
    `)
  })

  it("owed reminder card (snapshot)", () => {
    expect(owedCardText(deal({ state: "your_move", last_msg_at: "2026-11-28T18:00:00.000Z", last_msg_text: "Can you do 700?" }), at("2026-11-30", "08:00"))).toMatchInlineSnapshot(`
      "🔔 <b>You owe a reply — 12 Oak St</b> · Pat Agent
      They wrote Nov 28 2026 (2 days ago): "Can you do 700?""
    `)
  })

  it("prices", () => {
    expect([fmtPrice(650_000), fmtPrice(1_050_000), fmtPrice(1_000_000), fmtPrice(999_600), fmtPrice(900), fmtPrice(null)]).toEqual(["$650k", "$1.05M", "$1M", "$1M", "$900", ""])
  })

  it("buttons + callback data", () => {
    expect(buttonsFor("nudge", ID)).toEqual([
      [{ text: "✅ Send nudge", callback_data: `dt:s:${ID}` }],
      [{ text: "Pause 30 days", callback_data: `dt:p:${ID}` }, { text: "Pass", callback_data: `dt:x:${ID}` }],
      [{ text: "📞 Call", callback_data: `dt:c:${ID}` }, { text: "✔️ Handled", callback_data: `dt:h:${ID}` }],
    ])
    expect(buttonsFor("reply", ID, { withoutCall: true })).toEqual([[{ text: "✍️ Draft a text", callback_data: `dt:r:${ID}` }], [{ text: "Pause 30 days", callback_data: `dt:p:${ID}` }, { text: "Pass", callback_data: `dt:x:${ID}` }], [{ text: "✔️ Handled", callback_data: `dt:h:${ID}` }]])
    expect(parseDealCallback(`dt:h:${ID}`)).toEqual({ action: "h", id: ID })
    expect(buttonsFor("owed", ID, { channel: "email" })[0][0].text).toBe("✍️ Draft an email")
    expect(buttonsFor("nudge", ID, { replyDraft: true })[0][0].text).toBe("✅ Send")
    expect(parseDealCallback(`dt:r:${ID}`)).toEqual({ action: "r", id: ID })
    expect(parseDealCallback(`dt:s:${ID}`)).toEqual({ action: "s", id: ID })
    expect(parseDealCallback(`dt:z:${ID}`)).toBeNull()
    expect(parseDealCallback("dt:s:nope")).toBeNull()
    for (const row of buttonsFor("nudge", ID)) for (const b of row) expect(b.callback_data.length).toBeLessThanOrEqual(64)
  })

  it("tap result lines", () => {
    expect(tapResultLine({ kind: "sent", how: "iMessage", at: at("2026-11-30", "12:03") })).toBe("✅ Sent as iMessage · 12:03 PM")
    expect(tapResultLine({ kind: "paused", until: "2026-12-30" })).toBe("⏸ Paused to Dec 30 2026")
    expect(tapResultLine({ kind: "passed" })).toBe("🚫 Passed")
    expect(tapResultLine({ kind: "calling", until: "2026-12-02" })).toBe("📞 You're calling — back on the list Dec 2 2026 if nothing moves")
  })
})

describe("email reply-all", () => {
  it("replies to From + To + Cc minus our own mailboxes", () => {
    const own = (a: string) => a.endsWith("@lrghomes.com")
    expect(replyAllRecipients({ from: "Pat Agent <pat@example.com>", to: "Info <info@lrghomes.com>, partner@example.com", cc: "tc@example.com, pat@example.com" }, own)).toEqual({ to: ["pat@example.com", "partner@example.com"], cc: ["tc@example.com"] })
    // His own message last: the people he wrote to.
    expect(replyAllRecipients({ from: "info@lrghomes.com", to: "pat@example.com" }, own)).toEqual({ to: ["pat@example.com"], cc: [] })
    expect(replyAllRecipients({ from: "info@lrghomes.com", to: "info@lrghomes.com" }, own, "Pat@Example.com")).toEqual({ to: ["pat@example.com"], cc: [] })
    expect(addressesIn('"Agent, Pat" <pat@example.com>')).toEqual(["pat@example.com"])
  })
  it("keeps his display name from the thread", () => {
    expect(senderHeaderFor("info@example.com", ["Pat Agent <pat@example.com>", '"Sam Owner" <info@example.com>'])).toBe("Sam Owner <info@example.com>")
    expect(senderHeaderFor("info@example.com", ["pat@example.com"])).toBe("info@example.com")
  })
})

// ─── sendNudge with an in-memory store ─────────────────────────────────────

function memoryStore(d: TrackedDeal) {
  const state = { deal: { ...d }, events: [] as { kind: string; detail: Record<string, unknown> }[], claimed: false }
  const store: SendStore = {
    get: async () => ({ ...state.deal }),
    claim: async () => {
      if (state.claimed) return false
      state.claimed = true
      return true
    },
    release: async () => { state.claimed = false },
    alreadySent: async () => {
      const last = [...state.events].reverse().find((e) => ["nudge_sent", "nudge_card", "draft_edit"].includes(e.kind))
      return last?.kind === "nudge_sent"
    },
    update: async (_id, patch) => { state.deal = { ...state.deal, ...patch } },
    log: async (_id, kind, _actor, detail) => { state.events.push({ kind, detail }) },
  }
  return { state, store }
}

describe("sendNudge", () => {
  const now = () => at("2026-11-08", "09:15")

  it("his approved reply on a your-move deal flips it to their move with a fresh clock", async () => {
    const d = deal({ state: "your_move", nudge_stage: 0, next_nudge_on: null })
    const { state, store } = memoryStore(d)
    const out = await sendNudge(ID, { store, transport: async () => ({ ok: true, service: "iMessage" }), now, cardMessageId: 900 })
    expect(out.nowTheirMove).toBe(true)
    expect(state.deal.state).toBe("their_move")
    expect(state.deal.clock_at).toBe(now().toISOString())
    expect(state.deal.nudge_stage).toBe(0)
    expect(state.deal.next_nudge_on).toBe("2026-11-11")
  })

  it("sends the draft and does NOT touch the clock", async () => {
    const d = deal({ nudge_stage: 2, next_nudge_on: "2026-11-15" })
    const { state, store } = memoryStore(d)
    const sent: string[] = []
    const transport: SendTransport = async (_d, text) => { sent.push(text); return { ok: true, service: "iMessage" } }
    const out = await sendNudge(ID, { store, transport, now, cardMessageId: 900 })
    expect(out).toEqual({ ok: true, service: "iMessage", nowTheirMove: false })
    expect(sent).toEqual(["Any word from the seller on 12 Oak St at 1.05?"])
    expect(state.deal.clock_at).toBe(d.clock_at)
    expect(state.deal.nudge_stage).toBe(2)
    expect(state.deal.next_nudge_on).toBe("2026-11-15")
    expect(state.deal).toMatchObject({ last_msg_from: "ryan", last_msg_text: d.nudge_draft, last_msg_at: now().toISOString(), watch_through: now().toISOString() })
    expect(state.events.map((e) => e.kind)).toEqual(["nudge_sent"])
    expect(state.claimed).toBe(false)
  })

  it("a double tap sends once", async () => {
    const { state, store } = memoryStore(deal())
    let calls = 0
    const transport: SendTransport = async () => {
      calls++
      await new Promise((r) => setTimeout(r, 20))
      return { ok: true, service: "SMS" }
    }
    const [a, b] = await Promise.all([sendNudge(ID, { store, transport, now, cardMessageId: 900 }), sendNudge(ID, { store, transport, now, cardMessageId: 900 })])
    expect(calls).toBe(1)
    expect([a.ok, b.ok].sort()).toEqual([false, true])
    // A third tap after the first finished: already sent.
    const c = await sendNudge(ID, { store, transport, now, cardMessageId: 900 })
    expect(c.ok).toBe(false)
    expect(c.error).toMatch(/already sent/)
    expect(calls).toBe(1)
    // New wording → can send again.
    state.events.push({ kind: "draft_edit", detail: {} })
    expect((await sendNudge(ID, { store, transport, now, cardMessageId: 900 })).ok).toBe(true)
    expect(calls).toBe(2)
  })

  it("a failed send logs send_failed, keeps last_msg, and can be retried", async () => {
    const d = deal()
    const { state, store } = memoryStore(d)
    const out = await sendNudge(ID, { store, transport: async () => ({ ok: false, error: "couldn't reach the Mac mini" }), now, cardMessageId: 900 })
    expect(out).toEqual({ ok: false, error: "couldn't reach the Mac mini" })
    expect(state.events.map((e) => e.kind)).toEqual(["send_failed"])
    expect(state.deal.last_msg_text).toBe(d.last_msg_text)
    expect(state.claimed).toBe(false)
    expect((await sendNudge(ID, { store, transport: async () => ({ ok: true }), now, cardMessageId: 900 })).ok).toBe(true)
  })

  it("refuses an old card, a closed deal, or no draft", async () => {
    const t: SendTransport = async () => ({ ok: true })
    expect((await sendNudge(ID, { store: memoryStore(deal()).store, transport: t, cardMessageId: 899 })).error).toMatch(/out of date/)
    expect((await sendNudge(ID, { store: memoryStore(deal({ state: "passed" })).store, transport: t })).error).toMatch(/passed/)
    expect((await sendNudge(ID, { store: memoryStore(deal({ nudge_draft: " " })).store, transport: t })).error).toMatch(/no nudge/)
  })
})

// ─── A tiny in-memory Supabase for the DB + Telegram paths ────────────────

type Row = Record<string, unknown>
function fakeSb(tables: Record<string, Row[]>): SupabaseClient {
  class Q implements PromiseLike<{ data: unknown; error: null }> {
    private op: "select" | "update" | "insert" = "select"
    private filters: ((r: Row) => boolean)[] = []
    private patch: Row = {}
    private rows: Row[] = []
    private n = Infinity
    private single = false
    constructor(private t: string) {}
    select() { return this }
    insert(r: Row | Row[]) { this.op = "insert"; this.rows = Array.isArray(r) ? r : [r]; return this }
    update(p: Row) { this.op = "update"; this.patch = p; return this }
    eq(k: string, v: unknown) { this.filters.push((r) => r[k] === v); return this }
    neq(k: string, v: unknown) { this.filters.push((r) => r[k] !== v); return this }
    in(k: string, vs: unknown[]) { this.filters.push((r) => vs.includes(r[k])); return this }
    gte(k: string, v: string) { this.filters.push((r) => String(r[k]) >= v); return this }
    or(expr: string) {
      const parts = expr.split(",").map((p) => {
        const [k, op, ...rest] = p.split(".")
        const v = rest.join(".")
        return (r: Row) => (op === "is" ? r[k] == null : op === "lt" ? r[k] != null && String(r[k]) < v : false)
      })
      this.filters.push((r) => parts.some((f) => f(r)))
      return this
    }
    order() { return this }
    limit(n: number) { this.n = n; return this }
    maybeSingle() { this.single = true; return this }
    then<A, B>(ok?: ((v: { data: unknown; error: null }) => A | PromiseLike<A>) | null, bad?: ((e: unknown) => B | PromiseLike<B>) | null) {
      const table = (tables[this.t] ??= [])
      let data: Row[]
      if (this.op === "insert") {
        data = this.rows.map((r) => ({ id: `ev-${table.length}`, at: new Date().toISOString(), ...r }))
        table.push(...data)
      } else {
        data = table.filter((r) => this.filters.every((f) => f(r))).slice(0, this.n)
        if (this.op === "update") for (const r of data) Object.assign(r, this.patch)
      }
      const out = { data: this.single ? data[0] ?? null : data.map((r) => ({ ...r })), error: null as null }
      return Promise.resolve(out).then(ok, bad)
    }
  }
  return { from: (t: string) => new Q(t) } as unknown as SupabaseClient
}

function fakeTg() {
  const calls: { method: string; body: Record<string, unknown> }[] = []
  const tg: TgCall = async (method, body) => { calls.push({ method, body }); return { ok: true, result: { message_id: 1 } } }
  return { calls, tg }
}

describe("supabase send guard (double tap through the real claim)", () => {
  it("two concurrent taps: one send", async () => {
    const tables: Record<string, Row[]> = { tracked_deals: [deal() as unknown as Row], tracked_deal_events: [] }
    const store = supabaseSendStore(fakeSb(tables))
    let calls = 0
    const transport: SendTransport = async () => { calls++; await new Promise((r) => setTimeout(r, 10)); return { ok: true, service: "iMessage" } }
    const res = await Promise.all([1, 2, 3].map(() => sendNudge(ID, { store, transport, cardMessageId: 900 })))
    expect(calls).toBe(1)
    expect(res.filter((r) => r.ok)).toHaveLength(1)
    expect(tables.tracked_deals[0].sending_at).toBeNull()
    expect(tables.tracked_deal_events.map((e) => e.kind)).toEqual(["nudge_sent"])
  })
})

describe("Telegram", () => {
  const cardText = "⏰ Day 7 — 12 Oak St · Pat Agent\nTheir move\nNudge (text from your cell):\nAny word?\nReply to this card to change the wording."
  const cb = (a: string) => ({
    id: "q1",
    data: `dt:${a}:${ID}`,
    message: { message_id: 900, chat: { id: 42 }, text: cardText, entities: [{ type: "bold", offset: 2, length: 20 }], reply_markup: { inline_keyboard: buttonsFor("nudge", ID) } },
  })

  it("Pause 30: state paused, line appended, buttons cleared, formatting kept", async () => {
    const tables: Record<string, Row[]> = { tracked_deals: [deal() as unknown as Row], tracked_deal_events: [] }
    const { calls, tg } = fakeTg()
    await handleDealCallback(cb("p"), { tg, sb: fakeSb(tables), now: () => at("2026-11-30", "09:00") })
    expect(tables.tracked_deals[0]).toMatchObject({ state: "paused", paused_until: "2026-12-30" })
    expect(tables.tracked_deal_events.map((e) => e.kind)).toEqual(["pause"])
    const edit = calls.find((c) => c.method === "editMessageText")!
    expect(edit.body.text).toBe(`${cardText}\n⏸ Paused to Dec 30 2026`)
    expect(edit.body.entities).toEqual([{ type: "bold", offset: 2, length: 20 }])
    expect(edit.body.reply_markup).toEqual({ inline_keyboard: [] })
  })

  it("I'll call keeps the buttons minus I'll call", async () => {
    const tables: Record<string, Row[]> = { tracked_deals: [deal({ next_nudge_on: "2026-11-30" }) as unknown as Row], tracked_deal_events: [] }
    const { calls, tg } = fakeTg()
    await handleDealCallback(cb("c"), { tg, sb: fakeSb(tables), now: () => at("2026-11-30", "09:00") })
    expect(tables.tracked_deals[0]).toMatchObject({ state: "their_move", call_hold_until: "2026-12-02", next_nudge_on: "2026-12-02" })
    const edit = calls.find((c) => c.method === "editMessageText")!
    expect(String(edit.body.text)).toMatch(/📞 You're calling — back on the list Dec 2 2026 if nothing moves$/)
    expect(edit.body.reply_markup).toEqual({ inline_keyboard: buttonsFor("nudge", ID, { withoutCall: true }) })
  })

  it("Pass on a passed deal does nothing but clear the buttons", async () => {
    const tables: Record<string, Row[]> = { tracked_deals: [deal({ state: "passed" }) as unknown as Row], tracked_deal_events: [] }
    const { calls, tg } = fakeTg()
    await handleDealCallback(cb("x"), { tg, sb: fakeSb(tables) })
    expect(tables.tracked_deal_events).toEqual([])
    expect(calls.map((c) => c.method)).toEqual(["answerCallbackQuery", "editMessageReplyMarkup"])
  })

  it("a typed reply to the nudge card is a gist: the rewrite becomes the draft and the card is redrawn", async () => {
    const tables: Record<string, Row[]> = { tracked_deals: [deal() as unknown as Row], tracked_deal_events: [] }
    const { calls, tg } = fakeTg()
    const handled = await handleDealDraftReply(
      { message_id: 901, chat: { id: 42 }, text: "  Hey Pat, still on for 1.05 at 12 Oak?  ", reply_to_message: { message_id: 900, text: cardText } },
      { tg, sb: fakeSb(tables), now: () => at("2026-11-08", "09:00"), redraft: async (_d, gist) => ({ text: gist.trim() }) },
    )
    expect(handled).toBe(true)
    expect(tables.tracked_deals[0].nudge_draft).toBe("Hey Pat, still on for 1.05 at 12 Oak?")
    expect(tables.tracked_deal_events.map((e) => e.kind)).toEqual(["draft_edit"])
    const edit = calls.find((c) => c.method === "editMessageText")!
    expect(edit.body).toMatchObject({ message_id: 900, parse_mode: "HTML" })
    expect(String(edit.body.text)).toContain("⏰ <b>Day 7 — 12 Oak St</b>")
    expect(String(edit.body.text)).toContain("<i>Hey Pat, still on for 1.05 at 12 Oak?</i>")
  })

  it("a reply to anything else falls through", async () => {
    const tables: Record<string, Row[]> = { tracked_deals: [deal() as unknown as Row], tracked_deal_events: [] }
    const { calls, tg } = fakeTg()
    expect(await handleDealDraftReply({ message_id: 5, chat: { id: 42 }, text: "call her back", reply_to_message: { message_id: 777, text: "📞 Missed call" } }, { tg, sb: fakeSb(tables) })).toBe(false)
    expect(calls).toEqual([])
    // A typed reply to a your-move card is a gist too: the rewrite goes on the card, nothing is sent.
    tables.tracked_deals[0].card_kind = "reply"
    tables.tracked_deals[0].state = "your_move"
    const redraft = async (_d: unknown, gist: string) => ({ text: `REWRITE(${gist})` })
    expect(await handleDealDraftReply({ message_id: 5, chat: { id: 42 }, text: "ask about new deals", reply_to_message: { message_id: 900, text: "💬 12 Oak St" } }, { tg, sb: fakeSb(tables), redraft })).toBe(true)
    expect(tables.tracked_deals[0].nudge_draft).toBe("REWRITE(ask about new deals)")
    expect(tables.tracked_deals[0].card_kind).toBe("nudge")
    expect(calls.some((c) => c.method === "editMessageText")).toBe(true)
  })
})
