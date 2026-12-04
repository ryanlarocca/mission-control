import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { NextRequest } from "next/server"
import type { ScanEventRow, ScanRecord } from "@/lib/scan"

// Letter scan endpoints (briefs/BRIEF_MF_JAN27_LIST_AND_SCAN_PAGE_2026-12-03.md, Task 2):
// route auth, unknown codes, test mode, the once-per-day alert rule and the
// second-device alert — the handlers run against an in-memory store with the
// same rules the Supabase store enforces (claims keyed per record). Made-up data only.

vi.mock("@/lib/leads", () => ({
  getLeadsClient: () => { throw new Error("no database in unit tests") },
  sendTelegramAlert: async () => true,
  normalizeE164: (s: string) => (/^\+?1?\d{10}$/.test(s.replace(/\D/g, "")) ? `+1${s.replace(/\D/g, "").slice(-10)}` : null),
}))
vi.mock("@vercel/functions", () => ({ waitUntil: () => {} }))
vi.mock("@/lib/dnc", () => ({ dncListFields: () => ({}) }))
vi.mock("@/lib/mailMatch", () => ({ linkMailRecordToCluster: async () => 0 }))

import { recordScanEvents, scanPage, websiteSecretOk, type ScanEffects, type ScanEventInsert, type ScanStore, type ScanCampaign } from "@/lib/scanServer"

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) Mobile/15E148 Safari/604.1"
const ANDROID = "Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/130.0 Mobile Safari/537.36"

const record: ScanRecord = {
  id: "00000000-0000-4000-8000-000000000001", campaign_id: "00000000-0000-4000-8000-0000000000aa",
  scan_code: "abc1234", printed_name: "Pat Example", owner_name: "EXAMPLE PAT", site_address: "123 Test St", site_city: "Sampletown",
  site_zip: "95000", parcel_number: "000-00-001", mail_address: "PO Box 9999", mail_city: "Elsewhere", mail_state: "NV", mail_zip: "89000",
  county: "Test", piece: "B", arm: "B", is_seed: false, owned_since: 1998, units: 4, latitude: null, longitude: null,
}

function memoryStore(opts: { firstDrop: string | null; seed?: boolean }) {
  const events: ScanEventInsert[] = []
  const claims = new Set<string>()
  const campaign: ScanCampaign = { id: record.campaign_id, parent_campaign_id: null, first_drop_date: opts.firstDrop }
  const rec = { ...record, is_seed: !!opts.seed }
  const store: ScanStore = {
    recordByCode: async code => (code.toLowerCase() === rec.scan_code ? rec : null),
    campaign: async id => (id === campaign.id ? campaign : null),
    visitorIds: async (id, isTest) => Array.from(new Set(events.filter(e => e.mail_record_id === id && e.is_test === isTest).map(e => e.visitor_id))),
    insertEvents: async rows => { events.push(...rows) },
    claim: async (id, key) => { const k = `${id}|${key}`; if (claims.has(k)) return false; claims.add(k); return true },
    release: async (id, key) => { claims.delete(`${id}|${key}`) },
    events: async id => events.filter(e => e.mail_record_id === id).map((e, i) => ({ ...e, id: i + 1 }) as ScanEventRow),
    linkedLead: async () => null,
    optedOut: async () => events.some(e => e.event === "optout"),
    photoStatus: async () => null,
    savePhotoStatus: async () => {},
  }
  return { store, events, claims }
}

function fakeEffects() {
  const alerts: string[] = []
  const dnc: string[] = []
  const leads: string[] = []
  const fx: ScanEffects = {
    alert: async text => { alerts.push(text); return true },
    addDoNotContact: async r => { dnc.push(r.id); return { ok: true, line: "🚫 added" } },
    createLead: async r => { leads.push(r.id); return { ok: true, line: "", alerted: true } },
  }
  return { fx, alerts, dnc, leads }
}

const body = (events: { event: string; detail?: Record<string, unknown> }[], visitor = "visitor-one", ua = IPHONE) => ({
  code: "ABC1234", visitor_id: visitor, session_id: "session-1", user_agent: ua, geo: { country: "US", region: "CA", city: "Sampletown" }, events,
})

const DAY1 = new Date("2027-01-20T18:00:00Z")
const DAY1_LATER = new Date("2027-01-21T06:00:00Z") // still Jan 20 in California
const DAY2 = new Date("2027-01-21T18:00:00Z")

