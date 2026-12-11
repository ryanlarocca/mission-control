import { describe, it, expect } from "vitest"
import {
  inWarmTextPool, isTextablePhone, warmTextDueAt, isWarmTextDue, lastWarmTextSentAt, roundKey, ptDay, ptParts, ptWallToUtc,
  chooseRoute, spreadSends, scheduleDays, wasAnswered, shouldLetGo, letGoMessage, breaksDraftRules, repeatsEarlier,
  warmTextPrompt, roundNudgeDue, roundNudgeText, roundCounts, inSendHours, formatPtDate,
  openingOf, activeRound, defaultStartDay, isDayString, startOfSendDay, contactSince, heldMessage, FIRST_ROUND_START,
  PER_DAY_PER_ROUTE, SEND_WINDOW, type PoolCard, type WarmTextLite,
} from "../lib/warmTexts"

const DAY = 86_400_000
const card = (o: Partial<PoolCard> = {}): PoolCard => ({
  id: "c1", name: "Test Agent", category: "Agent", ladder: "C", status: "active",
  phone: "+14085550101", email: null, use_card_line: false, last_contacted_at: null, ...o,
})
const sent = (iso: string, replied_at: string | null = null): WarmTextLite => ({ status: "sent", sent_at: iso, replied_at })

describe("warm texts: who is in the pool", () => {
  it("takes an active ladder-C agent with a textable phone and no email", () => {
    expect(inWarmTextPool(card())).toBe(true)
  })
  it("leaves out everyone else", () => {
    expect(inWarmTextPool(card({ category: "Vendor" }))).toBe(false)
    expect(inWarmTextPool(card({ ladder: "B" }))).toBe(false)
    expect(inWarmTextPool(card({ ladder: null }))).toBe(false)
    expect(inWarmTextPool(card({ status: "do_not_contact" }))).toBe(false)
    expect(inWarmTextPool(card({ email: "agent@example.com" }))).toBe(false)
    expect(inWarmTextPool(card({ phone: null }))).toBe(false)
    expect(inWarmTextPool(card({ phone: "555-0101" }))).toBe(false)
  })
  it("takes investors too (2026-12-10)", () => {
    expect(inWarmTextPool(card({ category: "Investor" }))).toBe(true)
    expect(inWarmTextPool(card({ category: "Investor", email: "inv@example.com" }))).toBe(false)
  })
  it("a bounced or bad email counts as no email: text them instead", () => {
    const dead = new Set(["gone@example.com"])
    expect(inWarmTextPool(card({ email: "Gone@Example.com " }), dead)).toBe(true)
    expect(inWarmTextPool(card({ email: "fine@example.com" }), dead)).toBe(false)
  })
  it("treats a blank email as no email and a legacy category label as its type", () => {
    expect(inWarmTextPool(card({ email: "  " }))).toBe(true)
    expect(inWarmTextPool(card({ category: "Property Manager" }))).toBe(false)
  })
  it("textable phone = 10 US digits, any format", () => {
    expect(isTextablePhone("(408) 555-0101")).toBe(true)
    expect(isTextablePhone("1-408-555-0101")).toBe(true)
    expect(isTextablePhone("4085550")).toBe(false)
    expect(isTextablePhone("0085550101")).toBe(false)
  })
})

describe("warm texts: who is due", () => {
  const now = new Date("2027-02-10T18:00:00Z")
  it("never contacted and never texted = due now", () => {
    expect(warmTextDueAt(card(), [])).toBeNull()
    expect(isWarmTextDue(card(), [], now)).toBe(true)
  })
  it("first round: never had a warm text = due now, whatever the last contact date", () => {
    const c = card({ last_contacted_at: new Date(now.getTime() - 5 * DAY).toISOString() })
    expect(warmTextDueAt(c, [])).toBeNull()
    expect(isWarmTextDue(c, [], now)).toBe(true)
    // drafts, skips and failed sends are not a warm text that went out
    expect(isWarmTextDue(c, [{ status: "skipped", sent_at: null }, { status: "failed", sent_at: "2027-01-01T00:00:00Z" }, { status: "scheduled", sent_at: null }], now)).toBe(true)
  })
  it("after a warm text has gone out: 120 days after it", () => {
    expect(isWarmTextDue(card(), [sent(new Date(now.getTime() - 119 * DAY).toISOString())], now)).toBe(false)
    expect(isWarmTextDue(card(), [sent(new Date(now.getTime() - 120 * DAY).toISOString())], now)).toBe(true)
  })
  it("the later of last contact and last warm text wins", () => {
    const c = card({ last_contacted_at: new Date(now.getTime() - 200 * DAY).toISOString() })
    const texts = [sent(new Date(now.getTime() - 30 * DAY).toISOString())]
    expect(isWarmTextDue(c, texts, now)).toBe(false)
    expect(warmTextDueAt(c, texts)!.getTime()).toBe(now.getTime() + 90 * DAY)
    const c2 = card({ last_contacted_at: new Date(now.getTime() - 10 * DAY).toISOString() })
    expect(isWarmTextDue(c2, [sent(new Date(now.getTime() - 300 * DAY).toISOString())], now)).toBe(false)
  })
  it("only sent warm texts count", () => {
    expect(lastWarmTextSentAt([{ status: "failed", sent_at: "2027-01-01T00:00:00Z" }, { status: "skipped", sent_at: null }])).toBeNull()
    expect(lastWarmTextSentAt([sent("2026-10-01T00:00:00Z"), sent("2026-06-01T00:00:00Z")])).toBe("2026-10-01T00:00:00Z")
  })
})

