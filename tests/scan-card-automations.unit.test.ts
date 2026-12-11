import { describe, expect, it, vi } from "vitest"
import { createRequire } from "node:module"
import { NextRequest } from "next/server"
import type { ScanEventRow, ScanRecord } from "@/lib/scan"
import { memorySupabase, type MemoryDb } from "./fixtures/memorySupabase"

// "A scan makes a card" (owner, 2026-12-06): the card made from a scanned
// letter is quiet — never on Follow Ups (until a check-back date, ON that
// date), no drip, no autopilot, no judge, never counted by Campaign
// Performance, never a timestamp for the status rules, never the seller a
// contract finds by address — and the event handler makes exactly one per
// letter, only for real (non-test) letters. Made-up people and numbers only.

const current: { db: MemoryDb | null } = { db: null }
vi.mock("@/lib/leads", async (orig) => ({
  ...(await orig<typeof import("@/lib/leads")>()),
  getLeadsClient: () => {
    if (!current.db) throw new Error("no db")
    return current.db.sb
  },
  sendTelegramAlert: async () => true,
}))

import { recordScanEvents, SCAN_CARD_CLAIM, type ScanEffects, type ScanEventInsert, type ScanStore } from "@/lib/scanServer"
import { applyCheckback, applyCheckbackContact, ensureScanCard, linkedCard, markScanCardsDnc, scanCardInsert } from "@/lib/scanCard"
import { computeCampaignCounts, type PerfRow } from "@/lib/campaignPerf"
import { decideCooling, decideQuietMove, type ClusterRow } from "@/lib/leadStatus"
import { findLeadForContract } from "@/lib/deals"

const require = createRequire(import.meta.url)

const JAN = "00000000-0000-4000-8000-00000000aaa0"
const REC = "00000000-0000-4000-8000-000000000001"
const LINE_B = "+16506803671"
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) Mobile/15E148 Safari/604.1"
const DAY1 = new Date("2027-01-20T18:00:00Z")
const DAY2 = new Date("2027-01-21T18:00:00Z")

const record: ScanRecord = {
  id: REC, campaign_id: JAN, scan_code: "abc1234", printed_name: "Pat Example", owner_name: "EXAMPLE PAT",
  site_address: "123 Test St", site_city: "Sampletown", site_zip: "95000", parcel_number: "000-00-001",
  mail_address: "PO Box 9999", mail_city: "Elsewhere", mail_state: "NV", mail_zip: "89000", county: "Test",
  piece: "B", arm: "B", is_seed: false, owned_since: 1998, units: 4, latitude: null, longitude: null,
}

function newDb(leads: Record<string, unknown>[] = []) {
  return memorySupabase({
    campaigns: [{ id: JAN, parent_campaign_id: null, piece: null }],
    mail_records: [{ ...record, site_street_norm: "123 TEST ST", site_city_norm: "SAMPLETOWN" }],
    leads,
  })
}

// ── The event handler, wired to lib/scanCard on the in-memory database ──