async function send(store: ScanStore, fx: ScanEffects, b: unknown, now: Date) {
  const out = await recordScanEvents(store, b, fx, now)
  return { stored: out.stored, effects: await out.effects }
}

describe("route auth", () => {
  const prev = process.env.WEBSITE_FORM_SECRET
  beforeEach(() => { process.env.WEBSITE_FORM_SECRET = "test-secret-value" })
  afterEach(() => { process.env.WEBSITE_FORM_SECRET = prev })

  it("401 without the secret, or with the wrong one", async () => {
    const { GET: page } = await import("@/app/api/scan/page/route")
    const { POST: event } = await import("@/app/api/scan/event/route")
    const { GET: photo } = await import("@/app/api/scan/photo/route")
    const url = "https://mc.test/api/scan/page?code=abc1234"
    expect((await page(new NextRequest(url))).status).toBe(401)
    expect((await page(new NextRequest(url, { headers: { "x-website-secret": "wrong" } }))).status).toBe(401)
    expect((await photo(new NextRequest("https://mc.test/api/scan/photo?code=abc1234"))).status).toBe(401)
    expect((await event(new NextRequest("https://mc.test/api/scan/event", { method: "POST", body: "{}" }))).status).toBe(401)
  })
  it("fails closed when the server has no secret", () => {
    const h = new Headers({ "x-website-secret": "" })
    expect(websiteSecretOk(h, undefined)).toBe(false)
    expect(websiteSecretOk(new Headers({ "x-website-secret": "abc" }), "abc")).toBe(true)
    expect(websiteSecretOk(new Headers({ "x-website-secret": " abc " }), "abc")).toBe(true)
  })
  it("an authorized event call with a bad body is still a 204", async () => {
    const { POST: event } = await import("@/app/api/scan/event/route")
    const res = await event(new NextRequest("https://mc.test/api/scan/event", { method: "POST", body: "not json", headers: { "x-website-secret": "test-secret-value" } }))
    expect(res.status).toBe(204)
  })
})

describe("page", () => {
  const photoOff = { enabled: false, check: async () => "none" as const }
  it("unknown or malformed code → 404 { ok: false }", async () => {
    const { store } = memoryStore({ firstDrop: "2027-01-05" })
    expect(await scanPage(store, "zzz9999", photoOff, DAY1)).toEqual({ status: 404, body: { ok: false } })
    expect(await scanPage(store, "abc%", photoOff, DAY1)).toEqual({ status: 404, body: { ok: false } })
  })
  it("matches the code case-insensitively and says test before the drop", async () => {
    const { store } = memoryStore({ firstDrop: null })
    const out = await scanPage(store, "ABC1234", photoOff, DAY1)
    expect(out.status).toBe(200)
    if (out.status === 200) {
      expect(out.body.test).toBe(true)
      expect(out.body.has_photo).toBe(false)
      expect(JSON.stringify(out.body)).not.toContain("EXAMPLE PAT")
      expect(JSON.stringify(out.body)).not.toContain("PO Box 9999")
    }
  })
  it("has_photo only with the key on and metadata OK", async () => {
    const { store } = memoryStore({ firstDrop: "2027-01-05" })
    const out = await scanPage(store, "abc1234", { enabled: true, check: async () => "ok" }, DAY1)
    expect(out.status === 200 && out.body.has_photo).toBe(true)
  })
})

