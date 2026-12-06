import { describe, it, expect } from "vitest"
// The engine's per-sender ramp/health logic is plain ESM; vitest loads it
// directly. tsc infers types from its JSDoc defaults (e.g. `hours = null`)
// that are narrower than the runtime contract, so loosen them here.
import * as sendersModule from "../scripts/campaign-senders.mjs"
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const { evaluateSenderDay, canaryGate, isSenderPaused, withPause, withResume, withCanaryVerdict, freshState, DEFAULT_GATES } = sendersModule as unknown as Record<string, any>

const buys = { email: "ryan@lrghomesbuys.com", label: "buys", role: "workhorse", ramp: [5, 10, 20, 35, 50, 75, 100], ceiling: 100 }
const gates = { ...DEFAULT_GATES }
const greenDay = (sent: number) => ({ sent, failed: 0, bounces: 0, replies: 1, unsubs: 0, autoReplies: 0 })

describe("per-sender pause (item 3)", () => {
  it("an engine pause expires on its own; a manual pause does not", () => {
    const engine = withPause(freshState(), { reason: "bounce", by: "engine", hours: 48 })
    expect(isSenderPaused(engine)).toBe(true)
    expect(isSenderPaused(engine, Date.now() + 49 * 3_600_000)).toBe(false)
    const manual = withPause(freshState(), { reason: "manual", by: "ryan", hours: null })
    expect(isSenderPaused(manual, Date.now() + 365 * 86_400_000)).toBe(true)
    const resumed = withResume(manual, { by: "ryan" })
    expect(isSenderPaused(resumed)).toBe(false)
    expect(resumed.paused_reason).toBeNull()
  })

  it("a red bounce day (breaker ≥ 5% at ≥ 10 sent) recommends an auto-pause and drops a rung; a pause alone only holds", () => {
    const st = { ...freshState(), step: 2, entered_step: "2026-10-01", healthy_days: 2 }
    const red = evaluateSenderDay({ sender: buys, state: st, day: "2026-10-06", metrics: { ...greenDay(20), bounces: 2 }, trailing: { sent: 60, bounces: 0, replies: 2 }, gates })
    expect(red.status).toBe("🔴")
    expect(red.decision).toBe("drop")
    expect(red.autoPause?.reason).toMatch(/bounce rate 10.0% \(2\/20\) ≥ 5%/)
    expect(red.state.step).toBe(1)
    // one bounce on 20 is the watch line, never a trip (autopilot brief: the 1st bounce only stamps the contact)
    const one = evaluateSenderDay({ sender: buys, state: st, day: "2026-10-06", metrics: { ...greenDay(20), bounces: 1 }, trailing: { sent: 60, bounces: 0, replies: 2 }, gates })
    expect(one.status).toBe("🟡")
    expect(one.breaker.level).toBe("none")
    expect(one.autoPause).toBeNull()
    expect(one.state.step).toBe(2)
    const held = evaluateSenderDay({ sender: buys, state: st, day: "2026-10-06", metrics: greenDay(20), trailing: { sent: 60, bounces: 0, replies: 2 }, gates, extra: { paused: "manual (ryan)" } })
    expect(held.status).toBe("🟡")
    expect(held.decision).toBe("hold")
    expect(held.autoPause).toBeNull()
    expect(held.state.step).toBe(2)
  })

  it("below 10 sends, two bounces is a day-stop (yellow, hold) and one is only the watch line", () => {
    const st = { ...freshState(), entered_step: "2026-10-01" }
    const one = evaluateSenderDay({ sender: buys, state: st, day: "2026-10-02", metrics: { ...greenDay(5), bounces: 1 }, trailing: {}, gates })
    expect(one.status).toBe("🟡")
    expect(one.autoPause).toBeNull()
    const two = evaluateSenderDay({ sender: buys, state: st, day: "2026-10-02", metrics: { ...greenDay(5), bounces: 2 }, trailing: {}, gates })
    expect(two.status).toBe("🟡")
    expect(two.breaker.level).toBe("day_stop")
    expect(two.warnings.join()).toMatch(/day-stopped/)
    expect(two.decision).toBe("hold")
    expect(two.autoPause).toBeNull()
    // 3 bounces inside the first hour is red at any volume
    const burst = evaluateSenderDay({ sender: buys, state: st, day: "2026-10-02", metrics: { ...greenDay(5), bounces: 3, bouncesFirstHour: 3 }, trailing: {}, gates })
    expect(burst.status).toBe("🔴")
    expect(burst.autoPause?.hours).toBe(gates.autoPauseHours)
  })

  it("removes never hold the rung by themselves; the floored copy tripwire does (autopilot brief, Task 2)", () => {
    const st = { ...freshState(), entered_step: "2026-10-01", healthy_days: 0 }
    const twoRemoves = evaluateSenderDay({ sender: buys, state: st, day: "2026-10-02", metrics: { ...greenDay(8), unsubs: 2 }, trailing: {}, gates })
    expect(twoRemoves.status).toBe("🟢")
    expect(twoRemoves.removeTrip.level).toBe("none")
    expect(twoRemoves.state.healthy_days).toBe(1)
    const yellow = evaluateSenderDay({ sender: buys, state: { ...st, step: 2 }, day: "2026-10-02", metrics: { ...greenDay(20), unsubs: 3 }, trailing: {}, gates })
    expect(yellow.status).toBe("🟡")
    expect(yellow.removeTrip.level).toBe("yellow")
    expect(yellow.decision).toBe("hold")
    expect(yellow.warnings.join()).toMatch(/copy tripwire: 3 removes \(15.0% of 20 sent\)/)
    const red = evaluateSenderDay({ sender: buys, state: { ...st, step: 2 }, day: "2026-10-02", metrics: { ...greenDay(30), unsubs: 5 }, trailing: {}, gates })
    expect(red.removeTrip.level).toBe("red")
    expect(red.status).toBe("🟡") // a copy problem holds; it never drops a rung
    expect(red.decision).toBe("hold")
    expect(red.state.step).toBe(2)
  })

  it("a day-stop recorded on the sender state reads as yellow at the health pass", () => {
    const st = { ...freshState(), step: 1, entered_step: "2026-10-01", day_stop: { day: "2026-10-02", reason: "2 bounces on 8 sent", at: "2026-10-02T17:00:00Z" } }
    const ev = evaluateSenderDay({ sender: buys, state: st, day: "2026-10-02", metrics: greenDay(8), trailing: {}, gates })
    expect(ev.status).toBe("🟡")
    expect(ev.decision).toBe("hold")
    expect(ev.warnings.join()).toMatch(/day-stopped: 2 bounces on 8 sent/)
    // yesterday's day-stop says nothing about today
    const next = evaluateSenderDay({ sender: buys, state: st, day: "2026-10-03", metrics: greenDay(8), trailing: {}, gates })
    expect(next.status).toBe("🟢")
  })
})

