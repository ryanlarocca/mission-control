import { describe, expect, it } from "vitest"
import type { ScanRecord } from "@/lib/scan"
import {
  CHECKBACK_REASON_PREFIX,
  SCAN_LEAD_TYPE,
  addMonthsToDay,
  adoptScanCards,
  applyCheckback,
  applyCheckbackContact,
  checkbackContactClaimKeys,
  checkbackFollowup,
  ensureScanCard,
  isScanOnlyCard,
  linkByRecentTap,
  linkedCard,
  markScanCardsDnc,
  parseCheckbackContact,
  pickTappedRecord,
  sameOwner,
  scanCardInsert,
} from "@/lib/scanCard"
import { parseLetterForm } from "@/lib/scan"
import { isOwnedNumber } from "@/lib/leads"
import { memorySupabase } from "./fixtures/memorySupabase"

// "A scan makes a card" (owner, 2026-12-06) — lib/scanCard against an
// in-memory database. Made-up people, buildings and numbers only.

const JAN = "00000000-0000-4000-8000-00000000aaa0"
const JAN_B = "00000000-0000-4000-8000-00000000aaab"
const OLD = "00000000-0000-4000-8000-00000000bbb0"
const REC = "00000000-0000-4000-8000-000000000001"
const LINE_B = "+16506803671"
const LINE_A = "+16504364279"
const NOW = new Date("2027-01-20T18:00:00Z") // Jan 20, Pacific

const record: ScanRecord = {
  id: REC, campaign_id: JAN, scan_code: "abc1234", printed_name: "Pat Example", owner_name: "EXAMPLE PAT",
  site_address: "123 Test St", site_city: "Sampletown", site_zip: "95000", parcel_number: "000-00-001",
  mail_address: "PO Box 9999", mail_city: "Elsewhere", mail_state: "NV", mail_zip: "89000", county: "Test",
  piece: "B", arm: "B", is_seed: false, owned_since: 1998, units: 4, latitude: null, longitude: null,
}

const campaigns = [
  { id: JAN, parent_campaign_id: null, piece: null, name: "MF January 2027" },
  { id: JAN_B, parent_campaign_id: JAN, piece: "B", name: "MF January 2027 — B" },
  { id: OLD, parent_campaign_id: null, piece: null, name: "An older mailing" },
]
const mailRecord = { ...record, site_street_norm: "123 TEST ST", site_city_norm: "SAMPLETOWN" }

function db(extra: { leads?: Record<string, unknown>[]; mail_records?: Record<string, unknown>[]; scan_events?: Record<string, unknown>[] } = {}) {
  return memorySupabase({
    campaigns,
    mail_records: [mailRecord, ...(extra.mail_records ?? [])],
    leads: extra.leads ?? [],
    scan_events: extra.scan_events ?? [],
  })
}

