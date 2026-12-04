import { afterEach, describe, expect, it, vi } from "vitest"
import type { SupabaseClient } from "@supabase/supabase-js"
import { autoLinkMailRecord, findHouseOnList, pickAcrossLists, pickHouseAcrossLists, startedLists, type MailRecordLite } from "@/lib/mailMatch"
import { planMailCredit, planRecordFills, STRONG_LINK_METHODS, WEBSITE_LINE, type CreditCampaign, type CreditRecord, type CreditRow } from "@/lib/mailCredit"
import { resolveIntakeStatus } from "@/lib/leads"

// Second mailing list (briefs/BRIEF_MF_JAN27_LIST_AND_SCAN_PAGE_2026-12-03.md,
// Task 1). Made-up people and addresses throughout.
//
// The hard requirement: a list whose campaign has not started changes
// nothing. The "not started" tests below run today's scenarios with the
// January list loaded and pin the decisions to what they were without it.

const Q4 = "q4-parent"
const Q4A = "q4-a"
const Q4B = "q4-b"
const JAN = "jan-parent"
const JANA = "jan-a"
const JANB = "jan-b"
const Q4_START = "2026-10-27"
const JAN_START = "2027-01-12"

function camps(janStart: string | null): Map<string, CreditCampaign> {
  return new Map<string, CreditCampaign>([
    [Q4, { id: Q4, name: "NOO Q4 2026", parent_campaign_id: null, piece: null, drop_date: "2026-10-08", first_drop_date: Q4_START }],
    [Q4A, { id: Q4A, name: "NOO Q4 2026 — A (bullets)", parent_campaign_id: Q4, piece: "A", drop_date: "2026-10-08", first_drop_date: null }],
    [Q4B, { id: Q4B, name: "NOO Q4 2026 — B (prose)", parent_campaign_id: Q4, piece: "B", drop_date: "2026-10-08", first_drop_date: null }],
    [JAN, { id: JAN, name: "MF January 2027", parent_campaign_id: null, piece: null, drop_date: null, first_drop_date: janStart }],
    [JANA, { id: JANA, name: "MF January 2027 — A", parent_campaign_id: JAN, piece: "A", drop_date: null, first_drop_date: null }],
    [JANB, { id: JANB, name: "MF January 2027 — B", parent_campaign_id: JAN, piece: "B", drop_date: null, first_drop_date: null }],
  ])
}
const withoutJan = (m: Map<string, CreditCampaign>) => new Map(Array.from(m).filter(([k]) => ![JAN, JANA, JANB].includes(k)))

let n = 0
function row(p: Partial<CreditRow>): CreditRow {
  return { id: `l${++n}`, created_at: "2026-11-04T18:00:00Z", twilio_number: WEBSITE_LINE, lead_type: "call", campaign_id: null, campaign_via: null, status: "new", is_dnc: false, credit_record_id: null, ...p }
}

const REC_Q4: CreditRecord = { id: "rec-q4", campaign_id: Q4, piece: "B", arm: "A", is_seed: false }
const REC_JAN: CreditRecord = { id: "rec-jan", campaign_id: JAN, piece: "A", arm: "A", is_seed: false }