describe("canary gate (brief: Primary 3 days running)", () => {
  it("needs three primary verdicts, the newest recent", () => {
    let st = freshState()
    expect(canaryGate(st, "2026-10-03", gates).pass).toBe(false)
    st = withCanaryVerdict(st, "2026-10-01", "primary")
    st = withCanaryVerdict(st, "2026-10-02", "primary")
    expect(canaryGate(st, "2026-10-03", gates).pass).toBe(false) // 2/3
    st = withCanaryVerdict(st, "2026-10-03", "primary")
    expect(canaryGate(st, "2026-10-03", gates).pass).toBe(true)
    expect(canaryGate(st, "2026-10-20", gates).pass).toBe(false) // stale
    st = withCanaryVerdict(st, "2026-10-04", "promotions")
    expect(canaryGate(st, "2026-10-04", gates).pass).toBe(false)
    expect(() => withCanaryVerdict(st, "2026-10-05", "inbox")).toThrow()
  })

  it("blocks advancement until the verdicts exist, then lets a healthy streak through", () => {
    const base = { ...freshState(), entered_step: "2026-10-01", healthy_days: 2, history: [{ day: "2026-09-24", step: 0, cap: 5, sent: 5, bounces: 0, replies: 0, status: "🟢", decision: "hold" }] }
    const blocked = evaluateSenderDay({ sender: buys, state: base, day: "2026-10-03", metrics: greenDay(5), trailing: { sent: 10, bounces: 0, replies: 1 }, gates })
    expect(blocked.decision).toBe("hold")
    expect(blocked.checks.find((c: { name: string }) => c.name.startsWith("canary"))?.pass).toBe(false)
    let st = base
    for (const d of ["2026-10-01", "2026-10-02", "2026-10-03"]) st = withCanaryVerdict(st, d, "primary")
    const advanced = evaluateSenderDay({ sender: buys, state: st, day: "2026-10-03", metrics: greenDay(5), trailing: { sent: 10, bounces: 0, replies: 1 }, gates })
    expect(advanced.decision).toBe("advance")
    expect(advanced.state.step).toBe(1)
    const advisory = evaluateSenderDay({ sender: buys, state: base, day: "2026-10-03", metrics: greenDay(5), trailing: { sent: 10, bounces: 0, replies: 1 }, gates: { ...gates, requireCanaryVerdict: false } })
    expect(advisory.decision).toBe("advance")
  })

  it("noDrop (2026-12-06): a red day holds the rung but the auto-pause still fires", () => {
    const st = { ...freshState(), step: 2, entered_step: "2026-10-01", healthy_days: 2 }
    const red = evaluateSenderDay({ sender: buys, state: st, day: "2026-10-06", metrics: { ...greenDay(20), bounces: 2 }, trailing: { sent: 60, bounces: 0, replies: 2 }, gates: { ...gates, noDrop: true } })
    expect(red.status).toBe("🔴")
    expect(red.decision).toBe("hold")
    expect(red.state.step).toBe(2)
    expect(red.autoPause).not.toBeNull()
  })

  it("Spam two days running pauses; one Spam day only warns", () => {
    let st = { ...freshState(), step: 1, entered_step: "2026-10-01" }
    st = withCanaryVerdict(st, "2026-10-06", "spam")
    const one = evaluateSenderDay({ sender: buys, state: st, day: "2026-10-06", metrics: greenDay(10), trailing: {}, gates })
    expect(one.status).toBe("🟡")
    expect(one.autoPause).toBeNull()
    st = withCanaryVerdict(st, "2026-10-07", "spam")
    const two = evaluateSenderDay({ sender: buys, state: st, day: "2026-10-07", metrics: greenDay(10), trailing: {}, gates })
    expect(two.status).toBe("🔴")
    expect(two.autoPause?.reason).toMatch(/Spam 2 days/)
    expect(two.decision).toBe("drop")
  })
})