describe("check-back dates and the mini form (pure)", () => {
  it("today + 3 / 6 / 12 months, Pacific day, month-end clamped", () => {
    expect(checkbackFollowup("3m", NOW)).toEqual({ date: "2027-04-20", reason: `${CHECKBACK_REASON_PREFIX}3 months` })
    expect(checkbackFollowup("6m", NOW).date).toBe("2027-07-20")
    expect(checkbackFollowup("1y", NOW)).toEqual({ date: "2028-01-20", reason: "Asked on the letter page to hear back in a year" })
    // 7pm Jan 31 in California is Feb 1 UTC: the Pacific day decides.
    expect(checkbackFollowup("3m", new Date("2027-02-01T03:00:00Z")).date).toBe("2027-04-30")
    expect(addMonthsToDay("2027-11-30", 3)).toBe("2028-02-29")
  })

  it("spam guards are the offer form's: trap box filled → dropped, too fast or no timer → dropped, no trap box → fine", () => {
    expect(parseCheckbackContact({ when: "6m", name: "Pat", hp: "bot", elapsed_ms: 9000 })).toEqual({ ok: false, reason: "spam" })
    expect(parseCheckbackContact({ when: "6m", name: "Pat", hp: "   ", elapsed_ms: 9000 }).ok).toBe(true)
    expect(parseCheckbackContact({ when: "6m", name: "Pat", elapsed_ms: 2999 })).toEqual({ ok: false, reason: "spam" })
    expect(parseCheckbackContact({ when: "6m", name: "Pat", elapsed_ms: 3000 }).ok).toBe(true)
    expect(parseCheckbackContact({ when: "6m", name: "Pat", elapsed_ms: "4500" }).ok).toBe(true)
    expect(parseCheckbackContact({ when: "6m", name: "Pat", elapsed_ms: "soon" })).toEqual({ ok: false, reason: "spam" })
    expect(parseCheckbackContact({ when: "6m", name: "Pat" })).toEqual({ ok: false, reason: "spam" })
    // Same verdicts as the offer form on the same guard values.
    for (const g of [{ hp: "x", elapsed_ms: 9000 }, { elapsed_ms: 100 }, {}, { elapsed_ms: 9000 }]) {
      const form = parseLetterForm({ name: "Pat Example", phone: "408-555-0134", ...g })
      const mini = parseCheckbackContact({ when: "3m", name: "Pat Example", phone: "408-555-0134", ...g })
      expect(mini.ok, JSON.stringify(g)).toBe(form.ok)
    }
  })

  it("cleans the mini form like the letter form", () => {
    const ok = parseCheckbackContact({ when: "6m", name: "  Pat\u0007 Example ", phone: "(408) 555-0134", property: "123 Test St", note: "Call after the lease is up", elapsed_ms: 9000 })
    expect(ok).toEqual({ ok: true, contact: { when: "6m", name: "Pat Example", phone: "+14085550134", property: "123 Test St", note: "Call after the lease is up" } })
    expect(parseCheckbackContact({ when: "6m", name: "Pat", hp: "bot", elapsed_ms: 9000 })).toEqual({ ok: false, reason: "spam" })
    expect(parseCheckbackContact({ when: "6m", name: "Pat", elapsed_ms: 400 })).toEqual({ ok: false, reason: "spam" })
    expect(parseCheckbackContact({ when: "6m", name: "Pat", elapsed_ms: 9000 }).ok).toBe(true)
    expect(parseCheckbackContact({ when: "6m", name: "see www.example.com", elapsed_ms: 9000 })).toEqual({ ok: false, reason: "spam" })
    expect(parseCheckbackContact({ when: "6m", note: "http://a http://b http://c", elapsed_ms: 9000 })).toEqual({ ok: false, reason: "spam" })
    expect(parseCheckbackContact({ when: "2y", name: "Pat", elapsed_ms: 9000 })).toEqual({ ok: false, reason: "no_when" })
    expect(parseCheckbackContact({ when: "3m", property: "123 Test St", elapsed_ms: 9000 })).toEqual({ ok: false, reason: "empty" })
    // A number that isn't a real US number is dropped, not stored.
    expect(parseCheckbackContact({ when: "3m", phone: "12345", elapsed_ms: 9000 })).toEqual({ ok: false, reason: "empty" })
    const capped = parseCheckbackContact({ when: "1y", name: "N".repeat(200), note: "x".repeat(900), property: "p".repeat(300), elapsed_ms: 9000 })
    expect(capped.ok && [capped.contact.name?.length, capped.contact.note?.length, capped.contact.property?.length]).toEqual([80, 500, 120])
  })

  it("per-letter daily cap keys, test and real apart", () => {
    expect(checkbackContactClaimKeys(false, "2027-01-20")).toEqual(["checkback_contact:2027-01-20", "checkback_contact:2027-01-20:2", "checkback_contact:2027-01-20:3"])
    expect(checkbackContactClaimKeys(true, "2027-01-20")[0]).toBe("test:checkback_contact:2027-01-20")
  })
})

describe("the card row", () => {
  it("is quiet by construction: no phone, email, line, drip, follow-up, ladder, temperature", () => {
    const row = scanCardInsert(record, JAN_B)
    expect(row).toMatchObject({
      lead_type: SCAN_LEAD_TYPE, source: "Letter scan", source_type: "direct_mail", status: "nurture",
      caller_phone: null, email: null, twilio_number: null,
      name: "Pat Example", property_address: "123 Test St, Sampletown, CA 95000",
      mail_record_id: REC, mail_match_method: "auto_code", campaign_id: JAN_B,
    })
    expect(String(row.message)).toContain("Mailing address: PO Box 9999, Elsewhere, NV 89000")
    for (const k of ["drip_campaign_type", "recommended_followup_date", "website_ladder", "temperature", "autopilot_since", "gmail_thread_id", "use_personal_cell"]) {
      expect(row[k] ?? null).toBeNull()
    }
    expect(isScanOnlyCard([row as { lead_type: string }])).toBe(true)
    expect(isScanOnlyCard([row as { lead_type: string }, { lead_type: "call" }])).toBe(false)
  })
})