describe("warm texts: Pacific dates and the round key", () => {
  it("the round is the Pacific month", () => {
    expect(roundKey(new Date("2027-02-15T20:00:00Z"))).toBe("2027-02")
    // 11 PM Pacific on Jan 31 is already Feb 1 in UTC.
    expect(roundKey(new Date("2027-02-01T07:00:00Z"))).toBe("2027-01")
    expect(roundKey(new Date("2027-02-01T08:30:00Z"))).toBe("2027-02")
  })
  it("wall clock → instant, winter and summer", () => {
    expect(ptWallToUtc(2027, 1, 15, 9 * 60 + 30).toISOString()).toBe("2027-01-15T17:30:00.000Z")
    expect(ptWallToUtc(2027, 7, 15, 9 * 60 + 30).toISOString()).toBe("2027-07-15T16:30:00.000Z")
    expect(ptDay(new Date("2027-01-15T07:59:00Z"))).toBe("2027-01-14")
  })
  it("dates show the year", () => {
    expect(formatPtDate("2027-02-03T20:00:00Z")).toBe("Feb 3, 2027")
  })
})

describe("warm texts: the working round", () => {
  const jan2 = new Date("2027-01-02T20:00:00Z")
  it("this month's round when nothing is open", () => {
    expect(activeRound(jan2, [])).toBe("2027-01")
  })
  it("a round released in December to start in January stays the working round while it has open texts", () => {
    expect(activeRound(jan2, ["2026-12"])).toBe("2026-12")
    expect(activeRound(new Date("2027-01-20T20:00:00Z"), ["2026-12", "2027-01"])).toBe("2027-01")
  })
  it("a forgotten round from months ago, a future round or junk does not hold the screen", () => {
    expect(activeRound(new Date("2027-04-10T20:00:00Z"), ["2026-12"])).toBe("2027-04")
    expect(activeRound(jan2, ["2027-03", "nope"])).toBe("2027-01")
  })
})

describe("warm texts: the day sending starts", () => {
  it("defaults to the first-round date until it has passed, then today", () => {
    expect(FIRST_ROUND_START).toBe("2027-01-05")
    expect(defaultStartDay(new Date("2026-12-06T22:00:00Z"))).toBe("2027-01-05")
    expect(defaultStartDay(new Date("2027-01-05T20:00:00Z"))).toBe("2027-01-05")
    expect(defaultStartDay(new Date("2027-05-03T20:00:00Z"))).toBe("2027-05-03")
  })
  it("only real calendar days", () => {
    expect(isDayString("2027-01-05")).toBe(true)
    for (const bad of ["2027-02-30", "2027-1-5", "Jan 5", "", null, 5]) expect(isDayString(bad)).toBe(false)
  })
  it("the day opens at 9:30 AM Pacific", () => {
    expect(startOfSendDay("2027-01-05").toISOString()).toBe("2027-01-05T17:30:00.000Z")
    expect(startOfSendDay("2027-07-06").toISOString()).toBe("2027-07-06T16:30:00.000Z")
  })
  it("released in December with a January start: nothing before Jan 5, then 3 a day per number", () => {
    const release = new Date("2026-12-06T23:00:00Z") // Sun Dec 6, 2026, 3 PM Pacific
    const items = [...Array.from({ length: 10 }, (_, i) => ({ id: `c${i}`, route: "cell" as const })), { id: "b0", route: "card_line" as const }]
    const out = spreadSends(items, release, { rand: () => 0.5, notBefore: startOfSendDay("2027-01-05") })
    expect(out).toHaveLength(11)
    const days = out.map((s) => ptDay(new Date(s.sendAt)))
    expect(days.slice().sort()[0]).toBe("2027-01-05")
    expect(Array.from(new Set(days)).sort()).toEqual(["2027-01-05", "2027-01-06", "2027-01-07", "2027-01-08"])
    for (const s of out) {
      const m = ptParts(new Date(s.sendAt)).minute
      expect(m).toBeGreaterThanOrEqual(SEND_WINDOW.start)
      expect(m).toBeLessThan(SEND_WINDOW.end)
    }
    const perDay = new Map<string, number>()
    for (const s of out) { const k = `${ptDay(new Date(s.sendAt))}|${s.route}`; perDay.set(k, (perDay.get(k) ?? 0) + 1) }
    perDay.forEach((v) => expect(v).toBeLessThanOrEqual(PER_DAY_PER_ROUTE))
  })
  it("a start day of today still waits 20 minutes; a start day in the past changes nothing", () => {
    const release = new Date("2027-01-08T18:00:00Z") // 10:00 AM Pacific
    for (const day of ["2027-01-08", "2027-01-02"]) {
      const out = spreadSends([{ id: "a", route: "cell" }], release, { rand: () => 0, notBefore: startOfSendDay(day) })
      expect(ptDay(new Date(out[0].sendAt))).toBe("2027-01-08")
      expect(Date.parse(out[0].sendAt)).toBeGreaterThanOrEqual(release.getTime() + 20 * 60_000)
    }
  })
})