describe("mailer credit with a second list loaded", () => {
  it("a Q4 person's credit is byte-for-byte the same with the January list loaded but not started", () => {
    const form = row({ lead_type: "form", created_at: "2026-11-02T18:11:00Z", campaign_id: Q4B, campaign_via: "match" })
    const call = row({ created_at: "2026-11-04T17:50:00Z" })
    const text = row({ lead_type: "sms", created_at: "2026-11-04T22:16:00Z", status: "dead" })
    const outbound = row({ twilio_number: null, created_at: "2026-11-04T00:33:00Z", status: "contacted" })
    const rows = [form, call, text, outbound]
    const today = planMailCredit({ rows, record: REC_Q4, method: "auto_address", campaigns: withoutJan(camps(null)) })
    const loaded = planMailCredit({ rows, record: REC_Q4, method: "auto_address", campaigns: camps(null) })
    expect(loaded).toEqual(today)
    expect(today.updates.map(u => u.id).sort()).toEqual([call.id, text.id].sort())
  })

  it("a record on a list that hasn't started earns nothing (scanned or hand-picked before the drop)", () => {
    const call = row({ created_at: "2026-12-20T18:00:00Z" })
    for (const method of ["manual", "auto_code"]) {
      const plan = planMailCredit({ rows: [call], record: REC_JAN, method, campaigns: camps(null) })
      expect(plan.skip).toBe("not_started")
      expect(plan.updates).toEqual([])
      expect(plan.recordFills).toEqual([]) // nobody is in the January family yet
    }
  })

  it("auto_code (scanned their own letter) is a strong link and credits once the mailing has started", () => {
    expect(STRONG_LINK_METHODS.has("auto_code")).toBe(true)
    const call = row({ created_at: "2027-01-20T18:00:00Z" })
    const plan = planMailCredit({ rows: [call], record: REC_JAN, method: "auto_code", campaigns: camps(JAN_START) })
    expect(plan.skip).toBeNull()
    expect(plan.targetId).toBe(JANA)
    expect(plan.updates).toEqual([{ id: call.id, campaign_id: JANA, campaign_via: "match" }])
  })

  it("the old list keeps its responders: after the person moves to January, only rows from January's start are re-credited", () => {
    // Answered Q4 in November (credited, pinned to the Q4 record), then
    // called the website number in January after the January list started.
    const nov = row({ created_at: "2026-11-10T18:00:00Z", campaign_id: Q4B, campaign_via: "match", credit_record_id: REC_Q4.id })
    const novLine = row({ created_at: "2026-11-11T18:00:00Z", twilio_number: "+14084188450", campaign_id: Q4B, campaign_via: "line", credit_record_id: REC_Q4.id })
    const jan = row({ created_at: "2027-01-20T18:00:00Z" })
    const plan = planMailCredit({ rows: [nov, novLine, jan], record: REC_JAN, method: "auto_address", campaigns: camps(JAN_START) })
    expect(plan.updates).toEqual([{ id: jan.id, campaign_id: JANA, campaign_via: "match" }])
    // The November rows keep campaign Q4-B and their pin to the Q4 record.
    expect(plan.recordFills).toEqual([])
    expect(plan.newlyCredited).toBe(true)
  })

  it("rows credited before the migration get pinned to the record of their own list, never another list's", () => {
    const q4row = row({ created_at: "2026-11-10T18:00:00Z", campaign_id: Q4B, campaign_via: "line", credit_record_id: null })
    const janRow = row({ created_at: "2027-01-20T18:00:00Z", campaign_id: JANA, campaign_via: "line", credit_record_id: null })
    expect(planRecordFills([q4row, janRow], REC_Q4, "auto_address", camps(JAN_START))).toEqual([q4row.id])
    expect(planRecordFills([q4row, janRow], REC_JAN, "auto_address", camps(JAN_START))).toEqual([janRow.id])
    // A weak link never pins a row.
    expect(planRecordFills([q4row], REC_Q4, "auto_mail_address", camps(JAN_START))).toEqual([])
    // Not read (deploy before the migration): left alone.
    const { credit_record_id: _c, ...legacy } = q4row
    expect(planRecordFills([legacy as CreditRow], REC_Q4, "auto_address", camps(JAN_START))).toEqual([])
  })

  it("Ryan's manual pick re-pins rows of the same list (a wrong house corrected), never another list's", () => {
    const wrong = row({ campaign_id: Q4B, campaign_via: "line", credit_record_id: "rec-q4-wrong-house" })
    const otherList = row({ campaign_id: JANA, campaign_via: "line", credit_record_id: "rec-jan-x" })
    expect(planRecordFills([wrong, otherList], REC_Q4, "manual", camps(JAN_START))).toEqual([wrong.id])
    expect(planRecordFills([wrong, otherList], REC_Q4, "auto_address", camps(JAN_START))).toEqual([])
  })
})

// ── Picking between lists (pure) ────────────────────────────────────────────

