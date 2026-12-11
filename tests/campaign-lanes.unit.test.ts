import { describe, it, expect } from "vitest"
import { laneOfCard, buildLaneIndex, laneOf, last10, isInvestorCard } from "../scripts/campaign-lanes.mjs"
import { renderTouch } from "../scripts/campaign-touches.mjs"

const card = (o: Record<string, unknown>) => ({ id: "r" + Math.random(), status: "active", ladder: null, email: null, phone: null, alt_phones: [], ...o })

describe("campaign lanes: the card decides", () => {
  it("maps every ladder rung", () => {
    expect(laneOfCard(null).lane).toBe("cold")
    expect(laneOfCard(card({ ladder: "D" })).lane).toBe("cold")
    expect(laneOfCard(card({ ladder: "C" })).lane).toBe("warm")
    expect(laneOfCard(card({ ladder: "A" })).lane).toBe("none")
    expect(laneOfCard(card({ ladder: "B" })).lane).toBe("none")
    expect(laneOfCard(card({ ladder: "E" })).lane).toBe("none")
    expect(laneOfCard(card({ ladder: null })).lane).toBe("none")
  })
  it("the cold email goes to agents and investors on D (2026-12-10), no other type", () => {
    expect(laneOfCard(card({ ladder: "D", category: "Agent" })).lane).toBe("cold")
    expect(laneOfCard(card({ ladder: "D", category: "Investor" })).lane).toBe("cold")
    expect(laneOfCard(card({ ladder: "D", category: "Vendor" })).lane).toBe("none")
    expect(laneOfCard(card({ ladder: "C", category: "Investor" })).lane).toBe("warm")
  })
  it("investors get their own wording of emails #1 and #2, and nothing after", () => {
    const one = renderTouch(1, { first_name: "Nitin" }, new Map(), { investor: true })
    expect(one?.body).toContain("Hi Nitin,")
    expect(one?.body).not.toMatch(/listing|directly from agents/i)
    const two = renderTouch(2, { first_name: "Nitin" }, new Map(), { investor: true })
    expect(two?.body).not.toMatch(/listing|both sides/i)
    expect(renderTouch(3, { first_name: "Nitin" }, new Map(), { investor: true })).toBeNull()
    expect(isInvestorCard(card({ category: "Investor" }))).toBe(true)
    expect(isInvestorCard(card({ category: "Agent" }))).toBe(false)
  })
  it("do-not-contact beats any ladder letter", () => {
    expect(laneOfCard(card({ ladder: "D", status: "do_not_contact" }))).toEqual({ lane: "none", why: "do not contact" })
  })
  it("matches by link, by email (any case, alternates) and by phone (any format)", () => {
    const dnc = card({ id: "dnc", status: "do_not_contact", email: "Gone@Example.com", phone: "+1 (408) 555-0101" })
    const warm = card({ id: "warm", ladder: "C", email: "warm@example.com", alt_phones: ["408.555.0202"] })
    const idx = buildLaneIndex([dnc, warm])
    expect(laneOf({ email: "gone@example.com" }, idx).lane).toBe("none")
    expect(laneOf({ email: "x@y.com", alt_emails: ["GONE@example.com"] }, idx).lane).toBe("none")
    expect(laneOf({ email: "x@y.com", phone: "4085550101" }, idx).lane).toBe("none")
    expect(laneOf({ email: "x@y.com", phone: "14085550202" }, idx).lane).toBe("warm")
    expect(laneOf({ email: "x@y.com", relationship_id: "warm" }, idx).lane).toBe("warm")
    expect(laneOf({ email: "stranger@example.com", phone: "4085559999" }, idx)).toMatchObject({ lane: "cold", why: "no card" })
  })
  it("the most restrictive card wins when routes disagree", () => {
    const cold = card({ id: "cold", ladder: "D", email: "a@example.com" })
    const dnc = card({ id: "dnc", status: "do_not_contact", phone: "4085550303" })
    const idx = buildLaneIndex([cold, dnc])
    expect(laneOf({ relationship_id: "cold", email: "a@example.com", phone: "408-555-0303" }, idx).lane).toBe("none")
  })
  it("two cards on one email: the blocked one wins", () => {
    const idx = buildLaneIndex([card({ ladder: "D", email: "same@example.com" }), card({ ladder: "E", email: "same@example.com" })])
    expect(laneOf({ email: "same@example.com" }, idx).lane).toBe("none")
  })
  it("ignores short or empty phones", () => {
    expect(last10("555-0101")).toBe("")
    const idx = buildLaneIndex([card({ status: "do_not_contact", phone: "" })])
    expect(laneOf({ email: "x@y.com", phone: "" }, idx).lane).toBe("cold")
  })
})