describe("ensureScanCard", () => {
  it("makes ONE card from the list, linked to the letter and its A/B campaign; a second call adds nothing", async () => {
    const m = db()
    const a = await ensureScanCard(m.sb, record)
    expect(a.kind).toBe("created")
    expect(m.tables.leads).toHaveLength(1)
    expect(m.tables.leads[0]).toMatchObject({ lead_type: "scan", mail_record_id: REC, campaign_id: JAN_B, caller_phone: null })
    const b = await ensureScanCard(m.sb, record)
    expect(b.kind).toBe("linked")
    expect(m.tables.leads).toHaveLength(1)
  })

  it("a card already linked to the letter (they sent the form / called) → nothing new", async () => {
    const m = db({ leads: [{ id: "lead-call", lead_type: "call", caller_phone: "+14085550100", twilio_number: LINE_B, mail_record_id: REC, created_at: "2027-01-19T18:00:00Z" }] })
    const r = await ensureScanCard(m.sb, record)
    expect(r).toMatchObject({ kind: "linked", lead: { id: "lead-call", scan_only: false } })
    expect(m.tables.leads).toHaveLength(1)
  })

  it("a past lead for the same owner + building (another list) → no new card; their card is linked to this letter", async () => {
    const oldRec = { id: "old-rec", campaign_id: OLD, owner_name: "Example Pat & Lee", parcel_number: "000-00-001", site_street_norm: "123 TEST ST", site_city_norm: "SAMPLETOWN" }
    const m = db({
      mail_records: [oldRec],
      leads: [
        { id: "past-1", lead_type: "call", caller_phone: "+14085550101", twilio_number: LINE_A, mail_record_id: "old-rec", mail_match_method: "auto_address", campaign_id: OLD, created_at: "2026-05-01T18:00:00Z" },
        { id: "past-2", lead_type: "sms", caller_phone: "+14085550101", twilio_number: LINE_A, mail_record_id: "old-rec", mail_match_method: "auto_address", campaign_id: OLD, created_at: "2026-05-02T18:00:00Z" },
      ],
    })
    const r = await ensureScanCard(m.sb, record)
    expect(r).toMatchObject({ kind: "past_lead", linked: true })
    expect(m.tables.leads).toHaveLength(2)
    expect(m.tables.leads.every(l => l.mail_record_id === REC && l.mail_match_method === "auto_code")).toBe(true)
    // The old list keeps its responder (credit pinned before the move).
    expect(m.tables.leads.every(l => l.credit_record_id === "old-rec")).toBe(true)
  })

  it("same building, a different owner (sold since) → a new card for the new owner", async () => {
    const oldRec = { id: "old-rec", campaign_id: OLD, owner_name: "Someone Else", parcel_number: "000-00-001", site_street_norm: "123 TEST ST", site_city_norm: "SAMPLETOWN" }
    const m = db({ mail_records: [oldRec], leads: [{ id: "past-1", lead_type: "call", caller_phone: "+14085550101", twilio_number: LINE_A, mail_record_id: "old-rec", created_at: "2026-05-01T18:00:00Z" }] })
    expect((await ensureScanCard(m.sb, record)).kind).toBe("created")
    expect(m.tables.leads.find(l => l.id === "past-1")?.mail_record_id).toBe("old-rec")
  })

  it("a past lead linked by hand keeps its link (no new card either)", async () => {
    const oldRec = { id: "old-rec", campaign_id: OLD, owner_name: "EXAMPLE PAT", parcel_number: "000-00-001" }
    const m = db({ mail_records: [oldRec], leads: [{ id: "past-1", lead_type: "call", caller_phone: "+14085550101", twilio_number: LINE_A, mail_record_id: "old-rec", mail_match_method: "manual", created_at: "2026-05-01T18:00:00Z" }] })
    expect(await ensureScanCard(m.sb, record)).toMatchObject({ kind: "past_lead", linked: false })
    expect(m.tables.leads).toHaveLength(1)
    expect(m.tables.leads[0].mail_record_id).toBe("old-rec")
  })

  it("a warm letter written to a known card (no parcel, no building) → that card, linked by hand; the old list keeps its credit", async () => {
    const warm = { ...record, id: "warm-rec", campaign_id: JAN, parcel_number: null, site_address: null, site_city: null, county: null, owner_name: "Pat", printed_name: "Pat", card_lead_id: "past-1" }
    const oldRec = { id: "old-rec", campaign_id: OLD, owner_name: "Someone Unrelated", parcel_number: "999-99-999" }
    const m = db({
      mail_records: [{ ...warm }, oldRec],
      leads: [
        { id: "past-1", lead_type: "call", caller_phone: "+14085550101", twilio_number: LINE_A, mail_record_id: "old-rec", mail_match_method: "auto_address", campaign_id: OLD, created_at: "2026-05-01T18:00:00Z" },
        { id: "past-2", lead_type: "sms", caller_phone: "+14085550101", twilio_number: LINE_A, mail_record_id: "old-rec", mail_match_method: "auto_address", campaign_id: OLD, created_at: "2026-06-02T18:00:00Z" },
      ],
    })
    const r = await ensureScanCard(m.sb, warm)
    expect(r).toMatchObject({ kind: "past_lead", linked: true, lead: { id: "past-2", scan_only: false } })
    expect(m.tables.leads).toHaveLength(2)
    expect(m.tables.leads.every(l => l.mail_record_id === "warm-rec" && l.mail_match_method === "manual")).toBe(true)
    expect(m.tables.leads.every(l => l.credit_record_id === "old-rec")).toBe(true)
    // The next scan finds the card through the link.
    expect(await ensureScanCard(m.sb, warm)).toMatchObject({ kind: "linked", lead: { scan_only: false } })
  })

  it("a known card is linked even when they opted out first, and over a hand-set link to an older letter", async () => {
    const warm = { ...record, id: "warm-rec", parcel_number: null, site_address: null, card_lead_id: "past-1" }
    const m = db({ mail_records: [{ ...warm }, { id: "old-rec", campaign_id: OLD, owner_name: "EXAMPLE PAT" }], leads: [{ id: "past-1", lead_type: "call", caller_phone: "+14085550101", mail_record_id: "old-rec", mail_match_method: "manual", campaign_id: OLD, created_at: "2026-05-01T18:00:00Z" }] })
    expect(await ensureScanCard(m.sb, warm, { optedOut: true })).toMatchObject({ kind: "past_lead", linked: true })
    expect(m.tables.leads[0]).toMatchObject({ mail_record_id: "warm-rec", mail_match_method: "manual" })
  })

  it("a known card that no longer exists → the usual path (a new scan card)", async () => {
    const warm = { ...record, card_lead_id: "gone" }
    const m = db()
    expect((await ensureScanCard(m.sb, warm)).kind).toBe("created")
  })

  it("opted out on the page (or the building is on the do-not-contact list) → no card", async () => {
    const m = db()
    expect((await ensureScanCard(m.sb, record, { optedOut: true })).kind).toBe("opted_out")
    expect(m.tables.leads).toHaveLength(0)
  })

  it("owner names: equal, or two shared name words", () => {
    expect(sameOwner("EXAMPLE PAT", "Pat Example")).toBe(true)
    expect(sameOwner("Pat Example", "Pat Sample")).toBe(false)
    expect(sameOwner(null, "Pat Example")).toBe(false)
  })
})