function rec(p: Partial<MailRecordLite> & { id: string; campaign_id: string }): MailRecordLite {
  return {
    record_id: p.id, owner_name: "Sample Owner", site_address: "100 Test St", site_city: "San Jose", site_zip: "95112",
    mail_address: "1 Example Ave", mail_city: "San Jose", mail_zip: "95112", county: "Santa Clara", arm: "A", batch: 1, is_seed: false,
    piece: "A", tenure_bucket: null, imp_tercile: null, any_signal: null, estate_language: null, family_transfer: null, out_of_state: null,
    multi_parcel_personal: null, ...p,
  } as MailRecordLite
}
const RANK = new Map([[JAN, 0], [Q4, 1]]) // newest first

describe("a house on two started lists", () => {
  it("goes to the newest list", () => {
    const q = rec({ id: "q", campaign_id: Q4 })
    const j = rec({ id: "j", campaign_id: JAN, site_address: "100 Test Street" })
    expect(pickHouseAcrossLists([q, j], RANK)?.id).toBe("j")
  })
  it("a mailed record outranks arm 'none' even on an older list", () => {
    const q = rec({ id: "q", campaign_id: Q4 })
    const j = rec({ id: "j", campaign_id: JAN, arm: "none" })
    expect(pickHouseAcrossLists([q, j], RANK)?.id).toBe("q")
  })
  it("two different houses stay candidates (no guess)", () => {
    const q = rec({ id: "q", campaign_id: Q4 })
    const j = rec({ id: "j", campaign_id: JAN, site_city: "Campbell" })
    expect(pickHouseAcrossLists([q, j], RANK)).toBeNull()
  })
  it("two hits on ONE list stay candidates, exactly as before", () => {
    const a = rec({ id: "a", campaign_id: Q4 })
    const b = rec({ id: "b", campaign_id: Q4 })
    expect(pickHouseAcrossLists([a, b], RANK)).toBeNull()
  })
  it("a list outside the started set is never picked", () => {
    const q = rec({ id: "q", campaign_id: Q4 })
    const j = rec({ id: "j", campaign_id: JAN })
    expect(pickHouseAcrossLists([q, j], new Map([[Q4, 0]]))).toBeNull()
  })
  it("the newest list must hold exactly one of them", () => {
    const q = rec({ id: "q", campaign_id: Q4 })
    const j1 = rec({ id: "j1", campaign_id: JAN })
    const j2 = rec({ id: "j2", campaign_id: JAN })
    expect(pickAcrossLists([q, j1, j2], RANK, () => "same")).toBeNull()
  })
})

describe("findHouseOnList — the older record's house on a newer list", () => {
  const old = { parcel_number: "111-11-111", site_address: "100 Test St", site_city: "San Jose" }
  it("parcel number first", () => {
    const hit = findHouseOnList(old, [rec({ id: "x", campaign_id: JAN, site_address: "100 Test St Unit 2" }), { ...rec({ id: "p", campaign_id: JAN, site_address: "Somewhere Else" }), parcel_number: "111-11-111" }])
    expect(hit).toMatchObject({ via: "parcel", record: { id: "p" } })
  })
  it("then street + city, a mailed letter over arm 'none'", () => {
    const hit = findHouseOnList({ ...old, parcel_number: null }, [rec({ id: "n", campaign_id: JAN, arm: "none" }), rec({ id: "m", campaign_id: JAN })])
    expect(hit).toMatchObject({ via: "street", record: { id: "m" } })
  })
  it("then the parcels of an owner's other buildings", () => {
    const other = { ...rec({ id: "o", campaign_id: JAN, site_address: "300 Other Ave" }), parcels: "222-22-222 300 Other Ave, San Jose | 111-11-111 100 Test St, San Jose" }
    expect(findHouseOnList({ ...old, parcel_number: null }, [other])).toMatchObject({ via: "parcels", record: { id: "o" } })
  })
  it("never guesses between two", () => {
    expect(findHouseOnList({ ...old, parcel_number: null }, [rec({ id: "a", campaign_id: JAN }), rec({ id: "b", campaign_id: JAN })])).toBeNull()
  })
})

// ── startedLists ────────────────────────────────────────────────────────────