describe("events", () => {
  it("unknown code and bots store nothing", async () => {
    const { store, events } = memoryStore({ firstDrop: "2027-01-05" })
    const { fx, alerts } = fakeEffects()
    expect((await send(store, fx, { ...body([{ event: "scan" }]), code: "nope999" }, DAY1)).stored).toBe(0)
    expect((await send(store, fx, body([{ event: "scan" }], "visitor-one", "Slackbot-LinkExpanding 1.0"), DAY1)).stored).toBe(0)
    expect(events).toHaveLength(0)
    expect(alerts).toHaveLength(0)
  })

  it("first scan alerts once ever; video_complete once per Pacific day", async () => {
    const { store, events } = memoryStore({ firstDrop: "2027-01-05" })
    const { fx, alerts } = fakeEffects()
    await send(store, fx, body([{ event: "scan" }, { event: "video_complete" }]), DAY1)
    expect(alerts).toHaveLength(2)
    expect(alerts[0]).toContain("Letter scanned")
    expect(alerts[0]).toContain("first scan")
    expect(alerts[0]).toContain("Pat Example")
    expect(alerts[0]).not.toMatch(/^TEST/)
    await send(store, fx, body([{ event: "scan" }, { event: "video_complete" }]), DAY1_LATER)
    expect(alerts).toHaveLength(2)
    await send(store, fx, body([{ event: "scan" }, { event: "video_complete" }]), DAY2)
    expect(alerts).toHaveLength(3)
    expect(alerts[2]).toContain("watched the whole video")
    expect(events.every(e => !e.is_test)).toBe(true)
    expect(events).toHaveLength(6)
  })

  it("a second device alerts; the same device again does not", async () => {
    const { store } = memoryStore({ firstDrop: "2027-01-05" })
    const { fx, alerts } = fakeEffects()
    await send(store, fx, body([{ event: "scan" }], "visitor-one"), DAY1)
    await send(store, fx, body([{ event: "page_view" }], "visitor-one"), DAY1)
    expect(alerts).toHaveLength(1)
    const r = await send(store, fx, body([{ event: "scan" }], "visitor-two", ANDROID), DAY1)
    expect(r.effects.map(e => e.kind)).toEqual(["first_scan", "new_device"])
    expect(alerts).toHaveLength(2)
    expect(alerts[1]).toContain("another device (2 devices now)")
    await send(store, fx, body([{ event: "page_view" }], "visitor-two", ANDROID), DAY1)
    expect(alerts).toHaveLength(2)
  })

  it("opt-out and form submit: do-not-contact write and lead for real letters", async () => {
    const { store } = memoryStore({ firstDrop: "2027-01-05" })
    const { fx, alerts, dnc, leads } = fakeEffects()
    await send(store, fx, body([{ event: "optout" }, { event: "form_submit", detail: { phone: "(408) 555-0100", option: "number" } }]), DAY1)
    expect(dnc).toEqual([record.id])
    expect(leads).toEqual([record.id])
    // The opt-out alert, and no second alert for the form (the website-form intake alerts).
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toContain("taken off the list")
    expect(await scanPage(store, "abc1234", { enabled: false, check: async () => "none" }, DAY1)).toMatchObject({ body: { opted_out: true } })
  })

  it("test mode (before the drop, or a seed): TEST alerts, no do-not-contact, no lead", async () => {
    for (const s of [memoryStore({ firstDrop: "2027-02-01" }), memoryStore({ firstDrop: null }), memoryStore({ firstDrop: "2027-01-05", seed: true })]) {
      const { fx, alerts, dnc, leads } = fakeEffects()
      await send(s.store, fx, body([{ event: "scan" }, { event: "optout" }, { event: "form_submit", detail: { phone: "4085550100" } }]), DAY1)
      expect(s.events.every(e => e.is_test)).toBe(true)
      expect(alerts).toHaveLength(3)
      expect(alerts.every(a => a.startsWith("TEST · "))).toBe(true)
      expect(dnc).toEqual([])
      expect(leads).toEqual([])
    }
  })

  it("test scans don't use up the real first-scan alert", async () => {
    const { store } = memoryStore({ firstDrop: "2027-01-21" })
    const { fx, alerts } = fakeEffects()
    await send(store, fx, body([{ event: "scan" }]), DAY1) // Jan 20: test
    await send(store, fx, body([{ event: "scan" }]), DAY2) // Jan 21: started
    expect(alerts).toHaveLength(2)
    expect(alerts[0]).toMatch(/^TEST · /)
    expect(alerts[1]).not.toMatch(/^TEST/)
  })

  it("a failed Telegram send frees the claim so the next event retries", async () => {
    const { store } = memoryStore({ firstDrop: "2027-01-05" })
    const { fx, alerts } = fakeEffects()
    let fail = true
    const flaky: ScanEffects = { ...fx, alert: async t => { if (fail) return false; alerts.push(t); return true } }
    await send(store, flaky, body([{ event: "scan" }]), DAY1)
    fail = false
    await send(store, flaky, body([{ event: "scan" }]), DAY1)
    expect(alerts).toHaveLength(1)
  })
})