describe("consistency rule", () => {
  it("counts gap days and warns after two", () => {
    const st = { ...freshState(), step: 1, entered_step: "2026-10-01", healthy_days: 2 }
    const g1 = evaluateSenderDay({ sender: buys, state: st, day: "2026-10-06", metrics: greenDay(0), trailing: {}, gates })
    expect(g1.decision).toBe("gap")
    expect(g1.state.gap_days).toBe(1)
    expect(g1.state.healthy_days).toBe(0)
    expect(g1.status).toBe("🟢")
    const g2 = evaluateSenderDay({ sender: buys, state: g1.state, day: "2026-10-07", metrics: greenDay(0), trailing: {}, gates })
    expect(g2.state.gap_days).toBe(2)
    expect(g2.warnings.join()).toMatch(/no sends for 2 weekdays/)
    const back = evaluateSenderDay({ sender: buys, state: g2.state, day: "2026-10-08", metrics: greenDay(10), trailing: {}, gates })
    expect(back.state.gap_days).toBe(0)
  })
})

describe("understudy overflow (Ryan 2026-09-16, rebuild Q3)", () => {
  const { assignSender } = sendersModule as unknown as Record<string, any>
  const workhorse = { email: "ryan@lrghomesbuys.com", label: "buys", role: "workhorse", segment: "drip", overflow: false }
  const understudy = { email: "ryan@lrghomesoffers.com", label: "offers", role: "understudy", segment: "relationships", overflow: true }
  const senders = [workhorse, understudy]
  const relEmails = new Set(["warm@agent.com"])
  const stranger = { id: "c1", email: "new@agent.com", touch_number: 0 }

  it("a Relationships match always goes to the understudy, budget or not", () => {
    const budgets = new Map([[workhorse.email, 5], [understudy.email, 0]])
    expect(assignSender({ contact: { id: "c2", email: "warm@agent.com" }, senders, relEmails, budgets })).toBe(understudy)
  })

  it("a stranger goes to the workhorse while it has budget", () => {
    const budgets = new Map([[workhorse.email, 1], [understudy.email, 3]])
    expect(assignSender({ contact: stranger, senders, relEmails, budgets })).toBe(workhorse)
  })

  it("a stranger overflows to the understudy only once the workhorse budget is spent", () => {
    const budgets = new Map([[workhorse.email, 0], [understudy.email, 3]])
    expect(assignSender({ contact: stranger, senders, relEmails, budgets })).toBe(understudy)
  })

  it("no overflow when the understudy opted out or has no budget left", () => {
    const noOpt = [workhorse, { ...understudy, overflow: false }]
    expect(assignSender({ contact: stranger, senders: noOpt, relEmails, budgets: new Map([[workhorse.email, 0], [understudy.email, 3]]) })).toBe(workhorse)
    expect(assignSender({ contact: stranger, senders, relEmails, budgets: new Map([[workhorse.email, 0], [understudy.email, 0]]) })).toBe(workhorse)
  })

  it("without a budgets map (status printer, tests) the old rule holds", () => {
    expect(assignSender({ contact: stranger, senders, relEmails })).toBe(workhorse)
  })

  it("sticky-to-thread beats overflow: a contact already on the workhorse stays there", () => {
    const lastSender = new Map([["c1", workhorse.email]])
    const budgets = new Map([[workhorse.email, 0], [understudy.email, 3]])
    expect(assignSender({ contact: stranger, senders, relEmails, lastSender, budgets })).toBe(workhorse)
  })

  // Ryan 2026-10-27: every post-verification bounce was a catch-all domain on
  // the understudy. Catch-all never goes to the small sender — not by segment
  // claim, not by overflow — unless the thread already lives there.
  describe("catch-all never goes to the understudy", () => {
    const warmCatchAll = { id: "c3", email: "warm@agent.com", touch_number: 0, verify_accept_all: true }
    const strangerCatchAll = { id: "c4", email: "new2@agent.com", touch_number: 0, verify_accept_all: true }

    it("a catch-all Relationships match goes to the workhorse", () => {
      const budgets = new Map([[workhorse.email, 5], [understudy.email, 3]])
      expect(assignSender({ contact: warmCatchAll, senders, relEmails, budgets })).toBe(workhorse)
    })

    it("a catch-all stranger does not overflow when the workhorse budget is spent — it waits", () => {
      const budgets = new Map([[workhorse.email, 0], [understudy.email, 3]])
      expect(assignSender({ contact: strangerCatchAll, senders, relEmails, budgets })).toBe(workhorse)
    })

    it("sticky-to-thread still wins: a catch-all contact already on the understudy stays there", () => {
      const lastSender = new Map([["c3", understudy.email]])
      expect(assignSender({ contact: warmCatchAll, senders, relEmails, lastSender, budgets: new Map([[workhorse.email, 5], [understudy.email, 3]]) })).toBe(understudy)
    })

    it("a verified-deliverable Relationships match still goes to the understudy", () => {
      expect(assignSender({ contact: { id: "c5", email: "warm@agent.com", verify_accept_all: false }, senders, relEmails, budgets: new Map([[workhorse.email, 5], [understudy.email, 3]]) })).toBe(understudy)
    })
  })
})

