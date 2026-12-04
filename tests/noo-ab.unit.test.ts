import { afterEach, describe, expect, it, vi } from "vitest"
import type { SupabaseClient } from "@supabase/supabase-js"
import { CAMPAIGN_MAP, EMAIL_CAMPAIGN_MAP, RESET_TO_NEW_SUFFIX, SOURCE_OVERRIDE_LABELS, SOURCE_OVERRIDE_NUMBERS, clusterHasDnc, isSourceOverrideLabel, resolveIntakeStatus, resolveMailbox, resolveRecipientCampaign } from "@/lib/leads"
import { autoLinkMailRecord, isPieceMismatch, mailSearchCampaignId } from "@/lib/mailMatch"

// NOO Q4 2026 A/B piece plumbing (briefs/BRIEF_NOO_Q4_AB_PLUMBING_2026-10-12.md).
// One list, two letters: piece A = bullets (408-418-6294 / ryansvx@), piece B
// = prose (408-418-8450 / ryansvy@). The dialed line / emailed alias decides
// the piece; the record match is the cross-check.

const LINE_A = "+14084186294"
const LINE_B = "+14084188450"
const HUB = "campaigns@lrghomes.com"

describe("NOO Q4 2026 A/B label map", () => {
  it("maps each printed line to its piece label", () => {
    expect(CAMPAIGN_MAP[LINE_A]).toBe("NOO-Q4-2026-A")
    expect(CAMPAIGN_MAP[LINE_B]).toBe("NOO-Q4-2026-B")
  })

  it("lets both lines override a returning caller's inherited source", () => {
    expect(SOURCE_OVERRIDE_NUMBERS.has(LINE_A)).toBe(true)
    expect(SOURCE_OVERRIDE_NUMBERS.has(LINE_B)).toBe(true)
  })

  it("no longer buckets the B line as Legacy DM, and no line carries the bare parent label", () => {
    expect(CAMPAIGN_MAP[LINE_B]).not.toBe("Legacy DM")
    // The parent label stays resolvable (campaigns.source_label on the parent
    // row) for rows written before the split, but no live line emits it.
    expect(Object.values(CAMPAIGN_MAP)).not.toContain("NOO-Q4-2026")
  })

  it("relabels the two aliases without touching the hub mailbox or the alias structure", () => {
    expect(EMAIL_CAMPAIGN_MAP["ryansvx@lrghomes.com"].source).toBe("NOO-Q4-2026-A")
    expect(EMAIL_CAMPAIGN_MAP["ryansvy@lrghomes.com"].source).toBe("NOO-Q4-2026-B")
    expect(EMAIL_CAMPAIGN_MAP[HUB].source).toBe("NOO-Q4-2026")
    expect(EMAIL_CAMPAIGN_MAP["ryansvx@lrghomes.com"].mailbox).toBe(HUB)
    expect(EMAIL_CAMPAIGN_MAP["ryansvy@lrghomes.com"].mailbox).toBe(HUB)
    expect(resolveMailbox("ryansvy@lrghomes.com")).toBe(HUB)
    for (const [addr, entry] of Object.entries(EMAIL_CAMPAIGN_MAP)) {
      if (addr.startsWith("ryansvx@") || addr.startsWith("ryansvy@")) continue
      expect(entry.source).not.toMatch(/^NOO-Q4-2026-/)
    }
  })

  it("attributes hub mail to the piece whose alias it was sent to", () => {
    const h = (pairs: [string, string][]) => pairs.map(([name, value]) => ({ name, value }))
    expect(resolveRecipientCampaign(h([["Delivered-To", "ryansvx@lrghomes.com"]]), HUB).campaign.source).toBe("NOO-Q4-2026-A")
    expect(resolveRecipientCampaign(h([["To", "Ryan <RyanSVY@lrghomes.com>"]]), HUB).campaign.source).toBe("NOO-Q4-2026-B")
    expect(resolveRecipientCampaign(h([["To", "undisclosed-recipients:;"]]), HUB).campaign.source).toBe("NOO-Q4-2026")
  })
})

