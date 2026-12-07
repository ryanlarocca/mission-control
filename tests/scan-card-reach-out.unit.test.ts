import { describe, expect, it, vi } from "vitest"
import { memorySupabase, type MemoryDb } from "./fixtures/memorySupabase"

// A letter-scan card (lib/scanCard) is Nurture and quiet until the person
// reaches out; then their card behaves like a normal new lead. This runs the
// real voice webhook, the status anchor and Jackie's routing on an in-memory
// database. Made-up people and numbers only.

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

import { scanCardInsert } from "@/lib/scanCard"
import type { ScanRecord } from "@/lib/scan"
import { fetchClusterRows, statusAnchor } from "@/lib/leadStatus"
import { callerHistory, decideArm, isKnownCaller, type CallerHistory } from "@/lib/jackie"
import { warmKnownCallerToJackie, type WarmLineConfig } from "@/lib/warmLine"

const REC = "00000000-0000-4000-8000-000000000001"
const JAN_B = "00000000-0000-4000-8000-00000000aaab"
const LINE_B = "+16506803671" // MFM-B, a Jackie line
const PHONE = "+14085550177"
const record: ScanRecord = {
  id: REC, campaign_id: "00000000-0000-4000-8000-00000000aaa0", scan_code: "abc1234", printed_name: "Pat Example", owner_name: "EXAMPLE PAT",
  site_address: "123 Test St", site_city: "Sampletown", site_zip: "95000", parcel_number: "000-00-001",
  mail_address: "PO Box 9999", mail_city: "Elsewhere", mail_state: "NV", mail_zip: "89000", county: "Test",
  piece: "B", arm: "B", is_seed: false, owned_since: 1998, units: 4, latitude: null, longitude: null,
}
// The card after the check-back form: their phone, a date three months out, Nurture.
const checkbackCard = () => ({
  id: "scan-1", created_at: "2027-01-20T17:00:00Z", ...scanCardInsert(record, JAN_B),
  caller_phone: PHONE, recommended_followup_date: "2027-04-20", followup_reason: "Asked on the letter page to hear back in 3 months", is_dnc: false,
})
const body = (p: Record<string, string>) => new URLSearchParams(p).toString()

describe("when the person reaches out, the card is a normal new lead", () => {
  it("their call: the new row is New with the mailer drip stamp, and drives the card (card status: New)", async () => {
    current.db = memorySupabase({ leads: [checkbackCard()], mail_records: [{ ...record }] })
    const { POST } = await import("@/app/api/leads/voice/route")
    const res = await POST(new Request("https://mc.test/api/leads/voice", { method: "POST", body: body({ To: LINE_B, From: PHONE, CallSid: "CA0001" }) }))
    expect(res.status).toBe(200)
    const call = current.db.tables.leads.find((r) => r.lead_type === "call")!
    // The intake skips rows with no line (the scan card): first contact → New + touch-0 stamp, like any first caller.
    expect(call).toMatchObject({ caller_phone: PHONE, twilio_number: LINE_B, status: "new", drip_campaign_type: "direct_mail_call" })
    const rows = await fetchClusterRows(current.db.sb, { id: call.id as string, caller_phone: PHONE, email: null })
    expect(rows.map((r) => r.id).sort()).toEqual(["scan-1", call.id].sort())
    expect(statusAnchor(rows)?.id).toBe(call.id)
    expect(statusAnchor(rows)?.status).toBe("new")
    // The scan row keeps its own Nurture; it never drives the card again.
    expect(current.db.tables.leads.find((r) => r.id === "scan-1")?.status).toBe("nurture")
  })

  it("a scan row newer than their call (phone adopted later) still doesn't drive the card", () => {
    const rows = [
      { id: "call-1", created_at: "2027-01-21T18:00:00Z", twilio_number: LINE_B, caller_phone: PHONE, email: null, status: "new" as const, lead_type: "call" },
      { id: "scan-1", created_at: "2027-01-25T18:00:00Z", twilio_number: null, caller_phone: PHONE, email: null, status: "nurture" as const, lead_type: "scan" },
    ]
    expect(statusAnchor(rows)?.id).toBe("call-1")
    // Before anyone reached out, the scan row is the card: Nurture.
    expect(statusAnchor([rows[1]])?.status).toBe("nurture")
  })

  it("Jackie: a number we only have from the check-back form is a first-time caller, not a known one", async () => {
    current.db = memorySupabase({ leads: [checkbackCard(), { id: "call-1", created_at: "2027-04-21T18:00:00Z", lead_type: "call", caller_phone: PHONE, twilio_number: LINE_B }] })
    const h = await callerHistory(current.db.sb, PHONE, "call-1")
    expect(h.priorScanOnly).toBe(true)
    expect(h.prior?.name).toBe("Pat Example")
    expect(isKnownCaller(h)).toBe(false)
    expect(decideArm({ answered: false, anonymous: false, anonymousJackieToday: 0, jackieToday: 0, forced: false, history: h })).toEqual({ arm: "jackie", jackie: true, reason: "first-time caller" })
    // Their second call: the first call row makes them known.
    const h2 = await callerHistory(current.db.sb, PHONE, "call-2")
    expect(h2.priorScanOnly).toBeUndefined()
    expect(isKnownCaller(h2)).toBe(true)
  })
})

describe("the warm line's known callers (config known_caller)", () => {
  const WARM = "+14084930632"
  const cfg = (over: Partial<WarmLineConfig> = {}): WarmLineConfig => ({ number: WARM, label: "WARM-JAN-2027", campaign_name: "Warm January 2027", active: true, known_caller: "mailer_rule", ...over })
  const known: CallerHistory = { prior: { name: "Pat Example", property_address: "123 Test St" }, relationship: false, iphone: false, dnc: false }
  const arm = (h: CallerHistory, toJackie: boolean) =>
    decideArm({ answered: false, anonymous: false, anonymousJackieToday: 0, jackieToday: 0, forced: false, history: h, knownCallerToJackie: toJackie })

  it("only the warm line, only active, only with \"jackie\"", () => {
    expect(warmKnownCallerToJackie(WARM, cfg())).toBe(false)
    expect(warmKnownCallerToJackie(WARM, cfg({ known_caller: "jackie" }))).toBe(true)
    expect(warmKnownCallerToJackie(WARM, cfg({ known_caller: "jackie", active: false }))).toBe(false)
    expect(warmKnownCallerToJackie(LINE_B, cfg({ known_caller: "jackie" }))).toBe(false)
  })

  it("mailer_rule: a past lead goes to Ryan's voicemail; jackie: Jackie answers", () => {
    expect(arm(known, false)).toEqual({ arm: "returning", jackie: false, reason: "returning caller → Ryan's voicemail" })
    expect(arm(known, true)).toEqual({ arm: "returning", jackie: true, reason: "returning caller" })
  })

  it("either way: Relationships contacts and people off the list get the voicemail, a picked-up call stays Ryan's", () => {
    expect(arm({ ...known, relationship: true }, true).jackie).toBe(false)
    expect(arm({ ...known, dnc: true }, true).jackie).toBe(false)
    expect(decideArm({ answered: true, anonymous: false, anonymousJackieToday: 0, jackieToday: 0, forced: false, history: known, knownCallerToJackie: true }).jackie).toBe(false)
  })

  it("the shipped config: mailer_rule, line off", async () => {
    const { WARM_LINE } = await import("@/lib/warmLine")
    expect(WARM_LINE.known_caller).toBe("mailer_rule")
    expect(WARM_LINE.active).toBe(false)
  })
})
