import { describe, it, expect } from "vitest"
import {
  buildPagePayload,
  capDetail,
  describeScanEvent,
  deviceFromUserAgent,
  isBotUserAgent,
  isTestScan,
  normalizeScanCode,
  parseScanBatch,
  plannedScanEffects,
  SCAN_ALERT_KINDS,
  scanAlertEnabled,
  scanClaimKey,
  scanPageSettings,
  scanTimeline,
  scanVisit,
  soundFrom,
  tappedLine,
  summarizeScans,
  scanAlertText,
  warmTag,
  warmTier,
  type ScanEventRow,
  type ScanRecord,
} from "@/lib/scan"

// Letter scan page (briefs/BRIEF_MF_JAN27_LIST_AND_SCAN_PAGE_2026-12-03.md, Task 2) — the pure rules.
// Every name and address below is made up.

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1"
const ANDROID = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36"

export const RECORD: ScanRecord = {
  id: "00000000-0000-4000-8000-000000000001",
  campaign_id: "00000000-0000-4000-8000-0000000000aa",
  scan_code: "abc1234",
  printed_name: "Pat Example Trust",
  owner_name: "EXAMPLE PAT TR",
  site_address: "123 Test St",
  site_city: "Sampletown",
  site_zip: "95000",
  parcel_number: "000-00-001",
  mail_address: "PO Box 9999",
  mail_city: "Elsewhere",
  mail_state: "NV",
  mail_zip: "89000",
  county: "Test",
  piece: "B",
  arm: "B",
  is_seed: false,
  owned_since: 1998,
  units: 4,
  latitude: 37.1,
  longitude: -121.9,
}

