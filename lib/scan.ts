// Letter scan tracking — the pure half (MF January 2027,
// briefs/BRIEF_MF_JAN27_LIST_AND_SCAN_PAGE_2026-12-03.md, Task 2).
//
// B letters carry a QR code → lrghomes.com/q/<code>. The website's function
// asks /api/scan/page for what to show and posts what the visitor does to
// /api/scan/event. This file holds everything that needs no database:
// validating a batch of events, test mode, the page payload, the plain-words
// timeline and summarizeScans (the heat line on the card and the scans page).
// The database half is lib/scanServer.ts. Safe to import from the browser.
//
// Privacy (owner's rule): the page payload carries only what was printed on
// the visitor's own letter about the building — never the owner's name or
// mailing address. buildPagePayload picks its fields one by one; the tests
// check the name and mailing address never appear in it.

import scanPageConfig from "@/config/scan-page.json"

const TZ = "America/Los_Angeles"

// ── Codes, events, devices ────────────────────────────────────────────────

/** A scan code as printed: letters + digits. Anything else (wildcards, spaces) is no code. */
export function normalizeScanCode(raw: unknown): string | null {
  if (typeof raw !== "string") return null
  const s = raw.trim().toLowerCase()
  return /^[a-z0-9]{4,16}$/.test(s) ? s : null
}

export const EVENT_NAME_RE = /^[a-z0-9_]{1,40}$/
export const MAX_EVENTS_PER_CALL = 50
export const MAX_DETAIL_BYTES = 2048

export type ScanDevice = "iphone" | "android" | "tablet" | "desktop" | "other"

/** iphone | android | tablet | desktop | other, from the browser's user agent. */
export function deviceFromUserAgent(ua: string | null | undefined): ScanDevice {
  const s = ua ?? ""
  if (/iPad|Tablet|PlayBook|Silk|Kindle/i.test(s) || (/Android/i.test(s) && !/Mobile/i.test(s))) return "tablet"
  if (/iPhone|iPod/i.test(s)) return "iphone"
  if (/Android/i.test(s)) return "android"
  if (/Windows|Macintosh|Mac OS X|X11|Linux|CrOS/i.test(s)) return "desktop"
  return "other"
}

/** Link previews, crawlers, scripts — nothing they send is stored. An empty user agent counts as one. */
export function isBotUserAgent(ua: string | null | undefined): boolean {
  const s = (ua ?? "").trim()
  if (!s) return true
  return /bot\b|bot\/|crawl|spider|slurp|preview|facebookexternalhit|embedly|whatsapp|telegram|discord|skype|slack|headless|lighthouse|pingdom|uptime|monitor|curl\/|wget|python-|httpclient|go-http|node-fetch|axios|okhttp|java\//i.test(s)
}

export const DEVICE_LABEL: Record<ScanDevice, string> = {
  iphone: "iPhone",
  android: "Android phone",
  tablet: "tablet",
  desktop: "computer",
  other: "unknown device",
}

const str = (v: unknown, max: number): string | null => {
  if (typeof v !== "string") return null
  const s = v.trim().slice(0, max)
  return s || null
}

const ID_RE = /^[A-Za-z0-9_-]{6,100}$/

export interface IncomingEvent {
  event: string
  path: string | null
  detail: Record<string, unknown>
  /** When it happened: the browser's time when believable, else the server's. */
  at: Date
}

export interface ScanBatch {
  code: string
  visitor_id: string
  session_id: string | null
  referrer: string | null
  user_agent: string | null
  device: ScanDevice
  country: string | null
  region: string | null
  city: string | null
  events: IncomingEvent[]
}

/** A detail object, or {} — capped at 2 KB (an oversized one keeps only a marker). */
export function capDetail(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {}
  let json: string
  try { json = JSON.stringify(raw) } catch { return {} }
  if (new TextEncoder().encode(json).length <= MAX_DETAIL_BYTES) return JSON.parse(json) as Record<string, unknown>
  return { _truncated: true }
}

/**
 * The POST body → a clean batch, or null when nothing should be stored (bad
 * body, no code, no visitor id, a bot, no valid events). The browser's
 * timestamp is used when it is within the last day and not in the future
 * (events queued and sent on page close keep their real order); otherwise
 * the server's clock.
 */
