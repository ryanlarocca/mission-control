import { describe, it, expect, vi, beforeEach } from "vitest"

// The shared send path (lib/crmsSend.ts) with fakes: no network, no database.
const h = vi.hoisted(() => ({
  flag: false,
  dnc: { dnc: false, why: null as string | null },
  relStatus: "active" as string | null,
  twilio: vi.fn(async () => ({ sid: "SM1" })),
  flagReads: 0,
  alerts: [] as string[],
}))

vi.mock("@/lib/leads", () => ({
  CARD_LINE: "+14084585442",
  FORWARD_TO: "+14085009999",
  isOwnedNumber: (n: string) => n === "+14084585442",
  sendTwilioSms: h.twilio,
  sendTelegramAlert: async (t: string) => { h.alerts.push(t) },
  getLeadsClient: () => ({
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { name: "Test Agent", status: h.relStatus } }) }) }) }),
  }),
}))
vi.mock("@/lib/card-line", () => ({ getCardLineFlag: async () => { h.flagReads++; return h.flag } }))
vi.mock("@/lib/dnc", () => ({ checkContactDnc: async () => h.dnc }))
vi.mock("@/lib/sidecar", () => ({ sidecarHeaders: () => ({ "Content-Type": "application/json" }) }))
vi.mock("@/lib/relationship-calls", () => ({ PROD_BASE: "https://example.test" }))

import { sendRelationshipText } from "../lib/crmsSend"

const fetchMock = vi.fn(async () => new Response(JSON.stringify({ success: true, via: null }), { status: 200 }))

beforeEach(() => {
  h.flag = false; h.dnc = { dnc: false, why: null }; h.relStatus = "active"; h.flagReads = 0; h.alerts = []
  h.twilio.mockClear(); fetchMock.mockClear()
  vi.stubGlobal("fetch", fetchMock)
})

describe("shared send path", () => {
  it("needs a phone and a message (same 400 as the route)", async () => {
    expect(await sendRelationshipText({ id: "r1", phone: "", message: "hi" })).toEqual({ status: 400, body: { error: "phone and message required" } })
  })
  it("no route given: reads Card # and uses the sidecar when it is off (the tab's behaviour)", async () => {
    const out = await sendRelationshipText({ id: "r1", phone: "4085550101", message: "hi" })
    expect(h.flagReads).toBe(1)
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(h.twilio).not.toHaveBeenCalled()
    expect(out).toEqual({ status: 200, body: { success: true, via: null } })
  })
  it("no route given: Card # on → the business-card line", async () => {
    h.flag = true
    const out = await sendRelationshipText({ id: "r1", phone: "4085550101", message: "hi" })
    expect(h.twilio).toHaveBeenCalledOnce()
    expect(out).toEqual({ status: 200, body: { success: true, via: "+14084585442", sid: "SM1" } })
  })
  it("route card_line: business-card line without reading the flag", async () => {
    const out = await sendRelationshipText({ id: "r1", phone: "4085550101", message: "hi", route: "card_line" })
    expect(h.flagReads).toBe(0)
    expect(h.twilio).toHaveBeenCalledOnce()
    expect(out.status).toBe(200)
  })
  it("route cell: the sidecar even when Card # is on", async () => {
    h.flag = true
    await sendRelationshipText({ id: "r1", phone: "4085550101", message: "hi", route: "cell" })
    expect(h.flagReads).toBe(0)
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(h.twilio).not.toHaveBeenCalled()
  })
  it("do-not-contact blocks every path with a 409", async () => {
    h.dnc = { dnc: true, why: "on the suppression list" }
    const out = await sendRelationshipText({ id: "r1", phone: "4085550101", message: "hi", route: "card_line" })
    expect(out).toEqual({ status: 409, body: { success: false, error: "Not texting — on the suppression list" } })
    expect(h.twilio).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })
  it("a business-card line failure is a 502 and a Telegram alert", async () => {
    h.twilio.mockImplementationOnce(async () => { throw new Error("carrier said no") })
    const out = await sendRelationshipText({ id: "r1", phone: "4085550101", message: "hi", route: "card_line" })
    expect(out).toEqual({ status: 502, body: { success: false, error: "carrier said no" } })
    expect(h.alerts).toHaveLength(1)
  })
  it("sidecar unreachable → 503", async () => {
    fetchMock.mockImplementationOnce(async () => { throw new Error("ECONNREFUSED") })
    const out = await sendRelationshipText({ id: "r1", phone: "4085550101", message: "hi" })
    expect(out).toEqual({ status: 503, body: { success: false, error: "sidecar unavailable" } })
  })
})