describe("check-back on the card", () => {
  it("chip tap: scan card made if needed, follow-up = today + 6 months with the check-back reason", async () => {
    const m = db()
    const r = await applyCheckback(m.sb, record, "6m", NOW)
    expect(r.ok).toBe(true)
    expect(r.date).toBe("2027-07-20")
    expect(m.tables.leads).toHaveLength(1)
    expect(m.tables.leads[0]).toMatchObject({ lead_type: "scan", recommended_followup_date: "2027-07-20", followup_reason: `${CHECKBACK_REASON_PREFIX}6 months` })
    // A later tap moves it.
    await applyCheckback(m.sb, record, "3m", NOW)
    expect(m.tables.leads).toHaveLength(1)
    expect(m.tables.leads[0].recommended_followup_date).toBe("2027-04-20")
  })

  it("a person who already reached out keeps the follow-up date they have", async () => {
    const m = db({ leads: [{ id: "lead-call", lead_type: "call", caller_phone: "+14085550100", twilio_number: LINE_B, mail_record_id: REC, recommended_followup_date: "2027-01-25", followup_reason: "Call back Monday", created_at: "2027-01-19T18:00:00Z" }] })
    const r = await applyCheckback(m.sb, record, "1y", NOW)
    expect(r.date).toBeNull()
    expect(m.tables.leads[0]).toMatchObject({ recommended_followup_date: "2027-01-25", followup_reason: "Call back Monday" })
  })

  it("the mini form: name, phone and note go on the scan card; the phone is the card's phone", async () => {
    const m = db()
    const c = parseCheckbackContact({ when: "3m", name: "Lee Example", phone: "408-555-0177", note: "Tenant moving out in spring", property: "125 Test St", elapsed_ms: 9000 })
    if (!c.ok) throw new Error("bad fixture")
    const r = await applyCheckbackContact(m.sb, record, c.contact, NOW)
    expect(r.ok).toBe(true)
    const card = m.tables.leads[0]
    expect(card).toMatchObject({ lead_type: "scan", caller_phone: "+14085550177", name: "Lee Example", recommended_followup_date: "2027-04-20" })
    expect(String(card.message)).toContain("Note: Tenant moving out in spring")
    expect(String(card.message)).toContain("Property: 125 Test St (the letter was about 123 Test St)")
    expect(r.lead?.caller_phone).toBe("+14085550177")
  })

  it("the mini form never stores one of our own numbers as their phone", async () => {
    const m = db()
    const r = await applyCheckbackContact(m.sb, record, { when: "3m", name: "Lee Example", phone: LINE_B, property: null, note: null }, NOW, { isOwnedNumber })
    expect(r.ok).toBe(true)
    expect(m.tables.leads[0].caller_phone).toBeNull()
  })
})