export function parseScanBatch(body: unknown, now: Date = new Date()): ScanBatch | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null
  const b = body as Record<string, unknown>
  const code = normalizeScanCode(b.code)
  const visitor = str(b.visitor_id, 100)
  if (!code || !visitor || !ID_RE.test(visitor)) return null
  const userAgent = str(b.user_agent, 400)
  if (isBotUserAgent(userAgent)) return null
  const session = str(b.session_id, 100)
  const geo = (b.geo && typeof b.geo === "object" && !Array.isArray(b.geo) ? b.geo : {}) as Record<string, unknown>
  if (!Array.isArray(b.events)) return null
  const events: IncomingEvent[] = []
  for (const raw of b.events.slice(0, MAX_EVENTS_PER_CALL)) {
    if (!raw || typeof raw !== "object") continue
    const e = raw as Record<string, unknown>
    const name = typeof e.event === "string" ? e.event.trim() : ""
    if (!EVENT_NAME_RE.test(name)) continue
    const ts = typeof e.ts === "number" && Number.isFinite(e.ts) ? e.ts : null
    const okTs = ts !== null && ts <= now.getTime() + 60_000 && ts >= now.getTime() - 24 * 3600_000
    events.push({
      event: name,
      path: str(e.path, 300),
      detail: capDetail(e.detail),
      at: okTs ? new Date(Math.min(ts as number, now.getTime())) : now,
    })
  }
  if (!events.length) return null
  return {
    code,
    visitor_id: visitor,
    session_id: session && ID_RE.test(session) ? session : null,
    referrer: str(b.referrer, 500),
    user_agent: userAgent,
    device: deviceFromUserAgent(userAgent),
    country: str(geo.country, 60),
    region: str(geo.region, 60),
    city: str(geo.city, 100),
    events,
  }
}

// ── Test mode ─────────────────────────────────────────────────────────────

export function pacificDay(at: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(at)
}

/**
 * A test event: the record is a seed, or its campaign has no first drop
 * date, or today (Pacific) is before it. Test events are stored, shown and
 * alerted ("TEST · "), never counted, never a do-not-contact write or a lead.
 */
export function isTestScan(
  record: { is_seed: boolean | null },
  firstDropDate: string | null | undefined,
  now: Date = new Date()
): boolean {
  if (record.is_seed) return true
  if (!firstDropDate) return true
  return pacificDay(now) < firstDropDate.slice(0, 10)
}

/** True once the campaign's first batch has dropped (Pacific). */
export function campaignStarted(firstDropDate: string | null | undefined, now: Date = new Date()): boolean {
  return !!firstDropDate && pacificDay(now) >= firstDropDate.slice(0, 10)
}

// ── The page payload ──────────────────────────────────────────────────────

/** The mail_records columns the scan code needs. Owner name + mailing address are only for alerts and the do-not-contact write. */
export interface ScanRecord {
  id: string
  campaign_id: string
  scan_code: string | null
  printed_name: string | null
  owner_name: string | null
  site_address: string | null
  site_city: string | null
  site_zip: string | null
  parcel_number: string | null
  mail_address: string | null
  mail_city: string | null
  mail_state: string | null
  mail_zip: string | null
  county: string | null
  piece: string | null
  arm: string | null
  is_seed: boolean | null
  owned_since: number | null
  units: number | null
  latitude: number | null
  longitude: number | null
}

export const SCAN_RECORD_COLUMNS =
  "id, campaign_id, scan_code, printed_name, owner_name, site_address, site_city, site_zip, parcel_number, mail_address, mail_city, mail_state, mail_zip, county, piece, arm, is_seed, owned_since, units, latitude, longitude"

/** "A" | "B" — the letter version (the piece; else the arm when it is A or B). */
export function letterVersion(r: Pick<ScanRecord, "piece" | "arm">): string | null {
  const p = (r.piece ?? "").trim().toUpperCase()
  if (p) return p
  const a = (r.arm ?? "").trim().toUpperCase()
  return a === "A" || a === "B" ? a : null
}

export interface ScanVideo { id: string; src: string; src_small: string | null; poster: string | null; label: string | null }
export interface ScanPageSettings {
  lines: Record<string, string>
  text_body: string
  video: ScanVideo
  /** Off switch for every Telegram alert of this campaign (side effects still happen). */
  alerts: boolean
  /** The alert kinds that are sent; null = all of them (SCAN_ALERT_KINDS). */
  alert_events: string[] | null
}

type ScanPageConfigEntry = Partial<ScanPageSettings> & { name?: string }

