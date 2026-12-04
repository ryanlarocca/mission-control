import { beforeEach, describe, expect, it, vi } from "vitest"
import { pickLineLabelCampaign, resolveCampaignId } from "@/lib/campaigns"

// Reused response lines (briefs/BRIEF_MF_JAN27_LIST_AND_SCAN_PAGE_2026-12-03.md
// Task 1 step 4): MFM-A / MFM-B print again on MF January 2027. A campaign
// declares the label in campaigns.line_label; a lead resolves to the declaring
// campaign with the latest first drop on or before its date, after the exact
// source_label step and before the legacy variant fallback.

const APRIL_A = "april-mfm-a"
const JAN = "jan-parent"
const JANA = "jan-a"
const JANB = "jan-b"

const state = { janStart: null as string | null, lineLabelError: false }
type Step = [string, unknown[]]

function fakeClient() {
  const from = (table: string) => {
    const chain: Step[] = []
    const eq = (col: string) => chain.find(s => s[0] === "eq" && s[1][0] === col)?.[1][1]
    const builder: Record<string, unknown> = new Proxy({}, {
      get(_t, prop: string) {
        if (prop === "then") {
          return (res: (v: unknown) => unknown) => {
            if (table !== "campaigns") return res({ data: [] })
            if (eq("source_label") !== undefined) return res({ data: [] })
            if (eq("line_label") !== undefined) {
              if (state.lineLabelError) return res({ data: null, error: { message: 'column campaigns.line_label does not exist' } })
              const label = eq("line_label")
              const rows = [
                { id: JANA, parent_campaign_id: JAN, first_drop_date: null, line_label: "MFM-A" },
                { id: JANB, parent_campaign_id: JAN, first_drop_date: null, line_label: "MFM-B" },
              ].filter(r => r.line_label === label)
              return res({ data: rows })
            }
            if (chain.some(s => s[0] === "in")) return res({ data: [{ id: JAN, first_drop_date: state.janStart }] })
            if (chain.some(s => s[0] === "or")) return res({ data: [{ id: JAN }, { id: JANA }, { id: JANB }] })
            // Legacy fallback: channel + variant + drop_date <= the lead's day.
            if (eq("variant") === "pink-envelope") return res({ data: [{ id: APRIL_A, drop_date: "2026-04-30", created_at: "2026-04-01", parent_campaign_id: null }] })
            return res({ data: [] })
          }
        }
        return (...args: unknown[]) => { chain.push([prop, args]); return builder }
      },
    })
    return builder
  }
  return { from }
}

vi.mock("@/lib/leads", () => ({ getLeadsClient: () => fakeClient() }))
// vi.mock is hoisted above the imports, so lib/campaigns gets the fake client.

describe("line_label resolution", () => {
  beforeEach(() => { state.janStart = null; state.lineLabelError = false })

  it("January loaded, not started: an MFM-A lead resolves exactly as today (April, by the legacy fallback)", async () => {
    expect(await resolveCampaignId({ source: "MFM-A", source_type: "direct_mail", created_at: "2026-12-10T18:00:00Z" })).toBe(APRIL_A)
  })

  it("April lead on line A stays April after January starts", async () => {
    state.janStart = "2027-01-12"
    expect(await resolveCampaignId({ source: "MFM-A", source_type: "direct_mail", created_at: "2026-05-02T18:00:00Z" })).toBe(APRIL_A)
  })

  it("a January lead on line A is January A; on line B, January B", async () => {
    state.janStart = "2027-01-12"
    expect(await resolveCampaignId({ source: "MFM-A", source_type: "direct_mail", created_at: "2027-01-20T18:00:00Z" })).toBe(JANA)
    expect(await resolveCampaignId({ source: "MFM-B", source_type: "direct_mail", created_at: "2027-01-20T18:00:00Z" })).toBe(JANB)
  })

  it("the first drop day itself counts, Pacific time (a call at 5pm PT is still that day)", async () => {
    state.janStart = "2027-01-12"
    expect(await resolveCampaignId({ source: "MFM-A", source_type: "direct_mail", created_at: "2027-01-13T01:00:00Z" })).toBe(JANA)
    expect(await resolveCampaignId({ source: "MFM-A", source_type: "direct_mail", created_at: "2027-01-12T07:00:00Z" })).toBe(APRIL_A)
  })

  it("a deploy before the migration (no line_label column) behaves as today", async () => {
    state.janStart = "2027-01-12"
    state.lineLabelError = true
    expect(await resolveCampaignId({ source: "MFM-A", source_type: "direct_mail", created_at: "2027-01-20T18:00:00Z" })).toBe(APRIL_A)
  })

  it("a returning April caller in January: the voice/SMS override passes the line's own label, so they resolve to January", async () => {
    // The routes set source = the dialed line's label once lineLabelCampaign()
    // finds a started campaign (see app/api/leads/voice + sms); resolution is then
    // the same as a fresh January caller's.
    state.janStart = "2027-01-12"
    expect(await resolveCampaignId({ source: "MFM-A", source_type: "direct_mail", created_at: "2027-02-03T18:00:00Z" })).toBe(JANA)
  })
})

describe("pickLineLabelCampaign", () => {
  const rows = [
    { id: "jan-a", parent_campaign_id: "jan", first_drop_date: null },
    { id: "jul-a", parent_campaign_id: "jul", first_drop_date: null },
  ]
  const starts = new Map([["jan", "2027-01-12"], ["jul", "2027-07-10"]])
  it("latest started on or before the day", () => {
    expect(pickLineLabelCampaign(rows, starts, "2027-03-01")?.id).toBe("jan-a")
    expect(pickLineLabelCampaign(rows, starts, "2027-08-01")?.id).toBe("jul-a")
    expect(pickLineLabelCampaign(rows, starts, "2026-12-31")).toBeNull()
  })
  it("a child's own first_drop_date wins over its parent's", () => {
    expect(pickLineLabelCampaign([{ id: "x", parent_campaign_id: "jan", first_drop_date: "2027-02-01" }], starts, "2027-01-20")).toBeNull()
  })
  it("no start anywhere → null", () => {
    expect(pickLineLabelCampaign([{ id: "x", parent_campaign_id: "p", first_drop_date: null }], new Map([["p", null]]), "2030-01-01")).toBeNull()
  })
})