describe("warm texts: in touch since it was released", () => {
  const released = "2026-12-06T23:00:00Z"
  it("no contact after release → null", () => {
    expect(contactSince(released, ["2026-11-01T00:00:00Z", null, undefined, "junk", released])).toBeNull()
    expect(contactSince(null, ["2027-01-01T00:00:00Z"])).toBeNull()
  })
  it("any contact after release → the latest one, and the message shows the date with the year", () => {
    const at = contactSince(released, ["2026-12-20T18:00:00Z", "2026-12-28T18:00:00Z", "2026-10-01T00:00:00Z"])
    expect(at).toBe("2026-12-28T18:00:00Z")
    expect(heldMessage(at as string)).toContain("Dec 28, 2026")
  })
})

describe("warm texts: which number it goes from", () => {
  const cellMsg = { at: "2026-05-01T18:00:00Z" }
  const bizMsg = { at: "2026-06-01T18:00:00Z", via: "+14085550000" }
  it("Card # on → business-card line", () => {
    expect(chooseRoute({ useCardLine: true, thread: [cellMsg] })).toBe("card_line")
  })
  it("latest text on a business line → business-card line", () => {
    expect(chooseRoute({ thread: [cellMsg, bizMsg] })).toBe("card_line")
  })
  it("latest text on his cell → cell", () => {
    expect(chooseRoute({ thread: [bizMsg, { at: "2026-07-01T18:00:00Z" }] })).toBe("cell")
  })
  it("the thread order given doesn't matter", () => {
    expect(chooseRoute({ thread: [{ at: "2026-07-01T18:00:00Z" }, bizMsg] })).toBe("cell")
  })
  it("no thread but cell texts in the log → cell", () => {
    expect(chooseRoute({ thread: [], cellTouches: 2 })).toBe("cell")
  })
  it("no history at all → business-card line, never his cell", () => {
    expect(chooseRoute({ thread: [] })).toBe("card_line")
    expect(chooseRoute({ thread: [], cellTouches: 0 })).toBe("card_line")
  })
})