/** The page settings for a parent campaign (config/scan-page.json), else the default entry. */
export function scanPageSettings(
  parentCampaignId: string | null | undefined,
  config: { default: ScanPageConfigEntry; campaigns: Record<string, ScanPageConfigEntry> } = scanPageConfig as unknown as {
    default: ScanPageConfigEntry
    campaigns: Record<string, ScanPageConfigEntry>
  }
): ScanPageSettings {
  const own = parentCampaignId ? config.campaigns[parentCampaignId] : undefined
  const pick = <K extends keyof ScanPageSettings>(k: K): ScanPageSettings[K] | undefined =>
    (own && own[k] !== undefined ? own[k] : config.default[k]) as ScanPageSettings[K] | undefined
  const events = pick("alert_events")
  return {
    lines: pick("lines") ?? {},
    text_body: pick("text_body") ?? "",
    video: pick("video") as ScanVideo,
    alerts: pick("alerts") !== false,
    alert_events: Array.isArray(events) ? events.map(String) : null,
  }
}

/** Is this alert kind switched on for the campaign? */
export function scanAlertEnabled(settings: Pick<ScanPageSettings, "alerts" | "alert_events">, kind: ScanAlertKind): boolean {
  if (!settings.alerts) return false
  return !settings.alert_events || settings.alert_events.includes(kind)
}

/** The line a Call tap dials: the tap's own number when it sent one, else the campaign's line for this letter version. */
export function tappedLine(detail: Record<string, unknown> | null | undefined, settings: Pick<ScanPageSettings, "lines">, version: string | null): string | null {
  const raw = typeof detail?.number === "string" ? detail.number.replace(/\D/g, "") : ""
  if (raw.length === 10) return `+1${raw}`
  if (raw.length === 11 && raw.startsWith("1")) return `+${raw}`
  return (version && settings.lines[version]) || settings.lines.B || Object.values(settings.lines)[0] || null
}

/** Parent campaign ids that have a scan page of their own (the Campaign Performance link). */
export function scanPageCampaignIds(): string[] {
  return Object.keys((scanPageConfig as unknown as { campaigns: Record<string, unknown> }).campaigns)
}

/** "+16506803671" → "(650) 680-3671". */
export function displayPhone(e164: string): string {
  const d = e164.replace(/\D/g, "").slice(-10)
  return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : e164
}

export interface ScanPagePayload {
  ok: true
  code: string
  version: string | null
  test: boolean
  opted_out: boolean
  property: { address: string | null; city: string | null; state: string; zip: string | null }
  owned_since: number | null
  units: number | null
  has_photo: boolean
  call_number: string | null
  call_display: string | null
  text_number: string | null
  text_body: string
  video: ScanVideo
  nearby: null
}

/** What /q/<code> shows. Every field is picked by hand: nothing about the person beyond their own letter. */
export function buildPagePayload(args: {
  record: ScanRecord
  parentCampaignId: string | null
  test: boolean
  optedOut: boolean
  hasPhoto: boolean
}): ScanPagePayload {
  const { record } = args
  const settings = scanPageSettings(args.parentCampaignId)
  const version = letterVersion(record)
  const line = (version && settings.lines[version]) || settings.lines.B || Object.values(settings.lines)[0] || null
  const street = record.site_address?.trim() || null
  return {
    ok: true,
    code: (record.scan_code ?? "").toLowerCase(),
    version,
    test: args.test,
    opted_out: args.optedOut,
    property: { address: street, city: record.site_city?.trim() || null, state: "CA", zip: record.site_zip?.trim() || null },
    owned_since: typeof record.owned_since === "number" ? record.owned_since : null,
    units: typeof record.units === "number" ? record.units : null,
    has_photo: args.hasPhoto,
    call_number: line,
    call_display: line ? displayPhone(line) : null,
    text_number: line,
    text_body: settings.text_body.replace("{address}", street ?? "your building"),
    video: settings.video,
    nearby: null,
  }
}

// ── Side effects: what deserves an alert ──────────────────────────────────

/** Alert kinds — also the names used in config/scan-page.json `alert_events`. */
export const SCAN_ALERT_KINDS = [
  "scan",
  "video_complete",
  "tap_option",
  "checkback",
  "form_submit",
  "optout",
  "tap_call",
  "tap_text",
  "cold_feet",
  "second_device",
] as const
export type ScanAlertKind = (typeof SCAN_ALERT_KINDS)[number]

const EVENT_KINDS: ReadonlySet<string> = new Set(SCAN_ALERT_KINDS.filter(k => k !== "second_device"))

