import { describe, it, expect, vi, beforeEach } from "vitest"
import type { SupabaseClient } from "@supabase/supabase-js"

// lib/warmTextsRun.ts against an in-memory fake database. Nothing here
// touches the network or a real table: send, log, draft, thread and Telegram
// are all fakes.

const h = vi.hoisted(() => ({
  send: vi.fn(),
  log: vi.fn(),
  draft: vi.fn(),
  thread: vi.fn(),
  alert: vi.fn(),
  dnc: { dnc: false, why: null as string | null },
}))
vi.mock("@/lib/crmsSend", () => ({ sendRelationshipText: h.send }))
vi.mock("@/lib/crmsLog", () => ({ logRelationshipTouch: h.log }))
vi.mock("@/lib/crmsDraft", () => ({ draftRelationshipMessage: h.draft }))
vi.mock("@/lib/relationship-messages", () => ({ fetchContactThread: h.thread }))
vi.mock("@/lib/campaignAlerts", () => ({ sendCampaignAlert: h.alert }))
vi.mock("@/lib/dnc", () => ({ checkContactDnc: async () => h.dnc }))
vi.mock("@/lib/relationship-calls", () => ({ PROD_BASE: "https://example.test" }))

import { tick, buildRound, releaseRound, approveRow, skipRow, editRow, getRound } from "../lib/warmTextsRun"

// ─── A tiny chainable fake of the supabase-js query builder ────────────────
type Row = Record<string, unknown>
type Tables = Record<string, Row[]>
function fakeDb(tables: Tables) {
  let seq = 0
  const writes: { table: string; op: string; value: unknown }[] = []
  function query(table: string) {
    const filters: ((r: Row) => boolean)[] = []
    let op: "select" | "update" | "insert" | "upsert" = "select"
    let payload: Row | Row[] | null = null
    let upsertOpts: { onConflict?: string; ignoreDuplicates?: boolean } = {}
    let head = false
    let countWanted = false
    let single = false
    let order: { col: string; asc: boolean } | null = null
    let lim: number | null = null
    const cmp = (a: unknown, b: unknown) => String(a ?? "").localeCompare(String(b ?? ""))
    const q = {
      select(_cols?: string, opts?: { count?: string; head?: boolean }) { if (opts?.head) head = true; if (opts?.count) countWanted = true; return q },
      eq(c: string, v: unknown) { filters.push((r) => r[c] === v); return q },
      neq(c: string, v: unknown) { filters.push((r) => r[c] !== v); return q },
      in(c: string, vs: unknown[]) { filters.push((r) => vs.includes(r[c])); return q },
      is(c: string, v: null) { filters.push((r) => (r[c] ?? null) === v); return q },
      not(c: string, opName: string, v: unknown) {
        if (opName === "is") filters.push((r) => (r[c] ?? null) !== v)
        else if (opName === "like") filters.push((r) => !String(r[c] ?? "").startsWith(String(v).replace(/%$/, "")))
        return q
      },
      gt(c: string, v: string) { filters.push((r) => r[c] != null && cmp(r[c], v) > 0); return q },
      lt(c: string, v: string) { filters.push((r) => r[c] != null && cmp(r[c], v) < 0); return q },
      lte(c: string, v: string) { filters.push((r) => r[c] != null && cmp(r[c], v) <= 0); return q },
      gte(c: string, v: string) { filters.push((r) => r[c] != null && cmp(r[c], v) >= 0); return q },
      order(col: string, o?: { ascending?: boolean }) { order = { col, asc: o?.ascending !== false }; return q },
      limit(n: number) { lim = n; return q },
      range(from: number, to: number) { lim = to - from + 1; return q },
      update(p: Row) { op = "update"; payload = p; return q },
      insert(p: Row | Row[]) { op = "insert"; payload = p; return q },
      upsert(p: Row, o?: { onConflict?: string; ignoreDuplicates?: boolean }) { op = "upsert"; payload = p; upsertOpts = o ?? {}; return q },
      maybeSingle() { single = true; return q },
      single() { single = true; return q },
      then(resolve: (v: unknown) => void, reject?: (e: unknown) => void) {
        try { resolve(run()) } catch (e) { reject?.(e) }
      },
    }
    function run() {
      const t = (tables[table] ??= [])
      if (op === "insert" || op === "upsert") {
        const rows = (Array.isArray(payload) ? payload : [payload]) as Row[]
        const out: Row[] = []
        for (const r of rows) {
          const keys = (upsertOpts.onConflict ?? (table === "campaign_settings" ? "key" : "")).split(",").filter(Boolean)
          const clash = keys.length ? t.find((x) => keys.every((k) => x[k] === r[k])) : undefined
          if (clash) {
            if (op === "upsert" && !upsertOpts.ignoreDuplicates) Object.assign(clash, r)
            continue
          }
          const row = { id: `id${++seq}`, created_at: new Date(Date.UTC(2027, 0, 1, 0, 0, seq)).toISOString(), ...r }
          t.push(row); out.push(row)
          writes.push({ table, op, value: row })
        }
        return { data: single ? out[0] ?? null : out, error: null }
      }
      let rows = t.filter((r) => filters.every((f) => f(r)))
      if (op === "update") {
        for (const r of rows) Object.assign(r, payload)
        if (rows.length) writes.push({ table, op, value: payload })
      }
      if (order) { const o = order as { col: string; asc: boolean }; rows = [...rows].sort((a, b) => cmp(a[o.col], b[o.col]) * (o.asc ? 1 : -1)) }
      if (lim !== null) rows = rows.slice(0, lim)
      if (head) return { data: null, count: rows.length, error: null }
      if (single) return { data: rows[0] ?? null, error: null }
      return { data: rows, error: null, ...(countWanted ? { count: rows.length } : {}) }
    }
    return q
  }
  return { sb: { from: (t: string) => query(t) } as unknown as SupabaseClient, tables, writes }
}

