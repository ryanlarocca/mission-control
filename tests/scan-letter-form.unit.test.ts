import { describe, it, expect, vi } from "vitest"
import type { ScanEventRow, ScanRecord } from "@/lib/scan"

// Letter page form (Ryan 2026-12-04): name required, a phone OR an email,
// the spam guards (trap box, speed check, links, field caps), the per-letter
// daily cap, the county-record facts on the page, and the thank-you email
// wording. Made-up data only.

vi.mock("@/lib/leads", () => ({
  getLeadsClient: () => { throw new Error("no database in unit tests") },
  sendTelegramAlert: async () => true,
  normalizeE164: () => null,
}))
vi.mock("@vercel/functions", () => ({ waitUntil: () => {} }))
vi.mock("@/lib/dnc", () => ({ dncListFields: () => ({}) }))
vi.mock("@/lib/mailMatch", () => ({ linkMailRecordToCluster: async () => 0 }))

import { recordScanEvents, scanPage, type ScanEffects, type ScanEventInsert, type ScanStore, type ScanCampaign } from "@/lib/scanServer"
import { buildPagePayload, cleanFacts, letterFormLines, letterFormClaimKeys, parseLetterForm, LETTER_FORM_DAILY_CAP, type LetterForm } from "@/lib/scan"

const record: ScanRecord = {
  id: "00000000-0000-4000-8000-000000000001", campaign_id: "00000000-0000-4000-8000-0000000000aa",
  scan_code: "abc1234", printed_name: "Pat Example", owner_name: "EXAMPLE PAT", site_address: "123 Test St", site_city: "Sampletown",
  site_zip: "95000", parcel_number: "000-00-001", mail_address: "PO Box 9999", mail_city: "Elsewhere", mail_state: "NV", mail_zip: "89000",
  county: "Test", piece: "B", arm: "B", is_seed: false, owned_since: 1998, units: 4, latitude: 37.3, longitude: -121.9,
}
const DAY1 = new Date("2027-01-20T18:00:00Z")
const ok = { name: "Pat Example", phone: "(408) 555-0100", option: "number", elapsed_ms: 20000 }

function memoryStore(facts: Record<string, unknown> | null = null) {
  const events: ScanEventInsert[] = []
  const claims = new Set<string>()
  const campaign: ScanCampaign = { id: record.campaign_id, parent_campaign_id: null, first_drop_date: "2027-01-05" }
  const store: ScanStore = {
    recordByCode: async code => (code.toLowerCase() === record.scan_code ? record : null),
    campaign: async () => campaign,
    visitorIds: async () => [],
    insertEvents: async rows => { events.push(...rows) },
    claim: async (id, key) => { const k = `${id}|${key}`; if (claims.has(k)) return false; claims.add(k); return true },
    release: async (id, key) => { claims.delete(`${id}|${key}`) },
    events: async id => events.filter(e => e.mail_record_id === id).map((e, i) => ({ ...e, id: i + 1 }) as ScanEventRow),
    linkedLead: async () => null,
    optedOut: async () => false,
    photoStatus: async () => null,
    savePhotoStatus: async () => {},
    facts: async () => cleanFacts(facts as never),
  }
  return { store, events, claims }
}
function fakeEffects() {
  const forms: LetterForm[] = []
  const fx: ScanEffects = {
    alert: async () => true,
    addDoNotContact: async () => ({ ok: true, line: "" }),
    createLead: async (_r, f) => { forms.push(f); return { ok: true, line: "", alerted: true } },
  }
  return { fx, forms }
}
const send = async (store: ScanStore, fx: ScanEffects, detail: Record<string, unknown>, visitor = "visitor-one") => {
  const out = await recordScanEvents(store, {
    code: "ABC1234", visitor_id: visitor, session_id: "session-1", user_agent: "Mozilla/5.0 (iPhone) Mobile Safari", events: [{ event: "form_submit", detail }],
  }, fx, DAY1)
  return out.effects
}