describe("take me off", () => {
  it("marks only the letter's scan rows do-not-contact + dead", async () => {
    const m = db({ leads: [
      { id: "scan-1", lead_type: "scan", mail_record_id: REC, status: "nurture", is_dnc: false },
      { id: "call-1", lead_type: "call", mail_record_id: REC, caller_phone: "+14085550100", status: "new", is_dnc: false },
    ] })
    expect(await markScanCardsDnc(m.sb, REC)).toBe(1)
    expect(m.tables.leads.find(l => l.id === "scan-1")).toMatchObject({ is_dnc: true, status: "dead" })
    expect(m.tables.leads.find(l => l.id === "call-1")).toMatchObject({ is_dnc: false, status: "new" })
  })
})

describe("they reach out → the SAME card (adoptScanCards)", () => {
  const scan = { id: "scan-1", lead_type: "scan", mail_record_id: REC, caller_phone: null, email: null, created_at: "2027-01-18T18:00:00Z" }

  it("a call linked to the letter gives the scan card its phone (cards group by phone)", async () => {
    const m = db({ leads: [scan, { id: "call-1", lead_type: "call", caller_phone: "+14085550100", twilio_number: LINE_B, mail_record_id: REC, mail_match_method: "auto_address" }] })
    expect(await adoptScanCards(m.sb, "call-1")).toBe(1)
    expect(m.tables.leads.find(l => l.id === "scan-1")?.caller_phone).toBe("+14085550100")
    const card = await linkedCard(m.sb, REC)
    expect(card).toMatchObject({ id: "call-1", scan_only: false })
  })

  it("an email-only form gives it the email", async () => {
    const m = db({ leads: [scan, { id: "form-1", lead_type: "form", caller_phone: null, email: "Pat@Example.test", twilio_number: "+16506703914", mail_record_id: REC, mail_match_method: "auto_code" }] })
    expect(await adoptScanCards(m.sb, "form-1")).toBe(1)
    expect(m.tables.leads.find(l => l.id === "scan-1")?.email).toBe("pat@example.test")
  })

  it("never keys on a withheld caller ID ('Anonymous'), never on a rejected link, never from a scan row", async () => {
    for (const [lead, expected] of [
      [{ id: "anon", lead_type: "call", caller_phone: "Anonymous", twilio_number: LINE_B, mail_record_id: REC, mail_match_method: "auto_address" }, 0],
      [{ id: "rej", lead_type: "call", caller_phone: "+14085550100", twilio_number: LINE_B, mail_record_id: REC, mail_match_method: "rejected" }, 0],
      [{ id: "nolink", lead_type: "call", caller_phone: "+14085550100", twilio_number: LINE_B, mail_record_id: null }, 0],
    ] as const) {
      const m = db({ leads: [scan, lead] })
      expect(await adoptScanCards(m.sb, lead.id)).toBe(expected)
      expect(m.tables.leads.find(l => l.id === "scan-1")?.caller_phone).toBeNull()
    }
    const m = db({ leads: [scan] })
    expect(await adoptScanCards(m.sb, "scan-1")).toBe(0)
  })

  it("a scan card that already has a different phone (the mini form) keeps it", async () => {
    const m = db({ leads: [{ ...scan, caller_phone: "+14085550177" }, { id: "call-1", lead_type: "call", caller_phone: "+14085550100", twilio_number: LINE_B, mail_record_id: REC, mail_match_method: "auto_address" }] })
    expect(await adoptScanCards(m.sb, "call-1")).toBe(0)
    expect(m.tables.leads.find(l => l.id === "scan-1")?.caller_phone).toBe("+14085550177")
  })
})