const card = (o: Row = {}): Row => ({
  id: "card-1", name: "Test Agent", category: "Agent", ladder: "C", tier: "C", status: "active",
  phone: "+14085550101", email: null, notes: "Met at an open house in 2026.", use_card_line: false, last_contacted_at: null, ...o,
})
const scheduled = (o: Row = {}): Row => ({
  id: "wt-1", relationship_id: "card-1", round: "2027-02", draft: "Hey, how is the spring going?", final_text: "Hey, how is the spring going?",
  status: "scheduled", route: "cell", history: [], send_at: "2027-02-10T18:00:00.000Z", sent_at: null, touch_id: null, error: null,
  created_at: "2027-02-09T00:00:00Z", updated_at: "2027-02-09T00:00:00Z", ...o,
})
const NOON = new Date("2027-02-10T20:00:00Z") // Wed Feb 10, 2027, noon Pacific

beforeEach(() => {
  h.send.mockReset().mockResolvedValue({ status: 200, body: { success: true } })
  h.log.mockReset().mockResolvedValue({ status: 200, body: { ok: true, logAppended: true }, touchId: "touch-9" })
  h.draft.mockReset().mockResolvedValue({ status: 200, body: { message: "Hey, how did the year end for you?", isFallback: false } })
  h.thread.mockReset().mockResolvedValue([])
  h.alert.mockReset().mockResolvedValue(1)
  h.dnc = { dnc: false, why: null }
})