describe("parseLetterForm", () => {
  it("needs a name and a phone or an email", () => {
    expect(parseLetterForm({ ...ok, name: "" })).toEqual({ ok: false, reason: "no_name" })
    expect(parseLetterForm({ ...ok, phone: "" })).toEqual({ ok: false, reason: "no_contact" })
    expect(parseLetterForm({ ...ok, phone: "555-0100" })).toEqual({ ok: false, reason: "no_contact" })
    expect(parseLetterForm({ ...ok, phone: "", email: "not-an-email" })).toEqual({ ok: false, reason: "no_contact" })
    const e = parseLetterForm({ ...ok, phone: "", email: " Pat@Example.COM " })
    expect(e.ok && e.form).toMatchObject({ phone: null, email: "pat@example.com" })
    const p = parseLetterForm(ok)
    expect(p.ok && p.form).toMatchObject({ phone: "+14085550100", email: null, name: "Pat Example" })
  })
  it("drops spam: the hidden trap box, a send faster than a person, links in the name", () => {
    expect(parseLetterForm({ ...ok, hp: "http://spam" })).toEqual({ ok: false, reason: "spam" })
    expect(parseLetterForm({ ...ok, elapsed_ms: 900 })).toEqual({ ok: false, reason: "spam" })
    expect(parseLetterForm({ name: "Pat", phone: "4085550100" })).toEqual({ ok: false, reason: "spam" }) // no timing at all
    expect(parseLetterForm({ ...ok, name: "Buy now www.spam.biz" })).toEqual({ ok: false, reason: "spam" })
    expect(parseLetterForm({ ...ok, details: "http://a http://b http://c" })).toEqual({ ok: false, reason: "spam" })
  })
  it("caps every field and keeps only known choices", () => {
    const r = parseLetterForm({ ...ok, details: "x".repeat(5000), timing: "6m", owner: "family", price: "$2.1M", best_time: "evenings", building: "125 Test St" })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.form.details).toHaveLength(1000)
    expect(r.form).toMatchObject({ timing: "In the next 6 months", owner: "Family of the owner", price: "$2.1M", best_time: "evenings", building: "125 Test St" })
    const odd = parseLetterForm({ ...ok, timing: "<script>", owner: "landlord" })
    expect(odd.ok && odd.form).toMatchObject({ timing: null, owner: null })
  })
  it("the curious form keeps only name, contact, building and the box", () => {
    const r = parseLetterForm({ ...ok, option: "curious", price: "$2M", timing: "now", owner: "owner", details: "4 units" })
    expect(r.ok && r.form).toMatchObject({ option: "curious", price: null, timing: null, owner: null, details: "4 units" })
  })
  it("plain lines for the card and the alert, flagging a different building", () => {
    const r = parseLetterForm({ ...ok, phone: "", email: "pat@example.com", building: "99 Other Ave", details: "rents 2,400 x4", price: "2.1M", owner: "owner" })
    if (!r.ok) throw new Error("expected ok")
    const lines = letterFormLines(r.form, "123 Test St")
    expect(lines[0]).toBe("From the letter page: wants a cash offer")
    expect(lines).toContain("Building: 99 Other Ave (the letter was about 123 Test St)")
    expect(lines).toContain("Price in mind: 2.1M")
    expect(lines).toContain("No phone given: reply by email")
  })
})