describe("tapped Call, then called (linkByRecentTap)", () => {
  const tap = (over: Record<string, unknown> = {}) => ({ id: 1, event: "tap_call", is_test: false, mail_record_id: REC, campaign_id: JAN, detail: { number: LINE_B }, created_at: "2027-01-20T17:55:00Z", ...over })
  const call = { id: "call-1", lead_type: "call", caller_phone: "+14085550100", twilio_number: LINE_B, mail_record_id: null, created_at: "2027-01-20T18:00:00Z" }

  it("one real tap for this line in the last 10 minutes → linked to that letter (auto_code)", async () => {
    const m = db({ leads: [call], scan_events: [tap()] })
    expect(await linkByRecentTap(m.sb, "call-1", LINE_B, "call", NOW)).toBe(REC)
    expect(m.tables.leads[0]).toMatchObject({ mail_record_id: REC, mail_match_method: "auto_code" })
  })

  it("no link: a test tap, an old tap, a tap for the other line, two letters tapping, already linked, linked by hand", async () => {
    const other = { ...mailRecord, id: "rec-2", scan_code: "zzz9999" }
    const cases: [Parameters<typeof db>[0], string][] = [
      [{ leads: [call], scan_events: [tap({ is_test: true })] }, "test tap"],
      [{ leads: [call], scan_events: [tap({ created_at: "2027-01-20T17:40:00Z" })] }, "old tap"],
      [{ leads: [call], scan_events: [tap({ detail: { number: LINE_A } })] }, "other line"],
      [{ leads: [call], mail_records: [other], scan_events: [tap(), tap({ id: 2, mail_record_id: "rec-2" })] }, "two letters"],
      [{ leads: [{ ...call, mail_record_id: "x" }], scan_events: [tap()] }, "already linked"],
      [{ leads: [call, { id: "older", caller_phone: "+14085550100", mail_match_method: "rejected" }], scan_events: [tap()] }, "unlinked by hand"],
    ]
    for (const [seed, label] of cases) {
      const m = db(seed)
      expect(await linkByRecentTap(m.sb, "call-1", LINE_B, "call", NOW), label).toBeNull()
    }
  })

  it("a tap with no number uses the letter version's line", () => {
    expect(pickTappedRecord([{ mail_record_id: REC, detail: {}, version: "B", parent_campaign_id: JAN }], LINE_B)).toBe(REC)
    expect(pickTappedRecord([{ mail_record_id: REC, detail: {}, version: "A", parent_campaign_id: JAN }], LINE_B)).toBeNull()
  })
})