describe("tick: the engine's sender", () => {
  it("dry run says what it would send and writes nothing", async () => {
    const db = fakeDb({ relationships: [card()], warm_texts: [scheduled()] })
    const out = await tick(db.sb, { now: NOON, dryRun: true })
    expect(out.wouldSend).toEqual([{ name: "Test Agent", route: "cell", text: "Hey, how is the spring going?" }])
    expect(h.send).not.toHaveBeenCalled()
    expect(db.writes).toEqual([])
  })
  it("sends one due text through the shared path with its route, logs it like the tab, marks it sent", async () => {
    const db = fakeDb({ relationships: [card()], warm_texts: [scheduled(), scheduled({ id: "wt-2", relationship_id: "card-1", send_at: "2027-02-10T19:00:00.000Z" })] })
    const out = await tick(db.sb, { now: NOON })
    expect(h.send).toHaveBeenCalledOnce()
    expect(h.send).toHaveBeenCalledWith({ id: "card-1", phone: "+14085550101", message: "Hey, how is the spring going?", route: "cell" })
    expect(h.log.mock.calls[0][0]).toMatchObject({ id: "card-1", action: "sent", message: "Hey, how is the spring going?", wasEdited: false, twilioNumber: null })
    expect(out.sent).toEqual([{ name: "Test Agent", route: "cell" }])
    const rows = db.tables.warm_texts
    expect(rows[0]).toMatchObject({ status: "sent", touch_id: "touch-9", error: null })
    expect(rows[1]).toMatchObject({ status: "scheduled", sent_at: null }) // at most one per tick
  })
  it("a business-card line send records the line on the touch", async () => {
    h.send.mockResolvedValue({ status: 200, body: { success: true, via: "+14084585442", sid: "SM1" } })
    const db = fakeDb({ relationships: [card()], warm_texts: [scheduled({ route: "card_line" })] })
    await tick(db.sb, { now: NOON })
    expect(h.send.mock.calls[0][0].route).toBe("card_line")
    expect(h.log.mock.calls[0][0].twilioNumber).toBe("+14084585442")
  })
  it("re-checks the card at send time: let go, not active, do-not-contact → skipped with the reason", async () => {
    for (const [patch, why] of [
      [{ ladder: "E" }, /let go/],
      [{ ladder: "A" }, /no longer on ladder C/],
      [{ status: "do_not_contact" }, /do-not-contact/],
    ] as const) {
      const db = fakeDb({ relationships: [card(patch)], warm_texts: [scheduled()] })
      const out = await tick(db.sb, { now: NOON })
      expect(h.send).not.toHaveBeenCalled()
      expect(out.skipped[0].why).toMatch(why)
      expect(db.tables.warm_texts[0].status).toBe("skipped")
    }
    h.dnc = { dnc: true, why: "on the suppression list" }
    const db = fakeDb({ relationships: [card()], warm_texts: [scheduled()] })
    const out = await tick(db.sb, { now: NOON })
    expect(out.skipped[0].why).toMatch(/suppression/)
    expect(h.send).not.toHaveBeenCalled()
  })
  it("a failed send is marked failed with the error and reported once for an alert", async () => {
    h.send.mockResolvedValue({ status: 503, body: { success: false, error: "sidecar unavailable" } })
    const db = fakeDb({ relationships: [card()], warm_texts: [scheduled()] })
    const out = await tick(db.sb, { now: NOON })
    expect(out.failed).toEqual([{ name: "Test Agent", error: "sidecar unavailable", alerted: false }])
    expect(db.tables.warm_texts[0]).toMatchObject({ status: "failed", error: "sidecar unavailable", sent_at: null })
    expect(h.log).not.toHaveBeenCalled()
    // Next tick: nothing to send, no second alert.
    const again = await tick(db.sb, { now: new Date(NOON.getTime() + 20 * 60_000) })
    expect(again.failed).toEqual([])
    expect(h.send).toHaveBeenCalledOnce()
  })
  it("a business-card line failure already alerted by that path is not alerted twice", async () => {
    h.send.mockResolvedValue({ status: 502, body: { success: false, error: "carrier said no" } })
    const db = fakeDb({ relationships: [card()], warm_texts: [scheduled({ route: "card_line" })] })
    const out = await tick(db.sb, { now: NOON })
    expect(out.failed[0].alerted).toBe(true)
  })
  it("nothing goes out at night or before its time", async () => {
    const db = fakeDb({ relationships: [card()], warm_texts: [scheduled()] })
    expect((await tick(db.sb, { now: new Date("2027-02-11T06:00:00Z") })).note).toBe("outside sending hours")
    const db2 = fakeDb({ relationships: [card()], warm_texts: [scheduled({ send_at: "2027-02-10T23:00:00.000Z" })] })
    expect((await tick(db2.sb, { now: NOON })).note).toBe("nothing due")
    expect(h.send).not.toHaveBeenCalled()
  })
  it("a claim that never finished is marked failed, never resent", async () => {
    const db = fakeDb({ relationships: [card()], warm_texts: [scheduled({ sent_at: "2027-02-10T19:00:00.000Z" })] })
    const out = await tick(db.sb, { now: NOON })
    expect(out.failed[0].error).toMatch(/interrupted/)
    expect(db.tables.warm_texts[0].status).toBe("failed")
    expect(h.send).not.toHaveBeenCalled()
  })
  it("on the 1st, reports the round-ready nudge when someone is due and no round exists", async () => {
    const first = new Date("2027-03-01T18:00:00Z")
    const db = fakeDb({ relationships: [card()], warm_texts: [], relationship_touches: [] })
    const out = await tick(db.sb, { now: first })
    expect(out.nudge).toMatchObject({ round: "2027-03", due: 1 })
    expect(out.nudge!.text).toContain("https://example.test/relationships?textround=1")
    const db2 = fakeDb({ relationships: [card()], warm_texts: [scheduled({ round: "2027-03", status: "draft", send_at: null })], relationship_touches: [] })
    expect((await tick(db2.sb, { now: first })).nudge).toBeNull()
    expect((await tick(db.sb, { now: NOON })).nudge).toBeNull()
  })
})