function harness(firstDrop: string | null, opts: { seed?: boolean; leads?: Record<string, unknown>[]; cardLeadId?: string } = {}) {
  const db = newDb(opts.leads ?? [])
  current.db = db
  const events: ScanEventInsert[] = []
  const claims = new Set<string>()
  const rec = { ...record, is_seed: !!opts.seed, card_lead_id: opts.cardLeadId ?? null }
  const store: ScanStore = {
    recordByCode: async code => (code === rec.scan_code ? rec : null),
    campaign: async () => ({ id: JAN, parent_campaign_id: null, first_drop_date: firstDrop }),
    visitorIds: async (id, isTest) => Array.from(new Set(events.filter(e => e.mail_record_id === id && e.is_test === isTest).map(e => e.visitor_id))),
    insertEvents: async rows => { events.push(...rows) },
    claim: async (id, key) => { const k = `${id}|${key}`; if (claims.has(k)) return false; claims.add(k); return true },
    release: async (id, key) => { claims.delete(`${id}|${key}`) },
    events: async id => events.filter(e => e.mail_record_id === id).map((e, i) => ({ ...e, id: i + 1 }) as ScanEventRow),
    linkedLead: async id => {
      const c = await linkedCard(db.sb, id)
      return c ? { id: c.id, caller_phone: c.caller_phone, name: c.name, scan_only: c.scan_only } : null
    },
    optedOut: async (_r, isTest) => events.some(e => e.event === "optout" && e.is_test === isTest),
    photoStatus: async () => null,
    savePhotoStatus: async () => {},
  }
  const alerts: { text: string; about: string | null }[] = []
  const calls = { scanCard: 0, dnc: 0 }
  const stamped: string[] = []
  const fx: ScanEffects = {
    markScanned: async r => { stamped.push(r.id); return 1 },
    alert: async (text, lead) => { alerts.push({ text, about: lead?.id ?? null }); return true },
    addDoNotContact: async () => { calls.dnc++; return { ok: true, line: "🚫 added" } },
    createLead: async () => ({ ok: true, line: "", alerted: true }),
    scanCard: async (r, o) => { calls.scanCard++; return ensureScanCard(db.sb, r, o) },
    checkback: (r, when, now, o) => applyCheckback(db.sb, r, when, now, o),
    checkbackContact: (r, c, now, o) => applyCheckbackContact(db.sb, r, c, now, o),
    markScanCardsDnc: r => markScanCardsDnc(db.sb, r.id),
    markCardDnc: async lead => {
      const { error } = await db.sb.from("leads").update({ is_dnc: true, status: "dead" }).or(`id.eq.${lead.id}${lead.caller_phone ? `,caller_phone.eq.${lead.caller_phone}` : ""}`)
      return !error
    },
  }
  const send = async (evs: { event: string; detail?: Record<string, unknown> }[], now: Date, visitor = "visitor-one") => {
    const out = await recordScanEvents(store, { code: "abc1234", visitor_id: visitor, session_id: "session-1", user_agent: IPHONE, events: evs }, fx, now)
    return out.effects
  }
  return { db, send, alerts, calls, claims, events, stamped }
}

