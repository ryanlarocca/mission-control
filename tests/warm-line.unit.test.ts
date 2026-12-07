import { describe, expect, it, vi } from "vitest"
import { applyWarmLine, cardRespondedToWarmLetter, isWarmLetterResponse, type WarmLineConfig } from "@/lib/warmLine"
import { memorySupabase, type MemoryDb } from "./fixtures/memorySupabase"

// The warm letter line (Warm January 2027, owner 2026-12-06): 408-493-0632
// becomes a mailer line credited to "Warm January 2027" (WARM-JAN-2027) — only
// once config/warm-line.json `active` is flipped. This file runs lib/leads
// and the real voice / SMS webhooks with the switch ON (mocked config) on an
// in-memory database. Made-up people and numbers only.

const WARM = "+14084930632"
vi.mock("@/config/warm-line.json", () => ({
  default: { number: "+14084930632", label: "WARM-JAN-2027", campaign_name: "Warm January 2027", active: true },
}))

const current: { db: MemoryDb | null } = { db: null }
vi.mock("@/lib/leads", async (orig) => ({
  ...(await orig<typeof import("@/lib/leads")>()),
  getLeadsClient: () => {
    if (!current.db) throw new Error("no db")
    return current.db.sb
  },
  sendTelegramAlert: async () => true,
}))
vi.mock("@vercel/functions", () => ({ waitUntil: () => {} }))
vi.mock("@/lib/reply/telegram", () => ({ triggerTelegramDraft: async () => {} }))

import {
  CAMPAIGN_MAP,
  JACKIE_LINES,
  OFFICE_NUMBERS,
  SOURCE_OVERRIDE_NUMBERS,
  isOwnedNumber,
  isSourceOverrideLabel,
  resolveIntakeStatus,
} from "@/lib/leads"
import { isOfficeLine } from "@/lib/office-inbound"

const off: WarmLineConfig = { number: WARM, label: "WARM-JAN-2027", campaign_name: "Warm January 2027", active: false }
const on: WarmLineConfig = { ...off, active: true }
const base = { campaignMap: { [WARM]: "Office — Info", "+16506803671": "MFM-B" }, officeNumbers: ["+14084585442", WARM], jackieLines: ["+16506803671"], overrideNumbers: ["+14084186294"] }

describe("applyWarmLine (pure)", () => {
  it("switched off: every table exactly as before", () => {
    expect(applyWarmLine(off, base)).toEqual(base)
  })
  it("switched on: labelled, not an office line, Jackie's, an override line", () => {
    const t = applyWarmLine(on, base)
    expect(t.campaignMap[WARM]).toBe("WARM-JAN-2027")
    expect(t.campaignMap["+16506803671"]).toBe("MFM-B")
    expect(t.officeNumbers).toEqual(["+14084585442"])
    expect(t.jackieLines).toContain(WARM)
    expect(t.overrideNumbers).toEqual(["+14084186294", WARM])
  })
  it("a half-filled config never changes anything", () => {
    expect(applyWarmLine({ ...on, number: "4084930632" }, base)).toEqual(base)
    expect(applyWarmLine({ ...on, label: "" }, base)).toEqual(base)
  })
  it("the warm-letter tag reads the row's source", () => {
    expect(isWarmLetterResponse({ source: "WARM-JAN-2027" }, on)).toBe(true)
    expect(cardRespondedToWarmLetter([{ source: "MFM-A" }, { source: "WARM-JAN-2027" }], on)).toBe(true)
    expect(cardRespondedToWarmLetter([{ source: "MFM-A" }], on)).toBe(false)
  })
})