describe("build: this round's drafts", () => {
  const sentText = (id: string, round: string, sent_at: string): Row => ({
    id, relationship_id: "card-2", round, draft: "x", final_text: `an earlier text in ${round}`, status: "sent", route: "cell",
    history: [], send_at: sent_at, sent_at, touch_id: `t-${id}`, error: null, created_at: sent_at, updated_at: sent_at,
  })
  const tables = (): Tables => ({
    relationships: [
      card(),
      card({ id: "card-2", name: "Quiet Agent" }),
      card({ id: "card-3", name: "Email Agent", email: "a@example.com" }),
      card({ id: "card-4", name: "Recent Agent", last_contacted_at: "2027-01-20T00:00:00Z" }),
    ],
    warm_texts: [
      sentText("old-1", "2026-06", "2026-06-10T18:00:00Z"), sentText("old-2", "2026-10", "2026-10-10T18:00:00Z"),
      // card-4 had its warm text in December: not due again for 120 days.
      { ...sentText("old-3", "2026-12", "2026-12-20T18:00:00Z"), relationship_id: "card-4", touch_id: null },
    ],
    relationship_touches: [{ id: "t-old-1", replied_at: null, relationship_id: "card-2" }, { id: "t-old-2", replied_at: null, relationship_id: "card-2" }],
    campaign_settings: [],
  })

  it("drafts everyone due, lets go two-unanswered cards with one Telegram, and is idempotent", async () => {
    const db = fakeDb(tables())
    const first = await buildRound(db.sb, NOON)
    expect(first.drafted).toBe(1) // card-1 only: card-3 has email, card-4 had a warm text in December
    expect(first.letGo).toEqual(["Quiet Agent"])
    expect(db.tables.relationships.find((r) => r.id === "card-2")).toMatchObject({ ladder: "E", tier: "E" })
    expect(h.alert).toHaveBeenCalledOnce()
    expect(h.alert.mock.calls[0][1]).toBe("Let go after two unanswered texts: Quiet Agent. They are on ladder E now (no more texts).")
    const drafts = db.tables.warm_texts.filter((r) => r.round === "2027-02")
    expect(drafts).toHaveLength(1)
    // No history at all → the business-card line.
    expect(drafts[0]).toMatchObject({ relationship_id: "card-1", status: "draft", route: "card_line", draft: "Hey, how did the year end for you?" })
    // The drafter got the warm-text instructions on top of the tab's normal prompt.
    expect(h.draft.mock.calls[0][1]).toMatchObject({ alwaysUseModel: true })
    expect(h.draft.mock.calls[0][1].extraPrompt).toMatch(/WARM TEXT/)

    const second = await buildRound(db.sb, NOON)
    expect(second.drafted).toBe(0)
    expect(h.alert).toHaveBeenCalledOnce()
    expect(db.tables.warm_texts.filter((r) => r.round === "2027-02")).toHaveLength(1)
  })
  it("dry run writes the drafts but saves nothing, lets nobody go and sends no Telegram", async () => {
    const db = fakeDb(tables())
    const out = await buildRound(db.sb, NOON, { dryRun: true })
    expect(out.preview).toEqual([{ name: "Test Agent", route: "card_line", historyLines: 0, text: "Hey, how did the year end for you?", error: null }])
    expect(out.drafted).toBe(0)
    expect(db.writes).toEqual([])
    expect(h.alert).not.toHaveBeenCalled()
  })
  it("a draft with a phone number is retried, then thrown out", async () => {
    h.draft.mockResolvedValue({ status: 200, body: { message: "Call me at 408-555-0101", isFallback: false } })
    const db = fakeDb({ relationships: [card()], warm_texts: [], relationship_touches: [], campaign_settings: [] })
    await buildRound(db.sb, NOON)
    expect(h.draft).toHaveBeenCalledTimes(2)
    expect(db.tables.warm_texts[0]).toMatchObject({ draft: null })
    expect(String(db.tables.warm_texts[0].error)).toMatch(/phone number/)
  })
  it("the fixed fallback template is never used as a warm text", async () => {
    h.draft.mockResolvedValue({ status: 200, body: { message: "Hey Test, been a minute", isFallback: true } })
    const db = fakeDb({ relationships: [card()], warm_texts: [], relationship_touches: [], campaign_settings: [] })
    await buildRound(db.sb, NOON)
    expect(db.tables.warm_texts[0]).toMatchObject({ draft: null })
  })
  it("cell history → his cell", async () => {
    h.thread.mockResolvedValue([{ at: "2026-09-01T18:00:00Z", fromMe: true, text: "Good seeing you" }])
    const db = fakeDb({ relationships: [card()], warm_texts: [], relationship_touches: [], campaign_settings: [] })
    await buildRound(db.sb, NOON)
    expect(db.tables.warm_texts[0]).toMatchObject({ route: "cell" })
    expect((db.tables.warm_texts[0].history as unknown[]).length).toBe(1)
  })
})