describe("warm texts: spreading the sends", () => {
  const seq = (vals: number[]) => { let i = 0; return () => vals[i++ % vals.length] }
  const items = (n: number, route: "cell" | "card_line", p = route) => Array.from({ length: n }, (_, i) => ({ id: `${p}${i}`, route }))
  const minuteOf = (iso: string) => ptParts(new Date(iso)).minute

  it("at most 3 a day per number, every day including weekends, inside 9:30–4:30 Pacific, uneven minutes", () => {
    const release = new Date("2027-01-08T17:00:00Z") // Fri Jan 8, 9:00 AM Pacific
    const out = spreadSends([...items(7, "cell"), ...items(4, "card_line")], release, { rand: seq([0.1, 0.5, 0.9, 0.0, 0.99]) })
    expect(out).toHaveLength(11)
    const perDay = new Map<string, number>()
    for (const s of out) {
      const k = `${ptDay(new Date(s.sendAt))}|${s.route}`
      perDay.set(k, (perDay.get(k) ?? 0) + 1)
      const m = minuteOf(s.sendAt)
      expect(m).toBeGreaterThanOrEqual(SEND_WINDOW.start)
      expect(m).toBeLessThan(SEND_WINDOW.end)
      expect(m % 5).not.toBe(0)
    }
    perDay.forEach((v) => expect(v).toBeLessThanOrEqual(PER_DAY_PER_ROUTE))
    // 7 on the cell = Fri, Sat, Sun (weekend days are send days).
    const cellDays = out.filter((s) => s.route === "cell").map((s) => ptDay(new Date(s.sendAt))).filter((d, i, a) => a.indexOf(d) === i)
    expect(cellDays).toEqual(["2027-01-08", "2027-01-09", "2027-01-10"])
    expect(scheduleDays(out)).toBe(3)
  })
  it("the first send is no sooner than 20 minutes after release", () => {
    const release = new Date("2027-01-08T18:00:00Z") // 10:00 AM Pacific
    const out = spreadSends(items(3, "cell"), release, { rand: () => 0 })
    for (const s of out) expect(Date.parse(s.sendAt)).toBeGreaterThanOrEqual(release.getTime() + 20 * 60_000)
  })
  it("a release late in the day starts the next morning", () => {
    const release = new Date("2027-01-09T00:10:00Z") // Fri 4:10 PM Pacific
    const out = spreadSends(items(2, "card_line"), release, { rand: () => 0.5 })
    expect(out.map((s) => ptDay(new Date(s.sendAt)))).toEqual(["2027-01-09", "2027-01-09"])
  })
  it("a release at night starts the next morning", () => {
    const release = new Date("2027-01-09T06:00:00Z") // Fri 10 PM Pacific
    const out = spreadSends(items(1, "cell"), release, { rand: () => 0 })
    expect(ptDay(new Date(out[0].sendAt))).toBe("2027-01-09")
    expect(minuteOf(out[0].sendAt)).toBeGreaterThanOrEqual(SEND_WINDOW.start)
  })
  it("keeps the order within a number and spreads the day's sends apart", () => {
    const out = spreadSends(items(3, "cell"), new Date("2027-01-08T16:00:00Z"), { rand: () => 0.5 })
    const times = out.map((s) => Date.parse(s.sendAt))
    expect(out.map((s) => s.id)).toEqual(["cell0", "cell1", "cell2"])
    expect(times[1] - times[0]).toBeGreaterThanOrEqual(60 * 60_000)
    expect(times[2] - times[1]).toBeGreaterThanOrEqual(60 * 60_000)
  })
  it("texts already scheduled count against the day", () => {
    const release = new Date("2027-01-08T16:00:00Z")
    const taken = [
      { route: "cell" as const, sendAt: "2027-01-08T19:07:00Z" },
      { route: "cell" as const, sendAt: "2027-01-08T21:13:00Z" },
    ]
    const out = spreadSends(items(3, "cell"), release, { taken, rand: () => 0.3 })
    const days = out.map((s) => ptDay(new Date(s.sendAt)))
    expect(days).toEqual(["2027-01-08", "2027-01-09", "2027-01-09"])
  })
  it("nothing approved → nothing scheduled", () => {
    expect(spreadSends([], new Date())).toEqual([])
    expect(scheduleDays([])).toBe(0)
  })
})

describe("warm texts: short rope", () => {
  const now = new Date("2027-06-01T18:00:00Z")
  const ago = (d: number) => new Date(now.getTime() - d * DAY).toISOString()
  it("two unanswered texts, both 21+ days old → let go", () => {
    expect(shouldLetGo([sent(ago(150)), sent(ago(30))], [], now)).toBe(true)
  })
  it("one text is not enough", () => {
    expect(shouldLetGo([sent(ago(150))], [], now)).toBe(false)
  })
  it("the newest text must be at least 21 days old", () => {
    expect(shouldLetGo([sent(ago(150)), sent(ago(20))], [], now)).toBe(false)
  })
  it("a reply on either text saves them", () => {
    expect(shouldLetGo([sent(ago(150), ago(149)), sent(ago(30))], [], now)).toBe(false)
    expect(shouldLetGo([sent(ago(150)), sent(ago(30), ago(28))], [], now)).toBe(false)
  })
  it("an inbound text after a warm text counts as an answer", () => {
    expect(shouldLetGo([sent(ago(150)), sent(ago(30))], [ago(25)], now)).toBe(false)
    expect(shouldLetGo([sent(ago(150)), sent(ago(30))], [ago(200)], now)).toBe(true)
    expect(wasAnswered(sent(ago(30)), [ago(31)])).toBe(false)
  })
  it("only the last two count; failed or skipped rows are ignored", () => {
    const texts = [sent(ago(400), ago(399)), sent(ago(150)), { status: "failed", sent_at: null }, sent(ago(30))]
    expect(shouldLetGo(texts, [], now)).toBe(true)
  })
  it("one Telegram message names everyone", () => {
    expect(letGoMessage(["Agent One", "Agent Two"])).toBe("Let go after two unanswered texts: Agent One, Agent Two. They are on ladder E now (no more texts).")
    expect(letGoMessage([])).toBeNull()
  })
})