describe("lib/leads with the switch on", () => {
  it("routes 408-493-0632 like the mailer lines", () => {
    expect(CAMPAIGN_MAP[WARM]).toBe("WARM-JAN-2027")
    expect(OFFICE_NUMBERS.has(WARM)).toBe(false)
    expect(isOfficeLine(WARM)).toBe(false)
    expect(JACKIE_LINES.has(WARM)).toBe(true)
    expect(SOURCE_OVERRIDE_NUMBERS.has(WARM)).toBe(true)
    expect(isSourceOverrideLabel("WARM-JAN-2027")).toBe(true)
    expect(isOwnedNumber(WARM)).toBe(true)
    // The business-card line is untouched.
    expect(isOfficeLine("+14084585442")).toBe(true)
  })
  it("a past lead answering the warm letter comes back as New; a second call keeps their status; do-not-contact wins", () => {
    expect(resolveIntakeStatus({ override: true, hasPriorRow: true, inheritedStatus: "nurture", priorSource: "MFM-A", clusterDnc: false })).toEqual({ status: "new", isJunk: false, reset: true })
    expect(resolveIntakeStatus({ override: true, hasPriorRow: true, inheritedStatus: "contacted", priorSource: "WARM-JAN-2027", clusterDnc: false }).status).toBe("contacted")
    expect(resolveIntakeStatus({ override: true, hasPriorRow: true, inheritedStatus: "dead", priorSource: "MFM-A", clusterDnc: true }).status).toBe("dead")
  })
})

// ── The real webhooks ─────────────────────────────────────────────────────

const PAST = "+14085550188"
const WARM_CAMPAIGN = "00000000-0000-4000-8000-0000000wa000"
function pastLeadDb() {
  return memorySupabase({
    campaigns: [{ id: WARM_CAMPAIGN, name: "Warm January 2027", source_label: "WARM-JAN-2027", parent_campaign_id: null, first_drop_date: "2027-01-05" }],
    leads: [{ id: "past-1", created_at: "2026-05-01T18:00:00Z", caller_phone: PAST, twilio_number: "+16504364279", lead_type: "call", source: "MFM-A", source_type: "direct_mail", status: "nurture", drip_campaign_type: null, campaign_id: null, name: "Pat Example", property_address: "123 Test St" }],
  })
}
const twilioBody = (p: Record<string, string>) => new URLSearchParams(p).toString()

describe("the warm line on the real webhooks (switch on)", () => {
  it("a call from a past lead lands on their card (same phone), labelled + credited to Warm January 2027, New again", async () => {
    current.db = pastLeadDb()
    const { POST } = await import("@/app/api/leads/voice/route")
    const res = await POST(new Request("https://mc.test/api/leads/voice", { method: "POST", body: twilioBody({ To: WARM, From: PAST, CallSid: "CA0001" }) }))
    expect(res.status).toBe(200)
    const twiml = await res.text()
    // Jackie line: the press-1 screen runs (no-answer then applies decideArm like every mailer line).
    expect(twiml).toContain("/api/leads/voice/screen")
    const rows = current.db.tables.leads.filter(r => r.caller_phone === PAST)
    expect(rows).toHaveLength(2)
    const call = rows.find(r => r.id !== "past-1")!
    expect(call).toMatchObject({ source: "WARM-JAN-2027", source_type: "direct_mail", twilio_number: WARM, status: "new", is_junk: false, campaign_id: WARM_CAMPAIGN, campaign_via: "line" })
    // A returning caller gets no fresh drip stamp of its own.
    expect(call.drip_campaign_type ?? null).toBeNull()
    expect(current.db.tables.leads.find(r => r.id === "past-1")?.source).toBe("MFM-A")
  })

  it("a text from a past lead: same card, warm label, no Relationships detour", async () => {
    current.db = pastLeadDb()
    const { POST } = await import("@/app/api/leads/sms/route")
    const res = await POST(new Request("https://mc.test/api/leads/sms", { method: "POST", body: twilioBody({ To: WARM, From: PAST, Body: "Got your letter, still own the duplex" }) }))
    expect(res.status).toBe(200)
    const row = current.db.tables.leads.find(r => r.caller_phone === PAST && r.lead_type === "sms")
    expect(row).toMatchObject({ source: "WARM-JAN-2027", twilio_number: WARM, status: "new", campaign_id: WARM_CAMPAIGN })
    expect(current.db.tables.relationships ?? []).toHaveLength(0)
  })
})