describe("the event handler makes the card", () => {
  it("a real first scan makes ONE card; more scans, days and devices add nothing", async () => {
    const h = harness("2027-01-05")
    await h.send([{ event: "scan" }], DAY1)
    await h.send([{ event: "scan" }], DAY2)
    await h.send([{ event: "scan" }], DAY2, "visitor-two")
    expect(h.db.tables.leads).toHaveLength(1)
    expect(h.db.tables.leads[0]).toMatchObject({ lead_type: "scan", mail_record_id: REC, caller_phone: null })
    expect(h.calls.scanCard).toBe(1)
    // The first alert says the card was made, is about the card, and doesn't call it "already a card".
    expect(h.alerts[0].text).toContain("Card made from the letter")
    expect(h.alerts[0].about).toBe(h.db.tables.leads[0].id)
    expect(h.alerts.map(a => a.text).join("\n")).not.toContain("is already a card")
    expect(h.alerts.map(a => a.text).join("\n")).not.toContain("Already a card")
  })

  it("the scanned stamp: every real scan stamps the master list (new owner or known card), once a day; test scans never", async () => {
    const h = harness("2027-01-05")
    await h.send([{ event: "scan" }], DAY1)
    await h.send([{ event: "scan" }], DAY1, "visitor-two")
    await h.send([{ event: "scan" }], DAY2)
    expect(h.stamped).toEqual([REC, REC])
    const warm = harness("2027-01-05", { cardLeadId: "past-1", leads: [
      { id: "past-1", lead_type: "call", caller_phone: "+14085550101", status: "nurture", created_at: "2026-05-01T18:00:00Z" },
    ] })
    await warm.send([{ event: "scan" }], DAY1)
    expect(warm.stamped).toEqual([REC])
    for (const [drop, seed] of [[null, false], ["2027-02-01", false], ["2027-01-05", true]] as const) {
      const t = harness(drop, { seed })
      await t.send([{ event: "scan" }], DAY1)
      expect(t.stamped).toEqual([])
    }
  })

  it("test scans (seed letter, no first drop date, before the drop) never make a card", async () => {
    for (const [drop, seed] of [[null, false], ["2027-02-01", false], ["2027-01-05", true]] as const) {
      const h = harness(drop, { seed })
      await h.send([{ event: "scan" }, { event: "checkback", detail: { when: "6m" } }, { event: "checkback_contact", detail: { when: "6m", name: "Pat", phone: "4085550134", elapsed_ms: 9000 } }, { event: "optout" }], DAY1)
      expect(h.db.tables.leads).toHaveLength(0)
      expect(h.calls).toEqual({ scanCard: 0, dnc: 0 })
      expect(h.alerts.every(a => a.text.startsWith("TEST · "))).toBe(true)
      expect(h.alerts.some(a => a.text.includes("left their details"))).toBe(true)
    }
  })

  it("take me off: no card is made by the opt-out, and an existing scan card is marked do-not-contact", async () => {
    const off = harness("2027-01-05")
    await off.send([{ event: "optout" }], DAY1)
    expect(off.db.tables.leads).toHaveLength(0)
    expect(off.calls.dnc).toBe(1)
    // Scanning after opting out makes no card either.
    await off.send([{ event: "scan" }], DAY2)
    expect(off.db.tables.leads).toHaveLength(0)

    const h = harness("2027-01-05")
    await h.send([{ event: "scan" }], DAY1)
    await h.send([{ event: "optout" }], DAY1)
    expect(h.db.tables.leads).toHaveLength(1)
    expect(h.db.tables.leads[0]).toMatchObject({ is_dnc: true, status: "dead" })
    expect(h.alerts.at(-1)?.text).toContain("letter card is marked do-not-contact")
  })

  it("take me off on a letter written to a known card (warm letter): their whole card goes do-not-contact", async () => {
    const h = harness("2027-01-05", { cardLeadId: "past-1", leads: [
      { id: "past-1", lead_type: "call", caller_phone: "+14085550101", status: "nurture", created_at: "2026-05-01T18:00:00Z" },
      { id: "past-2", lead_type: "sms", caller_phone: "+14085550101", status: "nurture", created_at: "2026-05-02T18:00:00Z" },
    ] })
    await h.send([{ event: "scan" }], DAY1)
    expect(h.db.tables.leads).toHaveLength(2)
    expect(h.db.tables.leads.every(l => l.mail_record_id === REC)).toBe(true)
    expect(h.alerts[0].about).toBe("past-2")
    await h.send([{ event: "optout" }], DAY1)
    expect(h.db.tables.leads.every(l => l.is_dnc === true && l.status === "dead")).toBe(true)
    expect(h.calls.dnc).toBe(1)
    expect(h.alerts.at(-1)?.text).toContain("Their card is marked do-not-contact too")
  })

  it("check-back chip: card + follow-up date; the mini form puts their number on the card, with an alert", async () => {
    const h = harness("2027-01-05")
    await h.send([{ event: "scan" }, { event: "checkback", detail: { when: "3m" } }], DAY1)
    expect(h.db.tables.leads[0]).toMatchObject({ recommended_followup_date: "2027-04-20", followup_reason: "Asked on the letter page to hear back in 3 months" })
    await h.send([{ event: "checkback_contact", detail: { when: "3m", name: "Lee Example", phone: "(408) 555-0177", note: "After the lease", elapsed_ms: 9000 } }], DAY1)
    expect(h.db.tables.leads).toHaveLength(1)
    expect(h.db.tables.leads[0]).toMatchObject({ caller_phone: "+14085550177", name: "Lee Example" })
    const alert = h.alerts.at(-1)!
    expect(alert.text).toContain("left their details to hear back in 3 months")
    expect(alert.text).toContain("Lee Example")
    expect(alert.text).not.toMatch(/^TEST/)
    expect(alert.about).toBe(h.db.tables.leads[0].id)
  })

  it("check-back alone (no scan event in the batch) still makes the card", async () => {
    const h = harness("2027-01-05")
    await h.send([{ event: "checkback", detail: { when: "1y" } }], DAY1)
    expect(h.db.tables.leads).toHaveLength(1)
    expect(h.db.tables.leads[0].recommended_followup_date).toBe("2028-01-20")
  })

  it("the mini form: junk is stored only; at most 3 a day per letter make changes", async () => {
    const h = harness("2027-01-05")
    const junk = await h.send([{ event: "checkback_contact", detail: { when: "6m", name: "x", hp: "filled", elapsed_ms: 9000 } }], DAY1)
    expect(junk).toEqual([{ kind: "checkback_contact", claimed: false, alerted: false }])
    expect(h.db.tables.leads).toHaveLength(0)
    for (let i = 0; i < 4; i++) await h.send([{ event: "checkback_contact", detail: { when: "6m", note: `note ${i}`, elapsed_ms: 9000 } }], DAY1)
    expect(h.alerts.filter(a => a.text.includes("left their details"))).toHaveLength(3)
    expect(String(h.db.tables.leads[0].message)).not.toContain("note 3")
  })

  it("the card claim is once ever (not per day)", async () => {
    const h = harness("2027-01-05")
    await h.send([{ event: "scan" }], DAY1)
    expect(h.claims.has(`${REC}|${SCAN_CARD_CLAIM}`)).toBe(true)
  })
})