/**
 * The side effects a batch asks for, before the once-per-day claim. Each
 * kind at most once per batch, with the first event that triggered it.
 * `priorVisitors` = the other visitor ids already seen on this code (same
 * test / real class), read BEFORE this batch was stored. cold_feet is
 * never sent by the browser: only the sweep writes it (a posted one is
 * stored, never alerted).
 */
export function plannedScanEffects(
  batch: Pick<ScanBatch, "visitor_id" | "events">,
  priorVisitors: readonly string[]
): { kind: ScanAlertKind; event: IncomingEvent | null }[] {
  const out: { kind: ScanAlertKind; event: IncomingEvent | null }[] = []
  const seen = new Set<string>()
  for (const e of batch.events) {
    if (e.event === "cold_feet" || !EVENT_KINDS.has(e.event) || seen.has(e.event)) continue
    seen.add(e.event)
    out.push({ kind: e.event as ScanAlertKind, event: e })
  }
  const others = priorVisitors.filter(v => v !== batch.visitor_id)
  if (others.length > 0 && !priorVisitors.includes(batch.visitor_id)) out.push({ kind: "second_device", event: null })
  return out
}

/**
 * The claim key that makes a side effect happen at most once per record per
 * kind per Pacific day. Test and real are separate, so the real first scan
 * still alerts after the test ones.
 */
export function scanClaimKey(kind: ScanAlertKind, test: boolean, at: Date): string {
  return `${test ? "test:" : ""}${kind}:${pacificDay(at)}`
}

/** "visit 3, 9 days after the first" — scan days so far (including today) and days since the first. */
export function scanVisit(events: readonly Pick<ScanEventRow, "event" | "created_at">[], now: Date): { visit: number; daysAfterFirst: number } {
  const days = new Set(events.filter(e => e.event === "scan").map(e => pacificDay(new Date(e.created_at))))
  days.add(pacificDay(now))
  const sorted = Array.from(days).sort()
  const dayNum = (d: string) => Math.round(new Date(`${d}T00:00:00Z`).getTime() / DAY_MS)
  return { visit: sorted.length, daysAfterFirst: dayNum(pacificDay(now)) - dayNum(sorted[0]) }
}

export function escHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
}

const OPTION_WORDS: Record<string, string> = { number: "asked for a number", curious: "said they're just curious" }
const CHECKBACK_WORDS: Record<string, string> = { "6m": "6 months", "1y": "1 year", "2y": "2 years" }

/** The building as printed: "123 Main St, San Jose · 4 units". */
export function buildingLine(r: Pick<ScanRecord, "site_address" | "site_city" | "units">): string {
  const where = [r.site_address, r.site_city].filter(Boolean).join(", ") || "(no address on the record)"
  return typeof r.units === "number" && r.units > 0 ? `${where} · ${r.units} unit${r.units === 1 ? "" : "s"}` : where
}

/** The Telegram alert for one side effect (HTML). */
export function scanAlertText(args: {
  kind: ScanAlertKind
  test: boolean
  record: Pick<ScanRecord, "printed_name" | "owner_name" | "site_address" | "site_city" | "units" | "piece" | "arm">
  event: IncomingEvent | null
  device: ScanDevice
  place: string | null
  deviceCount?: number
  /** kind "scan": which visit this is (scanVisit). */
  visit?: { visit: number; daysAfterFirst: number }
  heat?: string | null
  /** Extra lines (do-not-contact result, lead result). */
  extra?: string[]
  /** A card already linked to this letter. */
  cardName?: string | null
}): string {
  const { kind, record, event } = args
  const d = event?.detail ?? {}
  const v = args.visit
  const tapAt = typeof d.tap_ts === "string" || typeof d.tap_ts === "number" ? new Date(d.tap_ts) : null
  const what: Record<ScanAlertKind, string> = {
    scan: !v || v.visit <= 1
      ? "📱 <b>Letter scanned</b> — first scan"
      : `📱 <b>Letter scanned</b> — back again: visit ${v.visit}, ${plural(v.daysAfterFirst, "day")} after the first`,
    tap_call: "📞 <b>Letter page</b> — tapped Call",
    tap_text: "💬 <b>Letter page</b> — tapped Text",
    cold_feet: `📵 <b>Letter page</b> — tapped Call${tapAt && !Number.isNaN(tapAt.getTime()) ? ` at ${escHtml(fmtWhen(tapAt))}` : ""}, no call came in`,
    video_complete: "▶️ <b>Letter page</b> — watched the whole video",
    tap_option: `👆 <b>Letter page</b> — ${OPTION_WORDS[String(d.option)] ?? `tapped "${escHtml(String(d.option ?? "an answer"))}"`}`,
    checkback: `📅 <b>Letter page</b> — check back in ${CHECKBACK_WORDS[String(d.when)] ?? escHtml(String(d.when ?? "later"))}`,
    form_submit: "📝 <b>Letter page</b> — sent the form",
    optout: "🚫 <b>Letter page</b> — asked to be taken off the list",
    second_device: `📱 <b>Letter page</b> — opened on another device${args.deviceCount ? ` (${args.deviceCount} devices now)` : ""}`,
  }
  const who = record.printed_name || record.owner_name || "(no name on the letter)"
  const version = letterVersion(record)
  const lines = [
    `${args.test ? "TEST · " : ""}${what[kind]}`,
    `<b>${escHtml(who)}</b>`,
    `🏢 ${escHtml(buildingLine(record))}`,
    [version ? `Letter ${version}` : null, DEVICE_LABEL[args.device], args.place ? escHtml(args.place) : null].filter(Boolean).join(" · "),
  ]
  if (kind === "form_submit") {
    if (typeof d.phone === "string" && d.phone.trim()) lines.push(`📞 ${escHtml(d.phone.trim().slice(0, 40))}`)
    if (typeof d.note === "string" && d.note.trim()) lines.push(`💬 "${escHtml(d.note.trim().slice(0, 300))}"`)
  }
  if (args.cardName) lines.push(`🗂 Already a card: ${escHtml(args.cardName)}`)
  if (args.heat) lines.push("", `🔥 ${escHtml(args.heat)}`)
  for (const x of args.extra ?? []) lines.push(x)
  return lines.join("\n")
}