describe("startedLists", () => {
  const sbReturning = (data: unknown, error: unknown = null) => {
    const q: Record<string, unknown> = new Proxy({}, { get: (_t, p: string) => p === "then" ? (res: (v: unknown) => unknown) => res({ data, error }) : () => q })
    return { from: () => q } as unknown as SupabaseClient
  }
  it("keeps only lists whose first drop is on or before today, newest first", async () => {
    const lists = await startedLists(sbReturning([
      { id: Q4, first_drop_date: Q4_START },
      { id: JAN, first_drop_date: JAN_START },
      { id: "x", first_drop_date: null },
    ]), "2026-12-04")
    expect(lists).toEqual([{ id: Q4, first_drop_date: Q4_START }])
    const later = await startedLists(sbReturning([{ id: Q4, first_drop_date: Q4_START }, { id: JAN, first_drop_date: JAN_START }]), "2027-01-12")
    expect(later.map(l => l.id)).toEqual([JAN, Q4])
  })
  it("is empty on a query error (search nothing rather than an unstarted list)", async () => {
    expect(await startedLists(sbReturning(null, { message: "boom" }), "2027-02-01")).toEqual([])
  })
})

// ── Reused lines: status at intake ──────────────────────────────────────────

describe("returning caller on a reused line (MFM-A / MFM-B)", () => {
  it("before January starts there is no override — today's inheritance", () => {
    // The voice/SMS routes pass override = false when lineLabelCampaign() is null.
    expect(resolveIntakeStatus({ override: false, hasPriorRow: true, inheritedStatus: "dead", priorSource: "MFM-A", clusterDnc: false }))
      .toEqual({ status: "dead", isJunk: undefined, reset: false })
  })
  it("an April caller answering January's letter comes back as New", () => {
    expect(resolveIntakeStatus({ override: true, hasPriorRow: true, inheritedStatus: "dead", priorSource: "MFM-A", clusterDnc: false, alreadyAnswered: false }))
      .toEqual({ status: "new", isJunk: false, reset: true })
  })
  it("their second January call keeps the status they have", () => {
    expect(resolveIntakeStatus({ override: true, hasPriorRow: true, inheritedStatus: "active", priorSource: "MFM-A", clusterDnc: false, alreadyAnswered: true }))
      .toEqual({ status: "active", isJunk: undefined, reset: false })
  })
  it("DNC still wins", () => {
    expect(resolveIntakeStatus({ override: true, hasPriorRow: true, inheritedStatus: "dead", clusterDnc: true, alreadyAnswered: false }).status).toBe("dead")
  })
})

// ── autoLinkMailRecord end to end against a recording fake ─────────────────

type Step = [string, unknown[]]
interface Call { table: string; chain: Step[] }
const has = (c: Call, m: string) => c.chain.some(s => s[0] === m)
const eqValue = (c: Call, col: string) => c.chain.find(s => s[0] === "eq" && s[1][0] === col)?.[1][1]
const inValue = (c: Call, col: string) => c.chain.find(s => s[0] === "in" && s[1][0] === col)?.[1][1] as string[] | undefined
const updates = (log: Call[]) => log.filter(c => c.table === "leads" && has(c, "update")).map(c => c.chain.find(s => s[0] === "update")![1][0] as Record<string, unknown>)

function fakeSupabase(handler: (c: Call) => { data?: unknown; error?: unknown }, log: Call[]): SupabaseClient {
  const from = (table: string) => {
    const call: Call = { table, chain: [] }
    log.push(call)
    const builder: Record<string, unknown> = new Proxy({}, {
      get(_t, prop: string) {
        if (prop === "then") return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve().then(() => handler(call)).then(res, rej)
        return (...args: unknown[]) => { call.chain.push([prop, args]); return builder }
      },
    })
    return builder
  }
  return { from } as unknown as SupabaseClient
}

const LEAD = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
const STREET = "100 TEST ST"
const RQ4 = { ...rec({ id: "rec-q4", campaign_id: Q4, piece: "B" }), site_city_norm: "SAN JOSE", mail_city_norm: "SAN JOSE", parcel_number: "111-11-111", site_street_norm: STREET, parcels: null }
const RJAN = { ...rec({ id: "rec-jan", campaign_id: JAN, piece: "A" }), site_city_norm: "SAN JOSE", mail_city_norm: "SAN JOSE", parcel_number: "111-11-111", site_street_norm: STREET, parcels: null }

