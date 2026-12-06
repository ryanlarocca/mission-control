import { describe, it, expect } from "vitest"
import { roundCounts, roundAlerts, withRoundAlerts } from "../scripts/campaign-rounds.mjs"

const keys = (c: unknown, s?: unknown) => roundAlerts(c, s).map((a: { key: string }) => a.key)

describe("cold email rounds", () => {
  it("counts the list by where each person stands", () => {
    expect(roundCounts([0, 0, 1, 2, 5, null])).toEqual({ waitingFirst: 3, between: 1, finished: 2, total: 6 })
  })
  it("says nothing while email #1 is still going out, or on an empty list", () => {
    expect(keys(roundCounts([0, 1, 1, 2]))).toEqual([])
    expect(keys(roundCounts([]))).toEqual([])
  })
  it("fires 'email #2 starts' once nobody is waiting for #1", () => {
    expect(keys(roundCounts([1, 1, 1, 1]))).toEqual(["t2_started"])
  })
  it("fires three-quarters at 75% and done at 100%, each once", () => {
    const state = withRoundAlerts({ number: 1 }, ["t2_started"], "2026-12-06")
    expect(keys(roundCounts([1, 1, 2, 2]), state)).toEqual([])
    expect(keys(roundCounts([1, 2, 2, 2]), state)).toEqual(["three_quarters"])
    const s2 = withRoundAlerts(state, ["three_quarters"], "2026-12-07")
    expect(keys(roundCounts([1, 2, 2, 2]), s2)).toEqual([])
    expect(keys(roundCounts([2, 2, 2, 2]), s2)).toEqual(["done"])
    expect(keys(roundCounts([2, 2, 2, 2]), withRoundAlerts(s2, ["done"], "2026-12-08"))).toEqual([])
  })
  it("a new lead joining mid-round pauses the alerts until they have had #1", () => {
    const state = withRoundAlerts({ number: 1 }, ["t2_started"], "2026-12-06")
    expect(keys(roundCounts([0, 2, 2, 2]), state)).toEqual([])
  })
  it("a skipped engine day still reports everything that is due", () => {
    expect(keys(roundCounts([2, 2, 2, 2]))).toEqual(["done"])
  })
})