describe("codes, devices, bots", () => {
  it("normalizes codes and refuses wildcards", () => {
    expect(normalizeScanCode(" ABC1234 ")).toBe("abc1234")
    expect(normalizeScanCode("abc%")).toBeNull()
    expect(normalizeScanCode("ab_1234")).toBeNull()
    expect(normalizeScanCode(42)).toBeNull()
  })
  it("tells devices apart", () => {
    expect(deviceFromUserAgent(IPHONE)).toBe("iphone")
    expect(deviceFromUserAgent(ANDROID)).toBe("android")
    expect(deviceFromUserAgent("Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)")).toBe("tablet")
    expect(deviceFromUserAgent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130")).toBe("desktop")
    expect(deviceFromUserAgent("Something")).toBe("other")
  })
  it("treats link previews, scripts and an empty agent as bots", () => {
    expect(isBotUserAgent("facebookexternalhit/1.1")).toBe(true)
    expect(isBotUserAgent("Googlebot/2.1")).toBe(true)
    expect(isBotUserAgent("curl/8.0")).toBe(true)
    expect(isBotUserAgent("")).toBe(true)
    expect(isBotUserAgent(IPHONE)).toBe(false)
  })
})

describe("parseScanBatch", () => {
  const now = new Date("2027-01-20T20:00:00Z")
  const base = { code: "ABC1234", visitor_id: "visitor-one", session_id: "session-1", user_agent: IPHONE, geo: { country: "US", region: "CA", city: "Sampletown" } }
  it("keeps at most 50 events and drops bad names", () => {
    const events = [{ event: "Bad Name" }, ...Array.from({ length: 60 }, () => ({ event: "page_view", path: "/" }))]
    const b = parseScanBatch({ ...base, events }, now)!
    expect(b.events).toHaveLength(49) // first 50 entries, one of them invalid
    expect(b.code).toBe("abc1234")
    expect(b.device).toBe("iphone")
    expect(b.city).toBe("Sampletown")
  })
  it("caps detail at 4 KB (the full letter form fits)", () => {
    expect(capDetail({ note: "x".repeat(5000) })).toEqual({ _truncated: true })
    expect(capDetail({ note: "x".repeat(3000) })).toEqual({ note: "x".repeat(3000) })
    expect(capDetail({ pct: 50 })).toEqual({ pct: 50 })
    expect(capDetail([1, 2])).toEqual({})
  })
  it("uses the browser time only when believable", () => {
    const b = parseScanBatch({ ...base, events: [{ event: "scan", ts: now.getTime() - 5000 }, { event: "scan", ts: 1 }] }, now)!
    expect(b.events[0].at.getTime()).toBe(now.getTime() - 5000)
    expect(b.events[1].at.getTime()).toBe(now.getTime())
  })
  it("stores nothing for bots, a missing visitor or no events", () => {
    expect(parseScanBatch({ ...base, user_agent: "Twitterbot/1.0", events: [{ event: "scan" }] }, now)).toBeNull()
    expect(parseScanBatch({ ...base, visitor_id: "", events: [{ event: "scan" }] }, now)).toBeNull()
    expect(parseScanBatch({ ...base, events: [] }, now)).toBeNull()
    expect(parseScanBatch("nope", now)).toBeNull()
  })
})

describe("test mode", () => {
  it("is on for seeds, no drop date, and before the drop date (Pacific)", () => {
    const after = new Date("2027-01-10T20:00:00Z")
    expect(isTestScan({ is_seed: true }, "2027-01-05", after)).toBe(true)
    expect(isTestScan({ is_seed: false }, null, after)).toBe(true)
    expect(isTestScan({ is_seed: false }, "2027-01-05", after)).toBe(false)
    // 2027-01-05 06:00 UTC is still Jan 4 in California.
    expect(isTestScan({ is_seed: false }, "2027-01-05", new Date("2027-01-05T06:00:00Z"))).toBe(true)
    expect(isTestScan({ is_seed: false }, "2027-01-05", new Date("2027-01-05T09:00:00Z"))).toBe(false)
  })
})

describe("page payload", () => {
  it("never carries the owner's name or mailing address", () => {
    const p = buildPagePayload({ record: RECORD, parentCampaignId: "e49dfeef-c98a-41fa-a855-6715c22c0973", test: false, optedOut: false, hasPhoto: false })
    const json = JSON.stringify(p)
    for (const secret of [RECORD.owner_name!, RECORD.printed_name!, RECORD.mail_address!, RECORD.mail_city!, RECORD.mail_zip!, RECORD.parcel_number!]) {
      expect(json).not.toContain(secret)
    }
    expect(Object.keys(p).sort()).toEqual(
      ["ok", "code", "version", "test", "opted_out", "property", "owned_since", "units", "facts", "map", "email", "has_photo", "call_number", "call_display", "text_number", "text_body", "video", "nearby", "warm"].sort()
    )
  })
  it("fills the contract fields", () => {
    const p = buildPagePayload({ record: RECORD, parentCampaignId: null, test: true, optedOut: true, hasPhoto: false })
    expect(p).toMatchObject({
      ok: true, code: "abc1234", version: "B", test: true, opted_out: true,
      property: { address: "123 Test St", city: "Sampletown", state: "CA", zip: "95000" },
      owned_since: 1998, units: 4, has_photo: false,
      call_number: "+16506803671", call_display: "(650) 680-3671", text_number: "+16506803671",
      text_body: "Hi Ryan, I got your letter about 123 Test St.", nearby: null,
    })
    expect(p.video.id).toBe("letter-jan27")
    const a = buildPagePayload({ record: { ...RECORD, piece: "A", arm: "A" }, parentCampaignId: null, test: false, optedOut: false, hasPhoto: true })
    expect(a.call_number).toBe("+16504364279")
  })
})

describe("side-effect rules", () => {
  const at = new Date("2027-01-20T20:00:00Z")
  const ev = (event: string) => ({ event, path: null, detail: {}, at })
  it("every kind once per Pacific day; test and real apart", () => {
    expect(scanClaimKey("scan", false, at)).toBe("scan:2027-01-20")
    expect(scanClaimKey("scan", true, at)).toBe("test:scan:2027-01-20")
    expect(scanClaimKey("video_complete", false, at)).toBe("video_complete:2027-01-20")
    expect(scanClaimKey("video_complete", false, new Date("2027-01-21T07:00:00Z"))).toBe("video_complete:2027-01-20")
  })
  it("plans each kind once per batch, including Call / Text taps; never a posted cold_feet", () => {
    const p = plannedScanEffects({ visitor_id: "v1", events: [ev("scan"), ev("scan"), ev("video_complete"), ev("page_view"), ev("tap_call"), ev("tap_text"), ev("cold_feet"), ev("optout")] }, [])
    expect(p.map(x => x.kind)).toEqual(["scan", "video_complete", "tap_call", "tap_text", "optout"])
  })
  it("spots a second device", () => {
    expect(plannedScanEffects({ visitor_id: "v2", events: [ev("page_view")] }, ["v1"]).map(x => x.kind)).toEqual(["second_device"])
    expect(plannedScanEffects({ visitor_id: "v1", events: [ev("page_view")] }, ["v1"])).toEqual([])
    expect(plannedScanEffects({ visitor_id: "v1", events: [ev("page_view")] }, [])).toEqual([])
  })
  it("counts visits by scan day", () => {
    const rows = [{ event: "scan", created_at: "2027-01-11T18:00:00Z" }, { event: "scan", created_at: "2027-01-11T19:00:00Z" }, { event: "scan", created_at: "2027-01-15T18:00:00Z" }]
    expect(scanVisit(rows, new Date("2027-01-20T18:00:00Z"))).toEqual({ visit: 3, daysAfterFirst: 9 })
    expect(scanVisit([], at)).toEqual({ visit: 1, daysAfterFirst: 0 })
  })
  it("alert switch: all off, or one kind dropped", () => {
    const on = scanPageSettings("e49dfeef-c98a-41fa-a855-6715c22c0973")
    expect(SCAN_ALERT_KINDS.every(k => scanAlertEnabled(on, k))).toBe(true)
    expect(scanAlertEnabled({ alerts: false, alert_events: null }, "scan")).toBe(false)
    expect(scanAlertEnabled({ alerts: true, alert_events: ["scan"] }, "tap_call")).toBe(false)
    expect(scanAlertEnabled({ alerts: true, alert_events: ["scan"] }, "scan")).toBe(true)
    const cfg = { default: { alerts: true }, campaigns: { x: { alerts: false }, y: { alert_events: ["optout"] } } }
    expect(scanPageSettings("x", cfg).alerts).toBe(false)
    expect(scanPageSettings("y", cfg)).toMatchObject({ alerts: true, alert_events: ["optout"] })
    expect(scanPageSettings("z", cfg)).toMatchObject({ alerts: true, alert_events: null })
  })
  it("the tapped line: the tap's own number, else the campaign line for the version", () => {
    const st = { lines: { A: "+16504364279", B: "+16506803671" } }
    expect(tappedLine({ number: "(650) 436-4279" }, st, "B")).toBe("+16504364279")
    expect(tappedLine({}, st, "B")).toBe("+16506803671")
    expect(tappedLine(null, st, "A")).toBe("+16504364279")
  })
})

let seq = 0
function row(at: string, event: string, extra: Partial<ScanEventRow> = {}): ScanEventRow {
  seq += 1
  return { id: seq, created_at: at, event, path: event === "scan" ? "/q/abc1234" : null, detail: {}, visitor_id: "v1", session_id: "s1", device: "iphone", city: "Sampletown", region: "CA", is_test: false, ...extra }
}

describe("summarizeScans", () => {
  const events: ScanEventRow[] = [
    row("2027-01-11T18:00:00Z", "scan"),
    row("2027-01-11T18:00:05Z", "video_play"),
    row("2027-01-11T18:00:20Z", "video_progress", { detail: { pct: 25 } }),
    row("2027-01-11T18:00:40Z", "video_progress", { detail: { pct: 50 } }),
    row("2027-01-11T18:01:00Z", "time_on_page", { path: "/q/abc1234", detail: { seconds: 30 } }),
    row("2027-01-11T18:01:30Z", "time_on_page", { path: "/q/abc1234", detail: { seconds: 70 } }),
    row("2027-01-11T18:02:00Z", "page_view", { path: "/about" }),
    row("2027-01-11T18:02:40Z", "time_on_page", { path: "/about", detail: { seconds: 40 } }),
    row("2027-01-11T18:03:00Z", "link_click", { detail: { href: "/reviews", text: "Reviews" } }),
    row("2027-01-14T03:00:00Z", "scan", { visitor_id: "v2", session_id: "s2", device: "desktop", city: "Othertown" }),
    row("2027-01-20T19:00:00Z", "scan", { session_id: "s3" }),
    row("2027-01-20T19:00:10Z", "video_complete", { session_id: "s3" }),
    row("2027-01-20T19:01:00Z", "checkback", { session_id: "s3", detail: { when: "1y" } }),
  ]
  it("counts scans, devices, video, taps and pages", () => {
    const s = summarizeScans(events, { contacted: false })
    expect(s.scans).toBe(3)
    expect(s.first_scan).toBe("2027-01-11T18:00:00Z")
    expect(s.last_scan).toBe("2027-01-20T19:00:00Z")
    expect(s.days_between_scans).toBe(9)
    expect(s.devices.map(d => [d.visitor_id, d.device])).toEqual([["v1", "iphone"], ["v2", "desktop"]])
    expect(s.video).toEqual({ plays: 1, furthest_pct: 100, completed: true, replays: 0 })
    expect(s.taps).toEqual({ link: 1, checkback: 1 })
    expect(s.checkback).toBe("1y")
    expect(s.pages_after_letter).toEqual([{ path: "/about", at: "2027-01-11T18:02:00Z", seconds: 40 }])
    expect(s.links).toEqual([{ href: "/reviews", text: "Reviews", at: "2027-01-11T18:03:00Z" }])
    expect(s.total_seconds).toBe(110)
    expect(s.location).toBe("Sampletown, CA")
    expect(s.heat).toBe("Scanned 3 times over 9 days, on 2 devices, watched the whole video, wants to hear back in 1 year or more, looked at 1 other page, never called")
  })
  it("reads like the brief's example", () => {
    const s = summarizeScans([
      row("2027-01-11T18:00:00Z", "scan"),
      row("2027-01-15T18:00:00Z", "scan"),
      row("2027-01-20T18:00:00Z", "scan"),
      row("2027-01-20T18:01:00Z", "video_complete"),
    ], { contacted: false })
    expect(s.heat).toBe("Scanned 3 times over 9 days, watched the whole video, never called")
  })
  it("says so when there is nothing, or an opt-out", () => {
    expect(summarizeScans([]).heat).toBe("No activity yet")
    expect(summarizeScans([row("2027-01-11T18:00:00Z", "scan"), row("2027-01-11T18:01:00Z", "optout")]).heat).toBe("Asked to be taken off the list, scanned once")
  })
  it("timeline: newest first, plain words, bookkeeping left out", () => {
    const t = scanTimeline(events)
    expect(t[0].text).toBe("Asked to hear back in 1 year or more")
    expect(t[0].when).toBe("Jan 20, 2027, 11:01 AM")
    expect(t.some(x => /time|scroll/i.test(x.text))).toBe(false)
    expect(t.find(x => x.text.startsWith("Looked at"))?.text).toBe("Looked at the about page on the website")
    expect(describeScanEvent({ event: "form_submit", path: null, detail: { phone: "555-0100", note: "Call me" } })).toBe('Sent the form with the number 555-0100: "Call me"')
    expect(describeScanEvent({ event: "something_new", path: null, detail: {} })).toBe("Did something on the page (something_new)")
  })
})

describe("summarizeScans — sound, page parts, cold feet", () => {
  it("sound in plain words", () => {
    expect(soundFrom([])).toBeNull()
    expect(soundFrom([true, true])).toBe("on")
    expect(soundFrom([false])).toBe("muted")
    expect(soundFrom([false, true])).toBe("turned_on")
    expect(soundFrom([true, false])).toBe("turned_off")
    const s = summarizeScans([
      row("2027-01-11T18:00:00Z", "scan"),
      row("2027-01-11T18:00:05Z", "video_sound", { detail: { on: false } }),
      row("2027-01-11T18:00:20Z", "video_sound", { detail: { on: true } }),
      row("2027-01-11T18:00:40Z", "video_progress", { detail: { pct: 75 } }),
    ])
    expect(s.sound).toBe("turned_on")
    expect(s.sound_words).toBe("turned the sound on partway")
    expect(s.heat).toContain("watched 75% of the video, turned the sound on partway")
    const on = summarizeScans([row("2027-01-11T18:00:00Z", "scan"), row("2027-01-11T18:00:05Z", "video_sound", { detail: { on: true } }), row("2027-01-11T18:00:40Z", "video_progress", { detail: { pct: 75 } })])
    expect(on.heat).toContain("watched 75% of the video with sound on")
    expect(summarizeScans([row("2027-01-11T18:00:00Z", "scan")]).sound_words).toBeNull()
  })
  it("which parts of the page they stopped on, with seconds", () => {
    const s = summarizeScans([
      row("2027-01-11T18:00:00Z", "scan"),
      row("2027-01-11T18:00:05Z", "section_view", { detail: { section: "how" } }),
      row("2027-01-11T18:00:30Z", "section_time", { detail: { sections: { reviews: 10, how: 9 } } }),
      row("2027-01-11T18:01:00Z", "section_time", { detail: { sections: { reviews: 14, how: 9 } } }),
      row("2027-01-11T18:01:05Z", "section_view", { detail: { section: "optout" } }),
    ])
    expect(s.sections_words).toBe("Reviews 14 s, How it works 9 s, Opt-out")
    expect(s.heat).toContain("stopped longest on Reviews (14 s)")
    expect(scanTimeline([row("2027-01-11T18:00:05Z", "section_view", { detail: { section: "how" } })])).toEqual([])
  })
  it("cold feet is counted and said plainly", () => {
    const s = summarizeScans([
      row("2027-01-11T18:00:00Z", "scan"),
      row("2027-01-11T18:01:00Z", "tap_call"),
      row("2027-01-11T18:11:00Z", "cold_feet", { detail: { tap_ts: "2027-01-11T18:01:00Z" } }),
    ])
    expect(s.cold_feet).toBe(1)
    expect(s.heat).toBe("Scanned once, tapped Call, no call came in")
    expect(scanTimeline([row("2027-01-11T18:11:00Z", "cold_feet")])[0].text).toBe("Tapped Call, but no call came in within 10 minutes")
  })
})

// ── Warm letters (Ryan 12-9): same page, warm line, a video per tier, WARM LEAD on every alert ──
describe("warm letters", () => {
  const WARM_ID = "e80decd1-3888-448b-b428-12294115af36"
  const vip = { ...RECORD, piece: "VIP", arm: null }
  const warm = { ...RECORD, piece: "WARM", arm: null }

  it("tiers come from the piece; big-drop letters have none", () => {
    expect(warmTier(vip)).toBe("VIP")
    expect(warmTier(warm)).toBe("WARM")
    expect(warmTier({ ...RECORD, piece: "B", arm: "B" })).toBeNull()
    expect(warmTag("VIP")).toBe("🔥 WARM LEAD (VIP)")
    expect(warmTag("WARM")).toBe("🔥 WARM LEAD")
    expect(warmTag(null)).toBeNull()
  })

  it("the page uses the warm line and the tier's own video", () => {
    const v = buildPagePayload({ record: vip, parentCampaignId: WARM_ID, test: true, optedOut: false, hasPhoto: false })
    const w = buildPagePayload({ record: warm, parentCampaignId: WARM_ID, test: true, optedOut: false, hasPhoto: false })
    for (const p of [v, w]) {
      expect(p.call_number).toBe("+14084930632")
      expect(p.text_number).toBe("+14084930632")
    }
    expect(v.video.id).toBe("letter-jan27-vip")
    expect(w.video.id).toBe("letter-jan27-warm")
    expect(v.warm).toBe("VIP")
    expect(w.warm).toBe("WARM")
  })

  it("big-drop pages keep their A / B lines and video, no warm flag", () => {
    const b = buildPagePayload({ record: { ...RECORD, piece: "B", arm: "B" }, parentCampaignId: "e49dfeef-c98a-41fa-a855-6715c22c0973", test: false, optedOut: false, hasPhoto: false })
    expect(b.call_number).toBe("+16506803671")
    expect(b.video.id).toBe("letter-jan27")
    expect(b.warm).toBeNull()
  })

  it("every alert from a warm letter says WARM LEAD (VIP when VIP); big-drop alerts don't", () => {
    for (const kind of SCAN_ALERT_KINDS) {
      const base = { kind, test: true, event: null, device: "iphone" as const, place: null }
      expect(scanAlertText({ ...base, record: vip }).split("\n")[0]).toContain("WARM LEAD (VIP)")
      const w = scanAlertText({ ...base, record: warm }).split("\n")[0]
      expect(w).toContain("WARM LEAD")
      expect(w).not.toContain("(VIP)")
      expect(scanAlertText({ ...base, record: { ...RECORD, piece: "B", arm: "B" } })).not.toContain("WARM")
    }
  })

  it("the cold-feet line for a warm tap is the warm line", () => {
    expect(tappedLine(null, scanPageSettings(WARM_ID), "VIP")).toBe("+14084930632")
  })
})

describe("warm VIP clips (Ryan 12-9)", () => {
  const WARM_ID = "e80decd1-3888-448b-b428-12294115af36"
  const vip = { ...RECORD, piece: "VIP", arm: "C", scan_code: "Abc2345" }
  it("a VIP with a clip plays it; without one, the VIP video; warm never gets a clip", () => {
    const base = scanPageSettings(WARM_ID)
    const withClip = { ...base, clips: { abc2345: { src: "/assets/videos/warm/vip-abc2345.mp4" } } }
    const payload = (rec: ScanRecord, s: typeof base) => {
      // buildPagePayload reads the config; check the same choice through a config-shaped stub
      return buildPagePayload({ record: rec, parentCampaignId: WARM_ID, test: true, optedOut: false, hasPhoto: false, settingsOverride: s })
    }
    expect(payload(vip, base).video.src).toBe(base.videos!.VIP.src)
    expect(payload(vip, withClip).video.src).toBe("/assets/videos/warm/vip-abc2345.mp4")
    expect(payload(vip, withClip).video.id).toBe("letter-jan27-vip")
    expect(payload({ ...vip, piece: "WARM" }, withClip).video.src).toBe(base.videos!.WARM.src)
    expect(payload(vip, { ...base, clips: { abc2345: { src: "https://evil.example/x.mp4" } } }).video.src).toBe(base.videos!.VIP.src)
  })
})
