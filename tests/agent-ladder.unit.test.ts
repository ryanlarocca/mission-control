import { describe, it, expect } from "vitest"
import { ladderButtons, parseLadderCallback, isLadder, LADDER_CADENCE_DAYS, QUEUE_LADDERS } from "@/lib/agentLadder"
import { autoTrackLine } from "@/lib/dealAutoTrack"

describe("agent ladder", () => {
  const id = "0f8fad5b-d9cb-469f-a165-70867728950e"
  it("buttons round-trip through Telegram's callback data and fit its 64-byte limit", () => {
    const row = ladderButtons(id, "C")
    expect(row.map((b) => b.text)).toEqual(["A", "B", "● C warm", "Let go"])
    for (const b of row) expect(Buffer.byteLength(b.data)).toBeLessThanOrEqual(64)
    expect(parseLadderCallback(row[3].data)).toEqual({ ladder: "E", id })
    expect(parseLadderCallback(row[0].data)).toEqual({ ladder: "A", id })
  })
  it("rejects anything that is not a ladder button", () => {
    expect(parseLadderCallback("lad:Z:" + id)).toBeNull()
    expect(parseLadderCallback("lad:A:not-a-uuid")).toBeNull()
    expect(parseLadderCallback("dt:s:" + id)).toBeNull()
    expect(parseLadderCallback(null)).toBeNull()
  })
  it("only A and B are queue rungs, at 30 and 60 days", () => {
    expect([...QUEUE_LADDERS]).toEqual(["A", "B"])
    expect(LADDER_CADENCE_DAYS).toEqual({ A: 30, B: 60 })
    expect(isLadder("E")).toBe(true)
    expect(isLadder("F")).toBe(false)
  })
  it("the tracker line on an alert says what happened, and nothing for a teaser", () => {
    expect(autoTrackLine({ status: "exists", dealId: "x", address: "1 Main St" })).toMatch(/Already on the deal tracker/)
    expect(autoTrackLine({ status: "skipped", reason: "no street address" })).toBe("")
  })
})

import { cadenceDaysFor } from "@/lib/relationships"
describe("daily queue cadence", () => {
  it("agents queue only on A (30 days) and B (60 days)", () => {
    expect(cadenceDaysFor("Agent", "A")).toBe(30)
    expect(cadenceDaysFor("Agent", "B")).toBe(60)
    for (const t of ["C", "D", "E", null]) expect(cadenceDaysFor("Agent", t)).toBeNull()
  })
  it("every other contact type keeps its tier cadence", () => {
    expect(cadenceDaysFor("Vendor", "B")).toBe(45)
    expect(cadenceDaysFor("Personal", "C")).toBe(60)
    expect(cadenceDaysFor("Investor", null)).toBe(60)
    expect(cadenceDaysFor("Personal", "E")).toBeNull()
  })
  it("a sorted investor follows the ladder; one not sorted yet keeps the tier cadence", () => {
    expect(cadenceDaysFor("Investor", "A", "A")).toBe(30)
    expect(cadenceDaysFor("Investor", "B", "B")).toBe(60)
    for (const l of ["C", "D", "E"]) expect(cadenceDaysFor("Investor", l, l)).toBeNull()
    expect(cadenceDaysFor("Investor", "C", null)).toBe(60)
    expect(cadenceDaysFor("Investor", "B")).toBe(45)
    expect(cadenceDaysFor("Vendor", "C", "C")).toBe(60)
  })
})