// ── Stored events → plain words ───────────────────────────────────────────

export interface ScanEventRow {
  id?: number
  created_at: string
  event: string
  path: string | null
  detail: Record<string, unknown> | null
  visitor_id: string
  session_id: string | null
  device: string | null
  country?: string | null
  region?: string | null
  city?: string | null
  is_test: boolean
}

/** "Jan 20, 2027, 3:14 PM" in Pacific time. */
export function fmtWhen(iso: string | Date): string {
  const d = typeof iso === "string" ? new Date(iso) : iso
  return d.toLocaleString("en-US", { timeZone: TZ, month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" })
}

/** "Jan 20, 2027" in Pacific time. */
export function fmtDay(iso: string | Date): string {
  const d = typeof iso === "string" ? new Date(iso) : iso
  return d.toLocaleDateString("en-US", { timeZone: TZ, month: "short", day: "numeric", year: "numeric" })
}

function pageName(path: string | null): string {
  const p = (path ?? "").split(/[?#]/)[0]
  if (!p || p === "/") return "the home page"
  if (/^\/q\//.test(p)) return "the letter page"
  return `the ${p.replace(/^\/+|\/+$/g, "").replace(/[-_/]+/g, " ")} page`
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

function fmtSeconds(s: number): string {
  if (s < 60) return plural(Math.round(s), "second")
  const m = Math.round(s / 60)
  return plural(m, "minute")
}

/**
 * One event in plain words ("Watched half the video"), or null for the
 * bookkeeping events folded into the summary instead (time on page, scroll
 * depth).
 */
export function describeScanEvent(e: Pick<ScanEventRow, "event" | "path" | "detail">): string | null {
  const d = e.detail ?? {}
  switch (e.event) {
    case "scan": return "Opened the letter page"
    case "page_view": return `Looked at ${pageName(e.path)} on the website`
    case "video_play": return "Started the video"
    case "video_progress": {
      const pct = Number(d.pct)
      return pct === 50 ? "Watched half the video" : Number.isFinite(pct) ? `Watched ${pct}% of the video` : "Kept watching the video"
    }
    case "video_complete": return "Watched the whole video"
    case "video_replay": return "Watched the video again"
    case "tap_call": return "Tapped Call"
    case "tap_text": return "Tapped Text"
    case "tap_option": return OPTION_WORDS[String(d.option)] ? cap(OPTION_WORDS[String(d.option)]) : `Tapped the answer "${String(d.option ?? "")}"`
    case "checkback": return `Asked to hear back in ${CHECKBACK_WORDS[String(d.when)] ?? String(d.when ?? "a while")}`
    case "form_open": return "Opened the form"
    case "form_submit": {
      const phone = typeof d.phone === "string" && d.phone.trim() ? ` with the number ${d.phone.trim().slice(0, 40)}` : ""
      const note = typeof d.note === "string" && d.note.trim() ? `: "${d.note.trim().slice(0, 200)}"` : ""
      return `Sent the form${phone}${note}`
    }
    case "optout": return "Asked to be taken off the mailing list"
    case "link_click": {
      const label = typeof d.text === "string" && d.text.trim() ? `"${d.text.trim().slice(0, 80)}"` : typeof d.href === "string" ? d.href.slice(0, 120) : "a link"
      return `Tapped the link ${label}`
    }
    case "video_sound": return d.on === true ? "Turned the video's sound on" : d.on === false ? "Muted the video" : null
    case "cold_feet": return "Tapped Call, but no call came in within 10 minutes"
    case "time_on_page":
    case "scroll_depth":
    case "section_view":
    case "section_time":
      return null
    default:
      return `Did something on the page (${e.event})`
  }
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

export interface TimelineItem { at: string; when: string; text: string; device: string; is_test: boolean }

/** Newest first, bookkeeping events left out. */
export function scanTimeline(events: readonly ScanEventRow[]): TimelineItem[] {
  return [...events]
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .flatMap(e => {
      const text = describeScanEvent(e)
      if (!text) return []
      const device = DEVICE_LABEL[(e.device as ScanDevice) ?? "other"] ?? DEVICE_LABEL.other
      return [{ at: e.created_at, when: fmtWhen(e.created_at), text, device, is_test: e.is_test }]
    })
}

// ── summarizeScans ────────────────────────────────────────────────────────

export interface ScanDeviceSummary { visitor_id: string; device: string; first_seen: string; last_seen: string }
export interface ScanPageVisit { path: string | null; at: string; seconds: number | null }

export interface ScanSummary {
  events: number
  scans: number
  first_scan: string | null
  last_scan: string | null
  last_activity: string | null
  /** Whole days from the first scan to the last (0 = all on one day). */
  days_between_scans: number | null
  devices: ScanDeviceSummary[]
  video: { plays: number; furthest_pct: number; completed: boolean; replays: number }
  /** call, text, option:number, option:curious, link, form_open, form_submit, optout … */
  taps: Record<string, number>
  checkback: string | null
  form_submitted: boolean
  opted_out: boolean
  /** Pages after the letter page, in order, with seconds on each when known. */
  pages_after_letter: ScanPageVisit[]
  links: { href: string | null; text: string | null; at: string }[]
  /** Video sound: on the whole time, muted the whole time, turned on / off partway, or null (unknown). */
  sound: ScanSound | null
  /** sound in plain words ("sound on"), null when unknown. */
  sound_words: string | null
  /** Parts of the letter page they stopped on, longest first (seconds null = seen, time unknown). */
  sections: { id: string; label: string; seconds: number | null }[]
  /** "Reviews 14 s, How it works 9 s", or null. */
  sections_words: string | null
  /** Call taps with no call on the line within 10 minutes (written by the sweep). */
  cold_feet: number
  total_seconds: number
  location: string | null
  heat: string
}

const DAY_MS = 24 * 3600_000

export type ScanSound = "on" | "muted" | "turned_on" | "turned_off"
const SOUND_WORDS: Record<ScanSound, string> = {
  on: "sound on",
  muted: "muted the whole time",
  turned_on: "turned the sound on partway",
  turned_off: "turned the sound off partway",
}

export const SECTION_LABELS: Record<string, string> = {
  top: "Top",
  video: "Video",
  contact: "Call / text buttons",
  how: "How it works",
  options: "Options",
  reviews: "Reviews",
  nearby: "Nearby",
  optout: "Opt-out",
}

/** From the video_sound events in order. */
export function soundFrom(values: readonly boolean[]): ScanSound | null {
  if (!values.length) return null
  if (values.every(v => v)) return "on"
  if (values.every(v => !v)) return "muted"
  return values[0] ? "turned_off" : "turned_on"
}

function pacificDayNumber(iso: string): number {
  return Math.round(new Date(`${pacificDay(new Date(iso))}T00:00:00Z`).getTime() / DAY_MS)
}

/**
 * Everything the card and the scans page say about one letter, from its
 * events (pass real and test separately — they are never mixed in counts).
 * `contacted` = the person is already a card (called, texted or sent the
 * form); unknown → the heat line only speaks about the page's own buttons.
 */
export function summarizeScans(events: readonly ScanEventRow[], opts: { contacted?: boolean } = {}): ScanSummary {
  const ev = [...events].sort((a, b) => a.created_at.localeCompare(b.created_at) || (a.id ?? 0) - (b.id ?? 0))
  const scans = ev.filter(e => e.event === "scan")
  const devices = new Map<string, ScanDeviceSummary>()
  const taps: Record<string, number> = {}
  const bump = (k: string) => { taps[k] = (taps[k] ?? 0) + 1 }
  let furthest = 0, completed = false, replays = 0, plays = 0
  let checkback: string | null = null
  const links: ScanSummary["links"] = []
  const places = new Map<string, number>()
  const soundValues: boolean[] = []
  let coldFeet = 0
  const sectionSeen = new Set<string>()
  // section_time may be sent once or as a running total: the largest per session + section.
  const sectionBySession = new Map<string, number>()

  for (const e of ev) {
    const d = e.detail ?? {}
    const dv = devices.get(e.visitor_id)
    if (dv) dv.last_seen = e.created_at
    else devices.set(e.visitor_id, { visitor_id: e.visitor_id, device: e.device ?? "other", first_seen: e.created_at, last_seen: e.created_at })
    const place = [e.city, e.region].filter(Boolean).join(", ")
    if (place) places.set(place, (places.get(place) ?? 0) + 1)
    switch (e.event) {
      case "video_play": plays += 1; break
      case "video_progress": { const p = Number(d.pct); if (Number.isFinite(p)) furthest = Math.max(furthest, Math.min(100, p)); break }
      case "video_complete": completed = true; furthest = 100; break
      case "video_replay": replays += 1; break
      case "tap_call": bump("call"); break
      case "tap_text": bump("text"); break
      case "tap_option": bump(`option:${String(d.option ?? "other")}`); break
      case "checkback": bump("checkback"); checkback = String(d.when ?? "") || null; break
      case "form_open": bump("form_open"); break
      case "form_submit": bump("form_submit"); break
      case "optout": bump("optout"); break
      case "video_sound": if (typeof d.on === "boolean") soundValues.push(d.on); break
      case "cold_feet": coldFeet += 1; break
      case "section_view": if (typeof d.section === "string" && d.section) sectionSeen.add(d.section.slice(0, 40)); break
      case "section_time": {
        const secs = d.sections && typeof d.sections === "object" && !Array.isArray(d.sections) ? (d.sections as Record<string, unknown>) : {}
        for (const [id, raw] of Object.entries(secs)) {
          const n = Number(raw)
          if (!Number.isFinite(n) || n < 0) continue
          const k = `${e.session_id ?? e.visitor_id}|${id.slice(0, 40)}`
          sectionBySession.set(k, Math.max(sectionBySession.get(k) ?? 0, Math.min(n, 6 * 3600)))
          sectionSeen.add(id.slice(0, 40))
        }
        break
      }
      case "link_click":
        bump("link")
        links.push({ href: typeof d.href === "string" ? d.href.slice(0, 300) : null, text: typeof d.text === "string" ? d.text.slice(0, 120) : null, at: e.created_at })
        break
    }
  }

  // Visits: every scan / page_view starts one. Seconds = the largest
  // time_on_page for the same session + path before that session's next
  // visit (the site may send it once or as a running total).
  type Visit = ScanPageVisit & { session: string; letter: boolean }
  const visits: Visit[] = []
  const openBySession = new Map<string, Visit>()
  for (const e of ev) {
    const session = e.session_id ?? e.visitor_id
    if (e.event === "scan" || e.event === "page_view") {
      const v: Visit = { path: e.path, at: e.created_at, seconds: null, session, letter: e.event === "scan" }
      visits.push(v)
      openBySession.set(session, v)
    } else if (e.event === "time_on_page") {
      const s = Number((e.detail ?? {}).seconds)
      const open = openBySession.get(session)
      if (open && Number.isFinite(s) && s >= 0 && (!e.path || !open.path || e.path === open.path)) {
        open.seconds = Math.max(open.seconds ?? 0, Math.min(s, 6 * 3600))
      }
    }
  }
  const firstLetter = visits.findIndex(v => v.letter)
  const pagesAfter = (firstLetter >= 0 ? visits.slice(firstLetter + 1) : visits)
    .filter(v => !v.letter)
    .map(({ path, at, seconds }) => ({ path, at, seconds }))
  const totalSeconds = visits.reduce((a, v) => a + (v.seconds ?? 0), 0)

  const firstScan = scans[0]?.created_at ?? null
  const lastScan = scans.length ? scans[scans.length - 1].created_at : null
  const daysBetween = firstScan && lastScan ? pacificDayNumber(lastScan) - pacificDayNumber(firstScan) : null
  const location = Array.from(places.entries()).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null
  const sound = soundFrom(soundValues)
  const sectionSecs = new Map<string, number>()
  for (const [k, n] of Array.from(sectionBySession.entries())) {
    const id = k.slice(k.indexOf("|") + 1)
    sectionSecs.set(id, (sectionSecs.get(id) ?? 0) + n)
  }
  const sections = Array.from(sectionSeen)
    .map(id => ({ id, label: SECTION_LABELS[id] ?? id, seconds: sectionSecs.has(id) ? Math.round(sectionSecs.get(id) as number) : null }))
    .sort((a, b) => (b.seconds ?? -1) - (a.seconds ?? -1))

  const summary: ScanSummary = {
    events: ev.length,
    scans: scans.length,
    first_scan: firstScan,
    last_scan: lastScan,
    last_activity: ev.length ? ev[ev.length - 1].created_at : null,
    days_between_scans: daysBetween,
    devices: Array.from(devices.values()),
    video: { plays, furthest_pct: furthest, completed, replays },
    taps,
    checkback,
    form_submitted: (taps.form_submit ?? 0) > 0,
    opted_out: (taps.optout ?? 0) > 0,
    pages_after_letter: pagesAfter,
    links,
    sound,
    sound_words: sound ? SOUND_WORDS[sound] : null,
    sections,
    sections_words: sections.length ? sections.map(x => (x.seconds !== null ? `${x.label} ${x.seconds} s` : x.label)).join(", ") : null,
    cold_feet: coldFeet,
    total_seconds: totalSeconds,
    location,
    heat: "",
  }
  summary.heat = heatLine(summary, opts)
  return summary
}

/** One line in plain words: "Scanned 3 times over 9 days, watched the whole video, never called". */
export function heatLine(s: Omit<ScanSummary, "heat">, opts: { contacted?: boolean } = {}): string {
  if (s.events === 0) return "No activity yet"
  const parts: string[] = []
  if (s.opted_out) parts.push("asked to be taken off the list")
  if (s.scans === 0) parts.push("visited the website but never opened the letter page")
  else if (s.scans === 1) parts.push("scanned once")
  else if (!s.days_between_scans) parts.push(`scanned ${s.scans} times in one day`)
  else parts.push(`scanned ${s.scans} times over ${plural(s.days_between_scans, "day")}`)
  if (s.devices.length > 1) parts.push(`on ${s.devices.length} devices`)
  const soundTail = !s.sound ? "" : s.sound === "on" ? " with sound on" : s.sound === "muted" ? " on mute" : `, ${SOUND_WORDS[s.sound]}`
  if (s.video.completed) parts.push((s.video.replays > 0 ? "watched the whole video more than once" : "watched the whole video") + soundTail)
  else if (s.video.furthest_pct > 0) parts.push(`watched ${s.video.furthest_pct}% of the video${soundTail}`)
  else if (s.video.plays > 0) parts.push(`started the video${soundTail}`)
  if (s.taps["option:number"]) parts.push("asked for a number")
  if (s.taps["option:curious"]) parts.push("said just curious")
  if (s.checkback) parts.push(`wants to hear back in ${CHECKBACK_WORDS[s.checkback] ?? s.checkback}`)
  if (s.form_submitted) parts.push("sent the form")
  else if (s.taps.form_open) parts.push("opened the form but didn't send it")
  const longest = s.sections.find(x => x.id !== "top" && (x.seconds ?? 0) >= 5)
  if (longest) parts.push(`stopped longest on ${longest.label} (${longest.seconds} s)`)
  if (s.pages_after_letter.length) parts.push(`looked at ${plural(s.pages_after_letter.length, "other page")}`)
  const tapped = (s.taps.call ?? 0) + (s.taps.text ?? 0) > 0
  if (opts.contacted === true) parts.push("is already a card (called, texted or sent the form)")
  else if (s.cold_feet > 0) parts.push(s.taps.text ? "tapped Text, tapped Call, no call came in" : "tapped Call, no call came in")
  else if (tapped) parts.push(s.taps.call && s.taps.text ? "tapped Call and Text" : s.taps.call ? "tapped Call" : "tapped Text")
  else if (!s.opted_out && !s.form_submitted) parts.push(opts.contacted === false ? "never called" : "never tapped Call or Text")
  return cap(parts.join(", "))
}