describe("approve, edit, skip, release", () => {
  const draftRow = (o: Row = {}): Row => scheduled({ status: "draft", final_text: null, send_at: null, ...o })

  it("approve keeps his wording; skip and edit move only open rows", async () => {
    const db = fakeDb({ warm_texts: [draftRow()] })
    expect((await approveRow(db.sb, "wt-1", "My own words")).ok).toBe(true)
    expect(db.tables.warm_texts[0]).toMatchObject({ status: "approved", final_text: "My own words" })
    expect((await editRow(db.sb, "wt-1", "  Changed  ")).ok).toBe(true)
    expect(db.tables.warm_texts[0].final_text).toBe("Changed")
    expect((await editRow(db.sb, "wt-1", "   ")).ok).toBe(false)
    db.tables.warm_texts[0].status = "sent"
    expect((await skipRow(db.sb, "wt-1")).ok).toBe(false)
  })
  it("release schedules approved texts only, spread out, and sends nothing", async () => {
    const db = fakeDb({ warm_texts: [
      draftRow({ id: "a", status: "approved", final_text: "one" }),
      draftRow({ id: "b", status: "approved", final_text: "two", relationship_id: "card-2" }),
      draftRow({ id: "c", status: "draft", relationship_id: "card-3" }),
    ] })
    const out = await releaseRound(db.sb, { now: NOON, rand: () => 0.5 })
    expect(out.ok).toBe(true)
    if (!out.ok) return
    expect(out.scheduled).toBe(2)
    expect(out.days).toBe(1)
    const [a, b, c] = db.tables.warm_texts
    expect(a.status).toBe("scheduled")
    expect(b.status).toBe("scheduled")
    expect(c.status).toBe("draft")
    expect(Date.parse(String(a.send_at))).toBeGreaterThanOrEqual(NOON.getTime() + 20 * 60_000)
    expect(h.send).not.toHaveBeenCalled()
  })
  it("release with nothing approved says so", async () => {
    const db = fakeDb({ warm_texts: [draftRow()] })
    expect(await releaseRound(db.sb, { now: NOON })).toEqual({ ok: false, error: "Nothing is approved yet." })
  })
  it("release with a later start day: nothing is scheduled before it, and the reply says when the first one goes", async () => {
    const dec6 = new Date("2026-12-06T23:00:00Z") // Sun Dec 6, 2026, 3 PM Pacific
    const db = fakeDb({ warm_texts: [
      draftRow({ id: "a", round: "2026-12", status: "approved", final_text: "one" }),
      draftRow({ id: "b", round: "2026-12", status: "approved", final_text: "two", relationship_id: "card-2", route: "card_line" }),
    ] })
    const out = await releaseRound(db.sb, { now: dec6, rand: () => 0.5 }) // no day given → the first-round date
    expect(out.ok).toBe(true)
    if (!out.ok) return
    expect(out.startOn).toBe("2027-01-05")
    expect(out.firstSend).toContain("Jan 5, 2027")
    for (const r of db.tables.warm_texts) {
      expect(r.status).toBe("scheduled")
      expect(Date.parse(String(r.send_at))).toBeGreaterThanOrEqual(Date.parse("2027-01-05T17:30:00Z"))
      expect(Date.parse(String(r.send_at))).toBeLessThan(Date.parse("2027-01-06T08:00:00Z"))
    }
    expect(h.send).not.toHaveBeenCalled()
  })
  it("release refuses a start day that is not a day or has passed", async () => {
    const db = fakeDb({ warm_texts: [draftRow({ status: "approved", final_text: "one" })] })
    expect((await releaseRound(db.sb, { now: NOON, startOn: "soon" })).ok).toBe(false)
    expect((await releaseRound(db.sb, { now: NOON, startOn: "2027-02-09" })).ok).toBe(false)
    expect(db.tables.warm_texts[0].status).toBe("approved")
    expect((await releaseRound(db.sb, { now: NOON, startOn: "2027-02-10" })).ok).toBe(true)
  })
})