// What counts as a reply (2026-10-22): AI triage labels every genuine reply,
// so only the opt-out / machine labels are excluded — not "triage is null".
describe("genuine reply + deal definition", () => {
  const { isGenuineReply, isDealReply, NON_REPLY_TRIAGE, GENUINE_REPLY_OR } = sendersModule as unknown as Record<string, any>
  const reply = (triage: string | null) => ({ kind: "email_reply", triage })

  it("counts untriaged and every AI-labelled reply", () => {
    for (const t of [null, "deal", "interested", "question", "not_now", "other"]) expect(isGenuineReply(reply(t))).toBe(true)
  })

  it("excludes removes, auto-replies, dead mailboxes, and non-reply events", () => {
    for (const t of ["unsubscribe", "auto_reply", "dead_mailbox"]) expect(isGenuineReply(reply(t))).toBe(false)
    expect(isGenuineReply({ kind: "bounce", triage: null })).toBe(false)
    expect(isGenuineReply({ kind: "note", triage: "pending_draft" })).toBe(false)
  })

  it("a deal is a reply labelled deal, nothing else", () => {
    expect(isDealReply(reply("deal"))).toBe(true)
    for (const t of [null, "interested", "unsubscribe"]) expect(isDealReply(reply(t))).toBe(false)
    expect(isDealReply({ kind: "note", triage: "deal" })).toBe(false)
  })

  it("PostgREST filter keeps the null arm and lists the excluded labels", () => {
    expect(GENUINE_REPLY_OR).toBe("triage.is.null,triage.not.in.(unsubscribe,auto_reply,dead_mailbox)")
  })

  it("the Vercel-side mirror matches the engine", async () => {
    const lib = await import("../lib/campaignSenders")
    expect([...lib.NON_REPLY_TRIAGE]).toEqual(NON_REPLY_TRIAGE)
    expect(lib.GENUINE_REPLY_OR).toBe(GENUINE_REPLY_OR)
  })

  it("deal-only replies clear the 'no replies' ramp warning", () => {
    const tr = { sent: 44, bounces: 0, replies: 2 }
    const ev = evaluateSenderDay({ sender: buys, state: freshState(), day: "2026-10-22", metrics: greenDay(10), trailing: tr, gates })
    expect(ev.warnings.some((w: string) => /no replies/.test(w))).toBe(false)
  })
})