function world(opts: {
  started: { id: string; first_drop_date: string }[]
  sibling?: { mail_record_id: string; mail_match_method: string } | null
  leadCampaign?: { id: string; parent_campaign_id: string | null; piece: string | null } | null
}) {
  const log: Call[] = []
  const all = [RQ4, RJAN]
  const sb = fakeSupabase(c => {
    if (c.table === "leads") {
      if (has(c, "update")) return { data: [{ id: LEAD }] }
      if (has(c, "maybeSingle")) {
        return { data: { id: LEAD, caller_phone: "+15550001111", email: null, gmail_thread_id: null, name: "Pat Sample", property_address: "100 Test St, San Jose", campaign_id: opts.leadCampaign?.id ?? null, mail_record_id: null, mail_match_method: null, mail_match_candidates: null, source: "Website", source_type: "website", twilio_number: WEBSITE_LINE, lead_type: "call" } }
      }
      const sel = String(c.chain.find(s => s[0] === "select")?.[1][0] ?? "")
      if (sel === "mail_record_id, mail_match_method" && opts.sibling) return { data: [opts.sibling] }
      return { data: [] }
    }
    if (c.table === "campaigns") {
      if (has(c, "lte")) return { data: opts.started }
      if (has(c, "maybeSingle")) return { data: opts.leadCampaign ?? null }
      const or = String(c.chain.find(s => s[0] === "or")?.[1][0] ?? "")
      if (or.includes(`id.eq.${Q4},`)) return { data: [{ id: Q4 }, { id: Q4A }, { id: Q4B }] }
      if (or.includes(`id.eq.${JAN},`)) return { data: [{ id: JAN }, { id: JANA }, { id: JANB }] }
      return { data: [] }
    }
    if (c.table === "mail_records") {
      const id = eqValue(c, "id")
      if (id) return { data: all.find(r => r.id === id) ?? null }
      const eqC = eqValue(c, "campaign_id") as string | undefined
      const inC = inValue(c, "campaign_id")
      const lists = eqC ? [eqC] : inC ?? null
      let rows = all.filter(r => !lists || lists.includes(r.campaign_id))
      const street = eqValue(c, "site_street_norm")
      const apn = eqValue(c, "parcel_number")
      if (street) rows = rows.filter(r => r.site_street_norm === street)
      else if (apn) rows = rows.filter(r => r.parcel_number === apn)
      else if (eqValue(c, "mail_line_norm") || has(c, "like") || has(c, "ilike")) rows = []
      return { data: rows }
    }
    throw new Error(`unexpected table ${c.table}`)
  }, log)
  return { sb, log }
}

/** Every list a mail_records query could have read (eq or in); [] for by-id reads. */
const listsRead = (log: Call[]) => log.filter(c => c.table === "mail_records" && !eqValue(c, "id")).flatMap(c => {
  const eqC = eqValue(c, "campaign_id") as string | undefined
  return eqC ? [eqC] : inValue(c, "campaign_id") ?? ["<every list>"]
})