describe("first round, released in December for a January start", () => {
  const dec6 = new Date("2026-12-06T23:00:00Z")
  const jan2 = new Date("2027-01-02T20:00:00Z")
  const jan5 = new Date("2027-01-05T20:00:00Z") // noon Pacific
  const decRow = (o: Row = {}): Row => scheduled({ round: "2026-12", send_at: "2027-01-05T18:13:00.000Z", created_at: "2026-12-06T22:00:00Z", updated_at: "2026-12-06T23:00:00Z", ...o })

  it("someone contacted last week is still drafted in the first round, once", async () => {
    const db = fakeDb({ relationships: [card({ last_contacted_at: "2026-11-30T18:00:00Z" })], warm_texts: [], relationship_touches: [] })
    expect((await getRound(db.sb, dec6)).waitingToBuild).toBe(1)
    expect((await buildRound(db.sb, dec6)).drafted).toBe(1)
    expect((await buildRound(db.sb, dec6)).drafted).toBe(0)
    expect(db.tables.warm_texts).toHaveLength(1)
    expect(db.tables.warm_texts[0]).toMatchObject({ round: "2026-12", status: "draft" })
    const r = await getRound(db.sb, dec6)
    expect(r.waitingToBuild).toBe(0)
    expect(r.defaultStart).toBe("2027-01-05")
    expect(r.today).toBe("2026-12-06")
  })
  it("a skipped person does not come back while the round is open", async () => {
    const db = fakeDb({ relationships: [card(), card({ id: "card-2", name: "Second Agent", phone: "+14085550102" })], relationship_touches: [],
      warm_texts: [decRow({ status: "skipped", send_at: null }), decRow({ id: "wt-2", relationship_id: "card-2" })] })
    const r = await getRound(db.sb, jan2)
    expect(r.round).toBe("2026-12")
    expect(r.waitingToBuild).toBe(0)
    expect((await buildRound(db.sb, jan2)).drafted).toBe(0)
    expect(db.tables.warm_texts).toHaveLength(2)
  })
  it("in January the December round is still the one on the screen, with its send times", async () => {
    const db = fakeDb({ relationships: [card()], warm_texts: [decRow()], relationship_touches: [] })
    const r = await getRound(db.sb, jan2)
    expect(r.round).toBe("2026-12")
    expect(r.rows).toHaveLength(1)
    expect(r.rows[0].sendAtLabel).toContain("Jan 5, 2027")
    expect(r.firstSendLabel).toContain("Jan 5, 2027")
    expect(r.waitingToBuild).toBe(0)
  })
  it("the 1st-of-the-month nudge stays quiet while the released round is waiting", async () => {
    const db = fakeDb({ relationships: [card()], warm_texts: [decRow()], relationship_touches: [] })
    const out = await tick(db.sb, { now: new Date("2027-01-01T20:00:00Z") })
    expect(out.nudge).toBeNull()
    expect(h.send).not.toHaveBeenCalled() // its time has not come
    expect(db.tables.warm_texts[0].status).toBe("scheduled")
  })
  it("nothing sends before its time; on the day it sends", async () => {
    const db = fakeDb({ relationships: [card()], warm_texts: [decRow()], relationship_touches: [] })
    await tick(db.sb, { now: new Date("2027-01-04T20:00:00Z") })
    expect(h.send).not.toHaveBeenCalled()
    const out = await tick(db.sb, { now: jan5 })
    expect(out.sent).toEqual([{ name: "Test Agent", route: "cell" }])
  })
  it("in touch since Release (touch log) → held, not sent, back on the screen for him", async () => {
    const db = fakeDb({ relationships: [card()], warm_texts: [decRow()],
      relationship_touches: [{ id: "t1", relationship_id: "card-1", action: "inbound", occurred_at: "2026-12-20T18:00:00Z" }] })
    const dry = await tick(db.sb, { now: jan5, dryRun: true })
    expect(dry.held).toHaveLength(1)
    expect(db.writes).toEqual([])
    const out = await tick(db.sb, { now: jan5 })
    expect(h.send).not.toHaveBeenCalled()
    expect(out.held[0].name).toBe("Test Agent")
    expect(out.held[0].why).toContain("Dec 20, 2026")
    expect(out.failed).toEqual([])
    expect(db.tables.warm_texts[0]).toMatchObject({ status: "failed", send_at: null })
    // still on the screen, and he can approve it again
    expect((await getRound(db.sb, jan5)).round).toBe("2026-12")
    expect((await approveRow(db.sb, "wt-1")).ok).toBe(true)
  })
  it("in touch since Release (card's last contact, or a text in the thread) → held", async () => {
    const a = fakeDb({ relationships: [card({ last_contacted_at: "2026-12-15T18:00:00Z" })], warm_texts: [decRow()], relationship_touches: [] })
    expect((await tick(a.sb, { now: jan5 })).held).toHaveLength(1)
    h.thread.mockResolvedValue([{ at: "2026-12-30T18:00:00Z", fromMe: true, text: "Happy new year" }])
    const b = fakeDb({ relationships: [card()], warm_texts: [decRow()], relationship_touches: [] })
    expect((await tick(b.sb, { now: jan5 })).held).toHaveLength(1)
    expect(h.send).not.toHaveBeenCalled()
  })
  it("contact from before Release does not hold it, and a thread that can't be read does not block the send", async () => {
    h.thread.mockRejectedValue(new Error("mini offline"))
    const db = fakeDb({ relationships: [card({ last_contacted_at: "2026-11-30T18:00:00Z" })], warm_texts: [decRow()],
      relationship_touches: [{ id: "t1", relationship_id: "card-1", action: "sent", occurred_at: "2026-11-30T18:00:00Z" }] })
    const out = await tick(db.sb, { now: jan5 })
    expect(out.held).toEqual([])
    expect(out.sent).toHaveLength(1)
  })
})