describe("mail-record search scope", () => {
  const PARENT = "5b71ff54-14f9-4c83-a14d-8d1eed6325f2"
  const CHILD = "11111111-1111-4111-8111-111111111111"

  it("scopes an A/B child to its parent's records", () => {
    expect(mailSearchCampaignId({ id: CHILD, parent_campaign_id: PARENT, piece: "A" }, CHILD)).toBe(PARENT)
  })
  it("scopes a parent (or any non-child) to itself", () => {
    expect(mailSearchCampaignId({ id: PARENT, parent_campaign_id: null, piece: null }, PARENT)).toBe(PARENT)
  })
  it("falls back to the lead's campaign_id when the campaign row is missing", () => {
    expect(mailSearchCampaignId(null, CHILD)).toBe(CHILD)
    expect(mailSearchCampaignId(null, null)).toBeNull()
  })

  it("flags a piece mismatch only when both sides carry a piece", () => {
    expect(isPieceMismatch("A", "B")).toBe(true)
    expect(isPieceMismatch("A", "a")).toBe(false)
    expect(isPieceMismatch("A", "A")).toBe(false)
    expect(isPieceMismatch(null, "B")).toBe(false)
    expect(isPieceMismatch("A", null)).toBe(false)
    expect(isPieceMismatch(undefined, undefined)).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// autoLinkMailRecord end to end against a recording fake of the Supabase
// query builder: every chained call is captured, and a handler decides the
// result when the builder is awaited.
type Step = [string, unknown[]]
interface Call { table: string; chain: Step[] }
const arg = (c: Call, method: string, idx = 0) => c.chain.filter(s => s[0] === method).map(s => s[1][idx])
const eqValue = (c: Call, col: string) => c.chain.find(s => s[0] === "eq" && s[1][0] === col)?.[1][1]
const has = (c: Call, method: string) => c.chain.some(s => s[0] === method)

function fakeSupabase(handler: (c: Call) => { data?: unknown; error?: unknown }, log: Call[]) {
  const from = (table: string) => {
    const call: Call = { table, chain: [] }
    log.push(call)
    const builder: Record<string, unknown> = new Proxy({}, {
      get(_t, prop: string) {
        if (prop === "then") {
          return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
            Promise.resolve().then(() => handler(call)).then(res, rej)
        }
        return (...args: unknown[]) => { call.chain.push([prop, args]); return builder }
      },
    })
    return builder
  }
  return { from } as unknown as SupabaseClient
}

describe("autoLinkMailRecord on an A/B child campaign", () => {
  const PARENT = "5b71ff54-14f9-4c83-a14d-8d1eed6325f2"
  const CHILD_A = "11111111-1111-4111-8111-111111111111"
  const LEAD = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
  const RECORD = { id: "rec-1", campaign_id: PARENT, record_id: "SC-000123", owner_name: "Donald Teixeira", site_address: "860 24th Ave", site_city: "Santa Cruz", site_zip: "95062", mail_address: "PO Box 1", mail_city: "Aptos", mail_zip: "95003", county: "Santa Cruz", arm: "A", batch: 1, is_seed: false, piece: "B", tenure_bucket: null, imp_tercile: null, any_signal: null, estate_language: null, family_transfer: null, out_of_state: null, multi_parcel_personal: null, site_city_norm: "SANTA CRUZ", mail_city_norm: "APTOS" }

  // startedLists (2026-12-03): the lists whose mailing has started. Default =
  // production today: the NOO Q4 parent, first drop 2026-10-27.
  function scenario(opts: { campaignRow: { id: string; parent_campaign_id: string | null; piece: string | null } | null; leadCampaignId: string | null; recordPiece: string | null; started?: { id: string; first_drop_date: string }[] }) {
    const log: Call[] = []
    const sb = fakeSupabase(c => {
      if (c.table === "leads" && has(c, "maybeSingle")) {
        return { data: { id: LEAD, caller_phone: "+15550001111", email: null, gmail_thread_id: null, name: "Donald Teixeira", property_address: "860 24th Ave., Santa Cruz 95062", campaign_id: opts.leadCampaignId, mail_record_id: null, mail_match_method: null } }
      }
      if (c.table === "leads" && has(c, "update")) return { data: [{ id: LEAD }] }
      if (c.table === "leads") return { data: [] } // sibling lookup: nobody linked yet
      if (c.table === "campaigns" && has(c, "lte")) return { data: opts.started ?? [{ id: PARENT, first_drop_date: "2026-10-27" }] }
      if (c.table === "campaigns") return { data: opts.campaignRow }
      if (c.table === "mail_records") {
        const scoped = eqValue(c, "campaign_id")
        const street = eqValue(c, "site_street_norm")
        if (scoped === PARENT && street === "860 24TH AVE") return { data: [{ ...RECORD, piece: opts.recordPiece }] }
        // "does this campaign have a list?" probe (2026-11-09)
        if (scoped === PARENT && !street && !has(c, "like") && !has(c, "ilike")) return { data: [{ id: "rec-1" }] }
        return { data: [] }
      }
      throw new Error(`unexpected table ${c.table}`)
    }, log)
    return { sb, log }
  }

  afterEach(() => vi.restoreAllMocks())

  it("searches the parent's records, links the hit, and warns when the record's piece disagrees", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const { sb, log } = scenario({ campaignRow: { id: CHILD_A, parent_campaign_id: PARENT, piece: "A" }, leadCampaignId: CHILD_A, recordPiece: "B" })
    const result = await autoLinkMailRecord(sb, LEAD)

    expect(result?.record?.id).toBe("rec-1")
    expect(result?.method).toBe("auto_address")
    const recordQueries = log.filter(c => c.table === "mail_records")
    expect(recordQueries.length).toBeGreaterThan(0)
    for (const q of recordQueries) expect(eqValue(q, "campaign_id")).toBe(PARENT)
    expect(log.find(c => c.table === "campaigns") && eqValue(log.find(c => c.table === "campaigns")!, "id")).toBe(CHILD_A)

    const update = log.find(c => c.table === "leads" && has(c, "update"))!
    expect(arg(update, "update")[0]).toMatchObject({ mail_record_id: "rec-1", mail_match_method: "auto_address" })
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toMatch(/^\[mail-match\] piece mismatch/)
    expect(String(warn.mock.calls[0][0])).toContain("piece A")
    expect(String(warn.mock.calls[0][0])).toContain("piece B")
  })

  it("stays quiet when the record's piece agrees with the child's", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const { sb } = scenario({ campaignRow: { id: CHILD_A, parent_campaign_id: PARENT, piece: "A" }, leadCampaignId: CHILD_A, recordPiece: "A" })
    const result = await autoLinkMailRecord(sb, LEAD)
    expect(result?.record?.id).toBe("rec-1")
    expect(warn).not.toHaveBeenCalled()
  })

  it("keeps a parent campaign scoped to itself and never compares pieces", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const { sb, log } = scenario({ campaignRow: { id: PARENT, parent_campaign_id: null, piece: null }, leadCampaignId: PARENT, recordPiece: "B" })
    const result = await autoLinkMailRecord(sb, LEAD)
    expect(result?.record?.id).toBe("rec-1")
    for (const q of log.filter(c => c.table === "mail_records")) expect(eqValue(q, "campaign_id")).toBe(PARENT)
    expect(warn).not.toHaveBeenCalled()
  })

  it("falls back to the lead's own campaign_id when the campaign row is missing, then to every list", async () => {
    const { sb, log } = scenario({ campaignRow: null, leadCampaignId: CHILD_A, recordPiece: "A" })
    const result = await autoLinkMailRecord(sb, LEAD)
    expect(result?.record).toBeNull()
    const scoped = log.filter(c => c.table === "mail_records").map(q => eqValue(q, "campaign_id"))
    // first the probe on the child's own scope (no list there) …
    expect(scoped[0]).toBe(CHILD_A)
    // … then an open search across lists (2026-11-09): a campaign without a
    // loaded list can't place the house, so it never scopes to one. Since
    // 2026-12-03 "every list" = every STARTED list (.in, never .eq) …
    const open = log.filter(c => c.table === "mail_records").slice(1).filter(q => eqValue(q, "campaign_id") === undefined)
    expect(open.length).toBeGreaterThan(0)
    for (const q of open) expect(q.chain.find(st => st[0] === "in")?.[1]).toEqual(["campaign_id", [PARENT]])
    // … and the per-list guess (guessAcrossLists) only ever names a started list.
    expect(scoped.slice(1).every(v => v === undefined || v === PARENT)).toBe(true)
  })

  it("skips the scoping lookup for an unattributed lead and searches every list", async () => {
    const { sb, log } = scenario({ campaignRow: null, leadCampaignId: null, recordPiece: "A" })
    await autoLinkMailRecord(sb, LEAD)
    expect(log.some(c => c.table === "campaigns" && eqValue(c, "id") !== undefined)).toBe(false)
    // Open search over the started lists (.in), then the per-list guess on each.
    for (const q of log.filter(c => c.table === "mail_records")) {
      const eq = eqValue(q, "campaign_id")
      if (eq === undefined) expect(q.chain.find(st => st[0] === "in")?.[1]).toEqual(["campaign_id", [PARENT]])
      else expect(eq).toBe(PARENT)
    }
  })

  it("never searches a list whose mailing hasn't started — not even from its own campaign (2026-12-03)", async () => {
    const { sb, log } = scenario({ campaignRow: { id: CHILD_A, parent_campaign_id: PARENT, piece: "A" }, leadCampaignId: CHILD_A, recordPiece: "A", started: [] })
    const result = await autoLinkMailRecord(sb, LEAD)
    expect(result?.record ?? null).toBeNull()
    // Only the "does this campaign have a list?" probe touches mail_records.
    const recordQueries = log.filter(c => c.table === "mail_records")
    expect(recordQueries).toHaveLength(1)
    expect(recordQueries[0].chain.some(st => st[0] === "select" && st[1][0] === "id")).toBe(true)
    expect(log.some(c => c.table === "leads" && has(c, "update") && arg(c, "update")[0] && (arg(c, "update")[0] as Record<string, unknown>).mail_record_id)).toBe(false)
  })
})

// §6 (BRIEF_TRIAGE_SONNET_DEDUPE_MATCHLINK_2026-10-21, added after Ryan's
// 10/21 live test): a response on a NOO Q4 line/alias comes back as New.
// +19492438530 called 418-6294, had called the MFM-A line in May and that
// cluster was dead + junk, so the new row inherited "dead" and the card was
// buried. Ryan's rule: a response to the new letter is a new lead. DNC wins.
describe("a response on a NOO Q4 line/alias comes back as New", () => {
  it("the override labels are exactly the CAMPAIGN_MAP values of the override lines", () => {
    expect(Array.from(SOURCE_OVERRIDE_LABELS).sort()).toEqual(["NOO-Q4-2026-A", "NOO-Q4-2026-B"])
    expect(isSourceOverrideLabel(EMAIL_CAMPAIGN_MAP["ryansvx@lrghomes.com"].source)).toBe(true)
    expect(isSourceOverrideLabel(EMAIL_CAMPAIGN_MAP["ryansvy@lrghomes.com"].source)).toBe(true)
    // The hub's bare parent label, Legacy DM and MFM are not overrides.
    expect(isSourceOverrideLabel(EMAIL_CAMPAIGN_MAP[HUB].source)).toBe(false)
    expect(isSourceOverrideLabel("Legacy DM")).toBe(false)
    expect(isSourceOverrideLabel("MFM-A")).toBe(false)
    expect(isSourceOverrideLabel(null)).toBe(false)
  })

  it("override line + prior dead cluster → new, is_junk false, alert suffix", () => {
    const d = resolveIntakeStatus({ override: SOURCE_OVERRIDE_NUMBERS.has(LINE_A), hasPriorRow: true, inheritedStatus: "dead", clusterDnc: false })
    expect(d).toEqual({ status: "new", isJunk: false, reset: true })
    expect(RESET_TO_NEW_SUFFIX).toBe(" (returning caller, reset to New)")
  })

  it("override line + DNC anywhere in the cluster → inherited, no reset, no alert change", () => {
    const d = resolveIntakeStatus({ override: true, hasPriorRow: true, inheritedStatus: "dead", clusterDnc: true })
    expect(d).toEqual({ status: "dead", isJunk: undefined, reset: false })
  })

  it("legacy line + prior dead cluster → inherited (untouched)", () => {
    const legacy = "+14083573440"
    expect(SOURCE_OVERRIDE_NUMBERS.has(legacy)).toBe(false)
    const d = resolveIntakeStatus({ override: SOURCE_OVERRIDE_NUMBERS.has(legacy), hasPriorRow: true, inheritedStatus: "dead", clusterDnc: false })
    expect(d).toEqual({ status: "dead", isJunk: undefined, reset: false })
  })

  it("override alias email (ryansvx@ / ryansvy@) + prior dead cluster → new", () => {
    for (const alias of ["ryansvx@lrghomes.com", "ryansvy@lrghomes.com"]) {
      const d = resolveIntakeStatus({ override: isSourceOverrideLabel(EMAIL_CAMPAIGN_MAP[alias].source), hasPriorRow: true, inheritedStatus: "dead", clusterDnc: false })
      expect(d.status).toBe("new")
      expect(d.isJunk).toBe(false)
      expect(d.reset).toBe(true)
    }
  })

  it("a brand-new caller on an override line is simply new — no reset, no suffix", () => {
    const d = resolveIntakeStatus({ override: true, hasPriorRow: false, inheritedStatus: "new", clusterDnc: false })
    expect(d).toEqual({ status: "new", isJunk: undefined, reset: false })
  })

  it("a second message on the same letter keeps the status they already have", () => {
    const label = CAMPAIGN_MAP[LINE_A]
    expect(isSourceOverrideLabel(label)).toBe(true)
    const d = resolveIntakeStatus({ override: true, hasPriorRow: true, inheritedStatus: "active", priorSource: label, clusterDnc: false })
    expect(d).toEqual({ status: "active", isJunk: undefined, reset: false })
    // Answered letter A, now writes the letter-B alias — still the same mailing.
    const e = resolveIntakeStatus({ override: true, hasPriorRow: true, inheritedStatus: "nurture", priorSource: CAMPAIGN_MAP[LINE_B], clusterDnc: false })
    expect(e.status).toBe("nurture")
  })

  it("history from an older campaign still resets to New", () => {
    const d = resolveIntakeStatus({ override: true, hasPriorRow: true, inheritedStatus: "dead", priorSource: "MFM-A", clusterDnc: false })
    expect(d).toEqual({ status: "new", isJunk: false, reset: true })
  })

  it("a returning caller whose cluster is already New gets no suffix", () => {
    const d = resolveIntakeStatus({ override: true, hasPriorRow: true, inheritedStatus: "new", clusterDnc: false })
    expect(d).toEqual({ status: "new", isJunk: false, reset: false })
  })

  it("clusterHasDnc keys on phone / thread / email and reads any is_dnc row", async () => {
    const calls: { or: string; dnc: unknown }[] = []
    const mk = (rows: unknown[]) => {
      const q: Record<string, unknown> = {}
      const chain = new Proxy(q, {
        get(_t, prop) {
          if (prop === "then") return (res: (v: unknown) => void) => res({ data: rows, error: null })
          return (...args: unknown[]) => {
            if (prop === "or") calls.push({ or: String(args[0]), dnc: null })
            if (prop === "eq") calls[calls.length - 1].dnc = args[1]
            return chain
          }
        },
      })
      return { from: () => chain } as unknown as SupabaseClient
    }
    expect(await clusterHasDnc(mk([{ id: "x" }]), { caller_phone: "+19492438530" })).toBe(true)
    expect(calls[0].or).toBe("caller_phone.eq.+19492438530")
    expect(calls[0].dnc).toBe(true)
    expect(await clusterHasDnc(mk([]), { caller_phone: "+19492438530", email: "A@B.com", gmail_thread_id: "t1" })).toBe(false)
    expect(calls[1].or).toBe("caller_phone.eq.+19492438530,gmail_thread_id.eq.t1,email.eq.a@b.com")
    // Anonymous placeholder phones are never a cluster key.
    expect(await clusterHasDnc(mk([{ id: "x" }]), { caller_phone: "Anonymous" })).toBe(false)
    expect(calls).toHaveLength(2)
  })
})