describe("autoLinkMailRecord with two lists", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })
  // The clock matters: startedLists re-checks first_drop_date <= today.
  const at = (iso: string) => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(iso)) }
  const BEFORE_JAN = "2026-12-04T20:00:00Z"
  const IN_JAN = "2027-01-20T20:00:00Z"
  const quiet = () => { vi.spyOn(console, "warn").mockImplementation(() => {}); vi.spyOn(console, "log").mockImplementation(() => {}) }

  it("January loaded, not started: the website caller links to the Q4 record and January is never read", async () => {
    at(BEFORE_JAN); quiet()
    const { sb, log } = world({ started: [{ id: Q4, first_drop_date: Q4_START }] })
    const r = await autoLinkMailRecord(sb, LEAD)
    expect(r?.record?.id).toBe("rec-q4")
    expect(r?.method).toBe("auto_address")
    expect(updates(log)[0]).toMatchObject({ mail_record_id: "rec-q4", mail_match_method: "auto_address" })
    expect(listsRead(log)).not.toContain(JAN)
    expect(listsRead(log)).not.toContain("<every list>")
  })

  it("both started: the same house goes to January's letter", async () => {
    at(IN_JAN); quiet()
    const { sb, log } = world({ started: [{ id: JAN, first_drop_date: JAN_START }, { id: Q4, first_drop_date: Q4_START }] })
    const r = await autoLinkMailRecord(sb, LEAD)
    expect(r?.record?.id).toBe("rec-jan")
    expect(updates(log)[0]).toMatchObject({ mail_record_id: "rec-jan", mail_match_method: "auto_address" })
  })

  it("a call on January's own line before January starts doesn't search January (inert even from its own campaign)", async () => {
    at(BEFORE_JAN); quiet()
    const { sb, log } = world({ started: [{ id: Q4, first_drop_date: Q4_START }], leadCampaign: { id: JANA, parent_campaign_id: JAN, piece: "A" } })
    const r = await autoLinkMailRecord(sb, LEAD)
    // The exact open search over started lists still finds the Q4 house.
    expect(r?.record?.id).toBe("rec-q4")
    // Only the "does this campaign have a list?" probe names January.
    const janReads = log.filter(c => c.table === "mail_records" && (eqValue(c, "campaign_id") === JAN || inValue(c, "campaign_id")?.includes(JAN)))
    expect(janReads).toHaveLength(1)
    expect(String(janReads[0].chain.find(s => s[0] === "select")?.[1][0])).toBe("id")
  })

  it("a person linked to Q4 moves to January's record once January has started", async () => {
    at(IN_JAN); quiet()
    const { sb, log } = world({ started: [{ id: JAN, first_drop_date: JAN_START }, { id: Q4, first_drop_date: Q4_START }], sibling: { mail_record_id: "rec-q4", mail_match_method: "auto_address" } })
    const r = await autoLinkMailRecord(sb, LEAD)
    expect(r?.record?.id).toBe("rec-jan")
    const ups = updates(log)
    // 1) inherit the cluster's Q4 link, 2) pin Q4-family rows to the Q4 record, 3) move to January
    expect(ups[0]).toMatchObject({ mail_record_id: "rec-q4" })
    expect(ups).toContainEqual({ credit_record_id: "rec-q4" })
    expect(ups.find(u => u.mail_record_id === "rec-jan")).toMatchObject({ mail_match_method: "auto_address" })
  })

  it("January not started: a person linked to Q4 stays on Q4 (no move, January never read)", async () => {
    at(BEFORE_JAN); quiet()
    const { sb, log } = world({ started: [{ id: Q4, first_drop_date: Q4_START }], sibling: { mail_record_id: "rec-q4", mail_match_method: "auto_address" } })
    await autoLinkMailRecord(sb, LEAD)
    expect(updates(log).some(u => u.mail_record_id === "rec-jan")).toBe(false)
    expect(listsRead(log)).not.toContain(JAN)
  })

  it("a manual link is never overwritten, even with January started", async () => {
    at(IN_JAN); quiet()
    const { sb, log } = world({ started: [{ id: JAN, first_drop_date: JAN_START }, { id: Q4, first_drop_date: Q4_START }], sibling: { mail_record_id: "rec-q4", mail_match_method: "manual" } })
    await autoLinkMailRecord(sb, LEAD)
    expect(updates(log).some(u => u.mail_record_id === "rec-jan")).toBe(false)
    expect(updates(log)[0]).toMatchObject({ mail_record_id: "rec-q4", mail_match_method: "manual" })
  })

  it("a scanned January link (auto_code) never moves back to an older list", async () => {
    at(IN_JAN); quiet()
    const { sb, log } = world({ started: [{ id: JAN, first_drop_date: JAN_START }, { id: Q4, first_drop_date: Q4_START }], sibling: { mail_record_id: "rec-jan", mail_match_method: "auto_code" } })
    await autoLinkMailRecord(sb, LEAD)
    expect(updates(log).some(u => u.mail_record_id === "rec-q4")).toBe(false)
  })
})