// ── Every worklist / automation that walks leads skips the scan card ─────

const scanRow = (over: Record<string, unknown> = {}) => ({ id: "scan-1", created_at: "2027-01-20T17:00:00Z", ...scanCardInsert(record, JAN), is_dnc: false, use_personal_cell: false, ...over })

describe("Follow Ups (the real route on the in-memory database)", () => {
  const GET = async () => {
    const { GET } = await import("@/app/api/follow-ups/route")
    const res = await GET(new NextRequest("https://mc.test/api/follow-ups"))
    return (await res.json()) as { rows: { name?: string; primary?: { due?: string } }[]; error?: string }
  }

  it("a scan-only card is not on Follow Ups", async () => {
    current.db = newDb([scanRow()])
    const out = await GET()
    expect(out.error).toBeUndefined()
    expect(out.rows).toHaveLength(0)
  })

  it("a check-back card shows ON its date, not before", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      current.db = newDb([scanRow({ recommended_followup_date: "2027-04-20", followup_reason: "Asked on the letter page to hear back in 3 months", caller_phone: "+14085550177" })])
      vi.setSystemTime(new Date("2027-04-19T18:00:00Z"))
      expect((await GET()).rows).toHaveLength(0)
      vi.setSystemTime(new Date("2027-04-20T18:00:00Z"))
      const on = await GET()
      expect(on.rows).toHaveLength(1)
      expect(on.rows[0].primary?.due).toBe("2027-04-20")
    } finally {
      vi.useRealTimers()
    }
  })

  it("once they call, the card behaves like any lead (the call's follow-up shows)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      vi.setSystemTime(new Date("2027-01-21T18:00:00Z"))
      current.db = newDb([
        scanRow({ caller_phone: "+14085550100" }),
        { id: "call-1", created_at: "2027-01-21T17:00:00Z", lead_type: "call", caller_phone: "+14085550100", twilio_number: LINE_B, status: "new", mail_record_id: REC, recommended_followup_date: "2027-01-21", followup_reason: "Call back", is_dnc: false },
      ])
      expect((await GET()).rows).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("Mac mini sweeps", () => {
  it("the judge's sweep never picks a phone whose only rows are scan rows", async () => {
    const { dueNow } = require("../scripts/judge.js")
    const recent = new Date(Date.now() - 3600_000).toISOString()
    const db = newDb([scanRow({ caller_phone: "+14085550177", created_at: recent })])
    expect(await dueNow(db.sb)).toEqual([])
    db.tables.leads.push({ id: "call-1", created_at: recent, lead_type: "call", caller_phone: "+14085550177", twilio_number: LINE_B })
    expect(await dueNow(db.sb)).toEqual([{ phone: "+14085550177" }])
  })

  it("the drip engine and autopilot passes never select it", async () => {
    const { fetchEligibleLeads } = require("../scripts/drip-engine.js")
    const { fetchAutopilotLeads } = require("../scripts/autopilot.js")
    const db = newDb([scanRow(), scanRow({ id: "scan-2", caller_phone: "+14085550177", recommended_followup_date: "2027-04-20" })])
    expect(await fetchEligibleLeads(db.sb)).toEqual([])
    expect(await fetchAutopilotLeads(db.sb)).toEqual([])
  })

  // The explicit guard (scripts/scan-only.js): a check-back card that HAS a
  // phone, even one somehow stamped for the drip or autopilot, gets nothing
  // until the person calls, texts or sends the offer form themselves.
  const PHONE = "+14085550177"
  const stamped = (over: Record<string, unknown> = {}) => scanRow({
    caller_phone: PHONE, recommended_followup_date: "2027-04-20", followup_reason: "Asked on the letter page to hear back in 3 months",
    status: "new", is_junk: false, is_dnc: false, use_personal_cell: false, last_drip_sent_at: "2027-01-20T17:00:00Z", ...over,
  })

  it("drip engine: a stamped check-back card with a phone is skipped; their own call makes them a normal drip lead", async () => {
    const { fetchEligibleLeads } = require("../scripts/drip-engine.js")
    const db = newDb([stamped({ drip_campaign_type: "direct_mail_call", drip_touch_number: null })])
    expect(await fetchEligibleLeads(db.sb)).toEqual([])
    db.tables.leads.push({ id: "call-1", created_at: "2027-04-21T18:00:00Z", lead_type: "call", caller_phone: PHONE, twilio_number: LINE_B, status: "new", is_junk: false, is_dnc: false, use_personal_cell: false, drip_campaign_type: "direct_mail_call", last_drip_sent_at: "2027-04-21T18:00:00Z" })
    expect((await fetchEligibleLeads(db.sb)).map((l: { id: string }) => l.id)).toEqual(["call-1"])
  })

  it("drip engine: a scan card with an email (no phone) is skipped too", async () => {
    const { fetchEligibleLeads } = require("../scripts/drip-engine.js")
    const db = newDb([stamped({ caller_phone: null, email: "owner@example.com", drip_campaign_type: "direct_mail_call" })])
    expect(await fetchEligibleLeads(db.sb)).toEqual([])
  })

  it("autopilot: a check-back card enrolled by mistake is never selected; after their text it is", async () => {
    const { fetchAutopilotLeads } = require("../scripts/autopilot.js")
    const db = newDb([stamped({ drip_campaign_type: "autopilot", autopilot_done_at: null })])
    expect(await fetchAutopilotLeads(db.sb)).toEqual([])
    db.tables.leads.push({ id: "sms-1", created_at: "2027-04-21T18:00:00Z", lead_type: "sms", caller_phone: PHONE, twilio_number: LINE_B, status: "new" })
    expect((await fetchAutopilotLeads(db.sb)).map((l: { id: string }) => l.id)).toEqual(["scan-1"])
  })

  it("autopilot send-time backstop + the shared rule", () => {
    const { isScanOnlyCluster } = require("../scripts/scan-only.js")
    expect(isScanOnlyCluster([{ lead_type: "scan" }])).toBe(true)
    expect(isScanOnlyCluster([{ lead_type: "scan" }, { lead_type: "form" }])).toBe(false)
    expect(isScanOnlyCluster([])).toBe(false)
    const src = require("node:fs").readFileSync("scripts/autopilot.js", "utf8") as string
    // Checked inside the send loop, before anything is written or sent.
    expect(src.indexOf("if (isScanOnlyCluster(rows))")).toBeGreaterThan(src.indexOf("const rows = await clusterRows(sb, lead)"))
    expect(src.indexOf("if (isScanOnlyCluster(rows))")).toBeLessThan(src.indexOf("// 1. Killed elsewhere"))
  })

  it("the judge never rules on (or sets a follow-up for) a phone whose rows are all scan rows", async () => {
    const { judgePhone } = require("../scripts/judge.js")
    const db = newDb([stamped()])
    expect(await judgePhone(db.sb, {}, PHONE, { write: true })).toEqual({ phone: PHONE, skipped: "scan_only" })
    expect(db.writes.filter(([t]) => t === "leads" || t === "lead_verdicts")).toEqual([])
  })

  it("Follow Ups: the check-back card with a phone shows on its date only", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      current.db = newDb([stamped({ status: "nurture" })])
      const { GET } = await import("@/app/api/follow-ups/route")
      const rows = async () => ((await (await GET(new NextRequest("https://mc.test/api/follow-ups"))).json()) as { rows: unknown[] }).rows
      vi.setSystemTime(new Date("2027-01-21T18:00:00Z"))
      expect(await rows()).toHaveLength(0)
      vi.setSystemTime(new Date("2027-04-19T18:00:00Z"))
      expect(await rows()).toHaveLength(0)
      vi.setSystemTime(new Date("2027-04-20T18:00:00Z"))
      expect(await rows()).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("counts and rules", () => {
  const perf = (p: Partial<PerfRow>): PerfRow => ({
    id: "x", created_at: "2027-01-20T18:00:00Z", name: null, property_address: null, campaign_id: JAN, campaign_via: null,
    caller_phone: null, email: null, gmail_thread_id: null, twilio_number: null, lead_type: "scan",
    is_junk: false, is_dnc: false, offer_verbalized_at: null, offer_amount: null, deal_closed_at: null, deal_value: null,
    became_lead_at: null, appointment_at: null, pending_at: null, ...p,
  })

  it("Campaign Performance: a scan-only card is not a response; the call that follows counts once", () => {
    expect(computeCampaignCounts([perf({ id: "s" })], id => id).byCampaign.size).toBe(0)
    const { byCampaign } = computeCampaignCounts([
      perf({ id: "s", caller_phone: "+14085550100" }),
      perf({ id: "c", caller_phone: "+14085550100", lead_type: "call", twilio_number: LINE_B, created_at: "2027-01-21T18:00:00Z" }),
    ], id => id)
    expect(byCampaign.get(JAN)?.responses).toBe(1)
  })

  it("status rules: the scan row is neither the person talking nor Ryan reaching out", () => {
    const now = Date.parse("2027-03-20T18:00:00Z")
    const base: ClusterRow = { id: "c", created_at: "2027-01-21T18:00:00Z", twilio_number: LINE_B, caller_phone: "+14085550100", email: null, status: "active", lead_type: "call" }
    const scan: ClusterRow = { id: "s", created_at: "2027-01-25T18:00:00Z", twilio_number: null, caller_phone: "+14085550100", email: null, status: "nurture", lead_type: "scan" }
    const facts = { current: "active" as const, isDnc: false, dealLocked: false, hasMilestone: false }
    // Without Ryan ever reaching out the quiet rule leaves them alone — the scan row isn't outreach.
    expect(decideQuietMove([base, scan], facts as never, now)).toBeNull()
    // Temperature cooling counts silence from their call, not from the scan row.
    const warm = { ...base, temperature: "warm" as const }
    const withScan = decideCooling([warm, scan], now)
    const without = decideCooling([warm], now)
    expect(withScan).toEqual(without)
  })

  it("a contract never attaches to a scan card by address alone", async () => {
    const db = newDb([scanRow()])
    expect(await findLeadForContract(db.sb, { sellers: [], propertyAddress: "123 Test St, Sampletown, CA" })).toBeNull()
    db.tables.leads.push({ id: "call-1", created_at: "2027-01-21T18:00:00Z", lead_type: "call", caller_phone: "+14085550100", twilio_number: LINE_B, property_address: "123 Test St, Sampletown" })
    expect((await findLeadForContract(db.sb, { sellers: [], propertyAddress: "123 Test St, Sampletown, CA" }))?.id).toBe("call-1")
  })
})