describe("form side effects", () => {
  it("makes a lead for an email-only form", async () => {
    const { store } = memoryStore()
    const { fx, forms } = fakeEffects()
    await send(store, fx, { ...ok, phone: "", email: "pat@example.com" })
    expect(forms).toHaveLength(1)
    expect(forms[0]).toMatchObject({ phone: null, email: "pat@example.com" })
  })
  it("spam and contact-less forms make nothing and claim nothing", async () => {
    const { store, claims, events } = memoryStore()
    const { fx, forms } = fakeEffects()
    await send(store, fx, { ...ok, hp: "x" })
    await send(store, fx, { ...ok, elapsed_ms: 10 })
    await send(store, fx, { ...ok, phone: "", email: "" })
    expect(forms).toHaveLength(0)
    expect(claims.size).toBe(0)
    expect(events).toHaveLength(3) // still stored, quietly
  })
  it(`at most ${LETTER_FORM_DAILY_CAP} leads per letter per day`, async () => {
    const { store } = memoryStore()
    const { fx, forms } = fakeEffects()
    for (let i = 0; i < 6; i++) await send(store, fx, { ...ok, name: `Pat ${i}` }, `visitor-${i}`)
    expect(forms).toHaveLength(LETTER_FORM_DAILY_CAP)
    expect(letterFormClaimKeys(false, DAY1)).toEqual(["form_submit:2027-01-20", "form_submit:2027-01-20:2", "form_submit:2027-01-20:3"])
  })
})

describe("county-record facts on the page", () => {
  it("cleans the vendor numbers and leaves blanks off", () => {
    expect(cleanFacts({ lot_sqft: "17771", building_sqft: 0, year_built: "1950", units: "", stories: "3" }))
      .toEqual({ lot_sqft: 17771, building_sqft: null, year_built: 1950, units: null, stories: 3 })
    expect(cleanFacts({ lot_sqft: "", building_sqft: null, year_built: "0", units: null, stories: null })).toBeNull()
    expect(cleanFacts({ year_built: 3000 })).toBeNull()
  })
  it("the letter's own unit count wins; map pin from the record", async () => {
    const { store } = memoryStore({ lot_sqft: 6000, units: 3, year_built: 1962 })
    const out = await scanPage(store, "abc1234", { enabled: false, check: async () => "none" }, DAY1)
    expect(out.status).toBe(200)
    if (out.status !== 200) return
    expect(out.body.facts).toEqual({ lot_sqft: 6000, building_sqft: null, year_built: 1962, units: 4, stories: null })
    expect(out.body.map).toEqual({ lat: 37.3, lng: -121.9 })
  })
  it("no facts and no units → no table", () => {
    const p = buildPagePayload({ record: { ...record, units: null, latitude: null, longitude: null }, parentCampaignId: null, test: false, optedOut: false, hasPhoto: false })
    expect(p.facts).toBeNull()
    expect(p.map).toBeNull()
  })
})

describe("letter thank-you email (Ryan 12-4)", async () => {
  const { letterThankYouEmail, letterSender } = await import("@/lib/websiteLead")
  it("offer: subject with the street, his wording, their typed name, the B line", () => {
    const m = letterThankYouEmail({ name: "pat example", street: "123 Test St", kind: "number", line: "(650) 680-3671" })
    expect(m.subject).toBe("We're working on your cash offer for 123 Test St")
    expect(m.body).toBe([
      "Hi Pat,", "",
      "Thanks for sending me the details on 123 Test St. I'm going over the information you shared, and you'll have a cash offer from me within 24 hours. If I have any questions before then, I'll reach out.",
      "", "If anything else comes to mind, just reply to this email, or call or text me at (650) 680-3671.", "", "Ryan LaRocca", "LRG Homes",
    ].join("\n"))
  })
  it("curious: recent sales within a few days", () => {
    const m = letterThankYouEmail({ name: "Pat", street: "123 Test St", kind: "curious", line: "(650) 680-3671" })
    expect(m.subject).toBe("Recent sales near 123 Test St")
    expect(m.body).toContain("I'm pulling recent sales of buildings like yours, and I'll send them over within a few days.")
  })
  it("sends only from our own domain", () => {
    expect(letterSender("RyanSVJ@lrghomes.com", "campaigns@lrghomes.com")).toEqual({ mailbox: "campaigns@lrghomes.com", address: "ryansvj@lrghomes.com" })
    expect(letterSender("someone@gmail.com", "campaigns@lrghomes.com")).toBeNull()
    expect(letterSender("ryansvj@lrghomes.com", "x@evil.com")).toEqual({ mailbox: "ryansvj@lrghomes.com", address: "ryansvj@lrghomes.com" })
  })
})