describe("warm texts: draft checks", () => {
  it("throws out phone numbers and links", () => {
    expect(breaksDraftRules("Call me at 408-555-0101")).toMatch(/phone/)
    expect(breaksDraftRules("Text me (408) 555 0101")).toMatch(/phone/)
    expect(breaksDraftRules("see www.example.com")).toMatch(/link/)
    expect(breaksDraftRules("Hey, how was the summer? Anything new on your end?")).toBeNull()
  })
  it("flags a draft that repeats an earlier text", () => {
    const earlier = ["Hey Sam, been a minute. Looking for a project right now, let me know if you come across anything."]
    expect(repeatsEarlier("Hey Sam, been a minute. Looking for a project right now, let me know if you come across anything!", earlier)).toBe(true)
    expect(repeatsEarlier("Sam, how did the open house go in March 2027? Hope the spring market is treating you well.", earlier)).toBe(false)
    expect(repeatsEarlier("Hi", earlier)).toBe(false)
  })
  it("the prompt lists earlier texts and his note", () => {
    const p = warmTextPrompt({ earlierTexts: ["first text", "second text"], note: "mention the duplex" })
    expect(p).toContain('- "first text"')
    expect(p).toContain("HIS NOTE")
    expect(p).toContain("mention the duplex")
    expect(p).toMatch(/phone number/)
    expect(warmTextPrompt({ earlierTexts: [] })).not.toContain("already sent")
  })
})

describe("warm texts: a round's texts don't all open the same", () => {
  it("the opening is the first sentence without the name", () => {
    expect(openingOf("Hey Bob, how's everything going? Still looking for a project.")).toBe("how's everything going?")
    expect(openingOf("Curious if those homes moved.  More here.")).toBe("Curious if those homes moved.")
    expect(openingOf("")).toBe("")
  })
  it("the prompt lists how the round's other texts open and bans made-up news", () => {
    const p = warmTextPrompt({ earlierTexts: [], roundOpenings: ["how's everything going?", " "] })
    expect(p).toContain('- "how\'s everything going?"')
    expect(p).toMatch(/open differently/)
    expect(p).toMatch(/Do NOT state news about his own projects/)
    expect(warmTextPrompt({ earlierTexts: [] })).not.toMatch(/open differently/)
  })
})

describe("warm texts: nudge, counts, sending hours", () => {
  it("nudges on the 1st (Pacific) when someone is due and no round exists", () => {
    const first = new Date("2027-02-01T18:00:00Z")
    expect(roundNudgeDue({ now: first, dueCount: 3, roundExists: false })).toBe(true)
    expect(roundNudgeDue({ now: first, dueCount: 0, roundExists: false })).toBe(false)
    expect(roundNudgeDue({ now: first, dueCount: 3, roundExists: true })).toBe(false)
    expect(roundNudgeDue({ now: new Date("2027-02-02T18:00:00Z"), dueCount: 3, roundExists: false })).toBe(false)
    // Jan 31, 11 PM Pacific is Feb 1 in UTC, not the 1st in Pacific.
    expect(roundNudgeDue({ now: new Date("2027-02-01T07:00:00Z"), dueCount: 3, roundExists: false })).toBe(false)
    expect(roundNudgeText(1, "https://x.test")).toContain("1 person is due")
    expect(roundNudgeText(4, "https://x.test")).toContain("4 people are due")
  })
  it("counts by status", () => {
    const c = roundCounts([{ status: "draft" }, { status: "approved" }, { status: "approved" }, { status: "skipped" }, { status: "sent" }])
    expect(c).toEqual({ due: 5, approved: 2, skipped: 1, scheduled: 0, sent: 1, failed: 0 })
  })
  it("sends only in daytime hours", () => {
    expect(inSendHours(new Date("2027-01-08T17:29:00Z"))).toBe(false) // 9:29 AM
    expect(inSendHours(new Date("2027-01-08T17:30:00Z"))).toBe(true) // 9:30 AM
    expect(inSendHours(new Date("2027-01-09T00:59:00Z"))).toBe(true) // 4:59 PM
    expect(inSendHours(new Date("2027-01-09T01:00:00Z"))).toBe(false) // 5:00 PM
  })
})
