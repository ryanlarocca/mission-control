import { describe, it, expect } from "vitest"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { DealTrackerView, DealForm, type Deal, type DealsResponse } from "@/components/widgets/DealTracker"

const base: Deal = {
  id: "d1", address: "12 Oak St", relationship_id: "r1", relationship_name: "Pat Agent",
  contact_name: "Pat Agent", channel: "cell", ask_price: 725000, my_price: 650000, price_note: null,
  state: "their_move", clock_at: "2026-11-23T18:00:00Z", last_msg_at: "2026-11-23T18:00:00Z",
  last_msg_from: "ryan", last_msg_text: "Would $650k non-contingent work?", nudge_draft: "Any update on 12 Oak St?",
  paused_until: null, notes: null, days: 7,
}
const data: DealsResponse = {
  yourMove: [{ ...base, id: "d2", address: "9 Elm Ave", state: "your_move", last_msg_from: "them", days: 2, relationship_id: null }],
  theirMove: [base],
  paused: [{ ...base, id: "d3", address: "Reed St portfolio", state: "paused", paused_until: "2026-12-30", channel: "email" }],
  recentClosed: [{ ...base, id: "d4", address: "3 Pine Rd", state: "passed" }],
}
const view = (extra = {}) =>
  renderToStaticMarkup(createElement(DealTrackerView, { data, open: true, updatedAt: "10:45 AM", error: null, ...extra }))

describe("DealTrackerView", () => {
  it("renders the three groups in order with counts", () => {
    const h = view()
    expect(h.indexOf("Your move")).toBeLessThan(h.indexOf("Their move"))
    expect(h.indexOf("Their move")).toBeLessThan(h.indexOf("Paused"))
    expect(h).toContain("9 Elm Ave")
    expect(h).toContain("12 Oak St")
    expect(h).toContain("Reed St portfolio")
    expect(h).toContain("updated 10:45 AM · 3 deals")
  })
  it("shows chips, prices, and dated last message", () => {
    const h = view()
    expect(h).toContain("Day 7")
    expect(h).toContain("they wrote 2 days ago")
    expect(h).toContain("back Dec 30, 2026")
    expect(h).toContain("you $650k · ask $725k")
    expect(h).toContain("you, Nov 23, 2026")
    expect(h).toContain("Recently closed")
    expect(h).toContain("3 Pine Rd")
  })
  it("links the name only when a card exists", () => {
    const h = view({ onOpenPerson: () => {} })
    expect((h.match(/underline-offset-2/g) ?? []).length).toBe(2) // d1 + d3 have relationship_id
  })
  it("offers Send nudge now only on their-move rows with a draft", () => {
    const h = view({ menuFor: "d1" })
    expect(h).toContain("Send nudge now")
    expect(view({ menuFor: "d2" })).not.toContain("Send nudge now")
    expect(view({ menuFor: "d1", data: { ...data, theirMove: [{ ...base, nudge_draft: null }] } })).not.toContain("Send nudge now")
  })
  it("shows the HTTP status and a retry link on failure", () => {
    const h = view({ error: "HTTP 500", updatedAt: null })
    expect(h).toContain("HTTP 500")
    expect(h).toContain("retry")
  })
})

describe("DealForm", () => {
  it("shows the passed-before warning with year and price", () => {
    const form = { address: "12 Oak St", relationship_id: null, who: "Pat Agent", phone: "", email: "", channel: "cell" as const, ask: "", mine: "", note: "", move: "their_move" as const }
    const h = renderToStaticMarkup(createElement(DealForm, {
      form, onChange() {}, onSubmit() {}, onCancel() {}, busy: false, error: null, hits: [], onSearch() {},
      passedBefore: [{ passed_at: "2026-09-04T17:00:00Z", passed_price: 600000, contact_name: "Pat Agent" }],
    }))
    expect(h).toContain("You passed on this Sep 4, 2026 at $600k (from Pat Agent)")
  })
})