describe("GET: the round", () => {
  it("shows the round with plain-word routes, counts, and the empty-state date", async () => {
    const db = fakeDb({
      relationships: [card({ last_contacted_at: "2027-01-05T18:00:00Z" })],
      warm_texts: [], relationship_touches: [],
    })
    const r = await getRound(db.sb, NOON)
    expect(r.rows).toEqual([])
    expect(r.waitingToBuild).toBe(1) // first round: never had a warm text
    expect(r.nextDue).toBeNull()
    const sentDb = fakeDb({
      relationships: [card()], relationship_touches: [],
      warm_texts: [scheduled({ round: "2026-12", status: "sent", sent_at: "2027-01-05T18:00:00Z" })],
    })
    const rs = await getRound(sentDb.sb, NOON)
    expect(rs.waitingToBuild).toBe(0)
    expect(rs.nextDue).toBe("May 5, 2027")
    const db2 = fakeDb({ relationships: [card()], warm_texts: [scheduled()], relationship_touches: [] })
    const r2 = await getRound(db2.sb, NOON)
    expect(r2.rows[0]).toMatchObject({ name: "Test Agent", routeLabel: "from your cell", status: "scheduled", lastContact: "never" })
    expect(r2.rows[0].sendAtLabel).toContain("2027")
    expect(r2.counts).toMatchObject({ due: 1, scheduled: 1 })
  })
})