describe("timeline and summary words for checkback_contact", () => {
  const detail = { when: "6m", name: "Lee Example", phone: "408-555-0177", note: "After the lease" }
  const ev = (event: string, d: Record<string, unknown>, at: string) => ({
    created_at: at, event, path: "/l/x", detail: d, visitor_id: "v1", session_id: "s1", device: "iphone", is_test: false,
  })

  it("the timeline line names the wait, the details and the note", async () => {
    const { describeScanEvent } = await import("@/lib/scan")
    expect(describeScanEvent({ event: "checkback_contact", path: "/l/x", detail })).toBe(
      'Left their details to hear back in 6 months (name Lee Example, number 408-555-0177): "After the lease"',
    )
  })

  it("the heat line says they left their details", async () => {
    const { summarizeScans } = await import("@/lib/scan")
    const s = summarizeScans([
      ev("scan", {}, "2027-01-20T18:00:00Z"),
      ev("checkback", { when: "6m" }, "2027-01-20T18:01:00Z"),
      ev("checkback_contact", detail, "2027-01-20T18:02:00Z"),
    ])
    expect(s.heat).toContain("(left their details)")
  })

  it("the alert opens with the letter-page line and escapes what they typed", async () => {
    const { scanAlertText } = await import("@/lib/scan")
    const text = scanAlertText({
      kind: "checkback_contact",
      test: true,
      record,
      event: { event: "checkback_contact", path: "/l/x", detail: { when: "3m", name: "Lee <b>Example</b>", phone: "408-555-0177" }, at: NOW },
      device: "iphone",
      place: null,
    })
    expect(text.startsWith("TEST · 📇 <b>Letter page</b> — left their details to hear back in 3 months")).toBe(true)
    expect(text).toContain("🙋 Lee &lt;b&gt;Example&lt;/b&gt;")
    expect(text).toContain("📞 408-555-0177")
  })
})

describe("one card per letter, guaranteed (partial unique index)", () => {
  const scanOnly = { cols: ["mail_record_id"], where: (r: Record<string, unknown>) => r.lead_type === "scan" }

  it("the migration declares the index ensureScanCard relies on", async () => {
    const { readFileSync } = await import("node:fs")
    const sql = readFileSync("supabase/migrations/2026-12-06_one_scan_card_per_letter.sql", "utf8")
    expect(sql).toMatch(/create unique index if not exists leads_one_scan_card_per_letter\s+on public\.leads \(mail_record_id\)\s+where lead_type = 'scan'/)
  })

  it("losing the race: another request's card wins, ours returns it, still one card", async () => {
    let raced = false
    const m = memorySupabase(
      { campaigns, mail_records: [mailRecord], leads: [], scan_events: [] },
      {
        unique: { leads: [scanOnly] },
        // The other request inserts its card between our lookup and our insert.
        beforeInsert: (table, rows) => {
          if (raced || table !== "leads" || rows[0]?.lead_type !== "scan") return
          raced = true
          m.tables.leads.push({ id: "winner", created_at: "2027-01-20T17:59:59Z", ...scanCardInsert(record, JAN_B) })
        },
      },
    )
    const r = await ensureScanCard(m.sb, record)
    expect(raced).toBe(true)
    expect(r).toEqual({ kind: "linked", lead: expect.objectContaining({ id: "winner", scan_only: true }) })
    expect(m.tables.leads.filter(l => l.lead_type === "scan" && l.mail_record_id === REC)).toHaveLength(1)
  })

  it("two requests at once: one creates, the other gets the same card", async () => {
    const m = memorySupabase({ campaigns, mail_records: [mailRecord], leads: [], scan_events: [] }, { unique: { leads: [scanOnly] } })
    const [a, b] = await Promise.all([ensureScanCard(m.sb, record), ensureScanCard(m.sb, record)])
    const kinds = [a.kind, b.kind].sort()
    expect(kinds).toEqual(["created", "linked"])
    const ids = [a, b].map(x => ("lead" in x ? x.lead.id : null))
    expect(ids[0]).toBe(ids[1])
    expect(m.tables.leads.filter(l => l.lead_type === "scan")).toHaveLength(1)
  })

  it("the index covers scan rows only: a call linked to the same letter is fine", async () => {
    const m = memorySupabase({ campaigns, mail_records: [mailRecord], leads: [{ id: "scan-1", ...scanCardInsert(record, JAN_B) }] }, { unique: { leads: [scanOnly] } })
    const { error } = await m.sb.from("leads").insert({ lead_type: "call", mail_record_id: REC, caller_phone: "+14085550100" })
    expect(error).toBeNull()
  })

  it("any other insert error is still a failure", async () => {
    const m = memorySupabase({ campaigns, mail_records: [mailRecord], leads: [] }, { beforeInsert: () => { throw new Error("connection reset") } })
    const r = await ensureScanCard(m.sb, record)
    expect(r).toEqual({ kind: "failed", error: "connection reset" })
  })
})

describe("status: nurture until they reach out", () => {
  it("the card is created Nurture, so it is not in the Leads tab New list", () => {
    expect(scanCardInsert(record, JAN_B).status).toBe("nurture")
  })
})
