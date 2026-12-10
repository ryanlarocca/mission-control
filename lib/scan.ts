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
export const MAX_DETAIL_BYTES = 4096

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

/**
 * The January 2027 warm letters (Ryan 12-9): same page as the big-drop letter,
 * their own QR code each, the warm line on Call / Text, and a video by tier.
 * A warm letter's record carries piece "VIP" or "WARM"; every alert, card
 * note and lead from it is tagged WARM LEAD (VIP when VIP).
 */
export type WarmTier = "VIP" | "WARM"
export function warmTier(r: Pick<ScanRecord, "piece" | "arm">): WarmTier | null {
  const v = letterVersion(r)
  return v === "VIP" || v === "WARM" ? v : null
}
/** "🔥 WARM LEAD (VIP)" / "🔥 WARM LEAD" / null. Plain text (no HTML). */
export function warmTag(tier: WarmTier | null): string | null {
  return tier === "VIP" ? "🔥 WARM LEAD (VIP)" : tier === "WARM" ? "🔥 WARM LEAD" : null
}

export interface ScanPageSettings {
  lines: Record<string, string>
  text_body: string
  video: ScanVideo
  /** A video per letter version (warm: VIP / WARM); a version without one gets `video`. */
  videos?: Record<string, ScanVideo> | null
  /** A VIP's own clip, by letter code (Ryan 12-9: named clips for the 20 VIPs only): its src / poster replace the VIP video. */
  clips?: Record<string, { src: string; poster?: string | null }> | null
  /** Off switch for every Telegram alert of this campaign (side effects still happen). */
  alerts: boolean
  /** The alert kinds that are sent; null = all of them (SCAN_ALERT_KINDS). */
  alert_events: string[] | null
  /** The address printed on the page (Email button + Copy) and the thank-you email's From. */
  email?: string | null
  /** The Workspace mailbox that owns `email` as a send-as alias (the thank-you email goes out through it). */
  email_mailbox?: string | null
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
    videos: (pick("videos") as Record<string, ScanVideo> | undefined) ?? null,
    clips: (pick("clips") as Record<string, { src: string; poster?: string | null }> | undefined) ?? null,
    alerts: pick("alerts") !== false,
    alert_events: Array.isArray(events) ? events.map(String) : null,
    email: typeof pick("email") === "string" && pick("email") ? String(pick("email")) : null,
    email_mailbox: typeof pick("email_mailbox") === "string" && pick("email_mailbox") ? String(pick("email_mailbox")) : null,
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

/**
 * County-record facts about the letter's building (scan_property_facts,
 * loaded from the vendor file by the main parcel). Shown on the page under
 * the map as "Source: county records"; a blank one is simply left off.
 * No bedrooms / bathrooms (Ryan 12-4: too spotty).
 */
export interface ScanPropertyFacts {
  lot_sqft: number | null
  building_sqft: number | null
  year_built: number | null
  units: number | null
  stories: number | null
}

const posNum = (v: unknown, max: number): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN
  return Number.isFinite(n) && n > 0 && n <= max ? n : null
}

/** Only believable numbers survive; all blank → null (the page shows no table). */
export function cleanFacts(raw: Partial<Record<keyof ScanPropertyFacts, unknown>> | null | undefined): ScanPropertyFacts | null {
  if (!raw) return null
  const year = posNum(raw.year_built, new Date().getFullYear())
  const f: ScanPropertyFacts = {
    lot_sqft: posNum(raw.lot_sqft, 50_000_000) === null ? null : Math.round(posNum(raw.lot_sqft, 50_000_000) as number),
    building_sqft: posNum(raw.building_sqft, 5_000_000) === null ? null : Math.round(posNum(raw.building_sqft, 5_000_000) as number),
    year_built: year !== null && year >= 1800 ? Math.round(year) : null,
    units: posNum(raw.units, 5000) === null ? null : Math.round(posNum(raw.units, 5000) as number),
    stories: posNum(raw.stories, 100),
  }
  return Object.values(f).some(v => v !== null) ? f : null
}

export interface ScanPagePayload {
  ok: true
  code: string
  version: string | null
  /** A warm letter (VIP or WARM): the page tags its Google events with it. */
  warm: WarmTier | null
  test: boolean
  opted_out: boolean
  property: { address: string | null; city: string | null; state: string; zip: string | null }
  owned_since: number | null
  units: number | null
  /** County-record facts for the table under the map; null = no table. */
  facts: ScanPropertyFacts | null
  /** The building's pin for the map (the page falls back to the address when null). */
  map: { lat: number; lng: number } | null
  /** The letter version's own email address (Email button + Copy). */
  email: string | null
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
  facts?: ScanPropertyFacts | null
  /** Tests only: settings in place of config/scan-page.json. */
  settingsOverride?: ScanPageSettings
}): ScanPagePayload {
  const { record } = args
  const settings = args.settingsOverride ?? scanPageSettings(args.parentCampaignId)
  const version = letterVersion(record)
  const line = (version && settings.lines[version]) || settings.lines.B || Object.values(settings.lines)[0] || null
  const street = record.site_address?.trim() || null
  return {
    ok: true,
    code: (record.scan_code ?? "").toLowerCase(),
    version,
    warm: warmTier(record),
    test: args.test,
    opted_out: args.optedOut,
    property: { address: street, city: record.site_city?.trim() || null, state: "CA", zip: record.site_zip?.trim() || null },
    owned_since: typeof record.owned_since === "number" ? record.owned_since : null,
    units: typeof record.units === "number" ? record.units : null,
    facts: withUnits(cleanFacts(args.facts ?? null), record.units),
    map: validLatLng(record.latitude, record.longitude),
    email: settings.email ?? null,
    has_photo: args.hasPhoto,
    call_number: line,
    call_display: line ? displayPhone(line) : null,
    text_number: line,
    text_body: settings.text_body.replace("{address}", street ?? "your building"),
    video: pageVideo(settings, version, (record.scan_code ?? "").toLowerCase()),
    nearby: null,
  }
}

/** The version's video (VIP / WARM / A / B), with the person's own clip when one is in (else the version's video). */
function pageVideo(settings: ScanPageSettings, version: string | null, code: string): ScanVideo {
  const base = (version && settings.videos?.[version]) || settings.video
  const clip = code && version === "VIP" ? settings.clips?.[code] : undefined
  if (!clip || typeof clip.src !== "string" || !clip.src.startsWith("/")) return base
  return { ...base, src: clip.src, src_small: null, poster: clip.poster || base.poster }
}

/** The letter's own unit count (from the list build) wins over the vendor's main-parcel count. */
function withUnits(f: ScanPropertyFacts | null, units: number | null): ScanPropertyFacts | null {
  const u = typeof units === "number" && units > 0 ? units : null
  if (!f) return u === null ? null : { lot_sqft: null, building_sqft: null, year_built: null, units: u, stories: null }
  return u === null ? f : { ...f, units: u }
}

function validLatLng(lat: unknown, lng: unknown): { lat: number; lng: number } | null {
  const a = typeof lat === "number" ? lat : Number(lat), o = typeof lng === "number" ? lng : Number(lng)
  if (!Number.isFinite(a) || !Number.isFinite(o) || a === 0 || o === 0 || Math.abs(a) > 90 || Math.abs(o) > 180) return null
  return { lat: a, lng: o }
}

// ── The letter page form (Ryan 12-4) ──────────────────────────────────────
//
// Two forms on the page: "I'd like an offer" (number) and "just curious"
// (curious). Name is required, and a phone OR an email. The guards run here,
// on the server, whatever the page did: a filled hidden trap box or a send
// faster than a person can type is dropped quietly, every field is capped,
// and each letter makes at most LETTER_FORM_DAILY_CAP leads a day.

export const LETTER_FORM_MIN_MS = 3000
export const LETTER_FORM_DAILY_CAP = 3
export const LETTER_FORM_LIMITS = {
  name: 80, email: 120, building: 160, details: 1000, price: 60, timing: 40, best_time: 80, owner: 40,
} as const
export const LETTER_TIMING_WORDS: Record<string, string> = { now: "Now", "6m": "In the next 6 months", exploring: "Just exploring" }
export const LETTER_OWNER_WORDS: Record<string, string> = { owner: "Owner", family: "Family of the owner", manager: "Manager" }

export type LetterFormOption = "number" | "curious"
export interface LetterForm {
  option: LetterFormOption
  name: string
  /** E.164, or null when they gave only an email. */
  phone: string | null
  email: string | null
  building: string | null
  details: string | null
  price: string | null
  timing: string | null
  best_time: string | null
  owner: string | null
}
export type LetterFormCheck = { ok: true; form: LetterForm } | { ok: false; reason: "spam" | "no_name" | "no_contact" }

const EMAIL_RE = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[A-Za-z]{2,}$/
const LINK_RE = /https?:\/\/|www\./i

/** "(408) 555-0100" → "+14085550100"; anything that isn't a real US number → null. */
export function letterPhone(raw: unknown): string | null {
  let d = typeof raw === "string" ? raw.replace(/\D/g, "") : ""
  if (d.length === 11 && d.startsWith("1")) d = d.slice(1)
  return /^[2-9]\d{2}[2-9]\d{6}$/.test(d) ? `+1${d}` : null
}

export function letterEmail(raw: unknown): string | null {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : ""
  return s.length <= LETTER_FORM_LIMITS.email && EMAIL_RE.test(s) ? s : null
}

/** The page's form_submit detail → a clean form, or why it isn't one. */
export function parseLetterForm(detail: Record<string, unknown> | null | undefined): LetterFormCheck {
  const d = detail ?? {}
  const text = (k: string, max: number): string | null => {
    const v = d[k]
    if (typeof v !== "string") return null
    const s = v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "").trim().slice(0, max)
    return s || null
  }
  // Trap box (hidden from people) filled, or sent faster than a person can type.
  if (typeof d.hp === "string" && d.hp.trim()) return { ok: false, reason: "spam" }
  const elapsed = typeof d.elapsed_ms === "number" ? d.elapsed_ms : Number(d.elapsed_ms)
  if (!Number.isFinite(elapsed) || elapsed < LETTER_FORM_MIN_MS) return { ok: false, reason: "spam" }
  const name = text("name", LETTER_FORM_LIMITS.name)
  if (name && LINK_RE.test(name)) return { ok: false, reason: "spam" }
  const details = text("details", LETTER_FORM_LIMITS.details) ?? text("note", LETTER_FORM_LIMITS.details)
  if (details && (details.match(/https?:\/\//gi) ?? []).length > 2) return { ok: false, reason: "spam" }
  if (!name || !/[A-Za-z\u00C0-\u024F\u0370-\u03FF\u0400-\u04FF\u4E00-\u9FFF\uAC00-\uD7AF]/.test(name)) return { ok: false, reason: "no_name" }
  const phone = letterPhone(d.phone)
  const email = letterEmail(d.email)
  if (!phone && !email) return { ok: false, reason: "no_contact" }
  const option: LetterFormOption = d.option === "curious" ? "curious" : "number"
  const timing = typeof d.timing === "string" ? LETTER_TIMING_WORDS[d.timing] ?? null : null
  const owner = typeof d.owner === "string" ? LETTER_OWNER_WORDS[d.owner] ?? null : null
  return {
    ok: true,
    form: {
      option, name, phone, email,
      building: text("building", LETTER_FORM_LIMITS.building),
      details,
      price: option === "number" ? text("price", LETTER_FORM_LIMITS.price) : null,
      timing: option === "number" ? timing : null,
      best_time: option === "number" ? text("best_time", LETTER_FORM_LIMITS.best_time) : null,
      owner: option === "number" ? owner : null,
    },
  }
}

/** The claim keys for a letter's forms that day: up to LETTER_FORM_DAILY_CAP leads per letter per Pacific day. */
export function letterFormClaimKeys(test: boolean, at: Date): string[] {
  const base = scanClaimKey("form_submit", test, at)
  return Array.from({ length: LETTER_FORM_DAILY_CAP }, (_, i) => (i === 0 ? base : `${base}:${i + 1}`))
}

/** The form as plain lines: the lead's message, the alert, the card. */
export function letterFormLines(f: LetterForm, letterStreet: string | null): string[] {
  const lines = [f.option === "curious" ? "From the letter page: curious what the building is worth" : "From the letter page: wants a cash offer"]
  const building = f.building || letterStreet
  if (building) lines.push(`Building: ${building}${f.building && letterStreet && !sameStreet(f.building, letterStreet) ? ` (the letter was about ${letterStreet})` : ""}`)
  if (f.owner) lines.push(`Owner? ${f.owner}`)
  if (f.price) lines.push(`Price in mind: ${f.price}`)
  if (f.timing) lines.push(`When: ${f.timing}`)
  if (f.best_time) lines.push(`Best time to reach: ${f.best_time}`)
  if (f.details) lines.push(`Rents / condition / details: ${f.details}`)
  if (!f.phone) lines.push("No phone given: reply by email")
  return lines
}

function sameStreet(a: string, b: string): boolean {
  const n = (s: string) => s.toLowerCase().split(",")[0].replace(/[^a-z0-9]/g, "")
  return n(a) === n(b) || n(a).startsWith(n(b)) || n(b).startsWith(n(a))
}

// ── Side effects: what deserves an alert ──────────────────────────────────

/** Alert kinds — also the names used in config/scan-page.json `alert_events`. */
export const SCAN_ALERT_KINDS = [
  "scan",
  "video_complete",
  "tap_option",
  "checkback",
  // The optional mini form after a check-back chip (2026-12-06): name / phone / note.
  "checkback_contact",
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
const CHECKBACK_WORDS: Record<string, string> = { "3m": "3 months", "6m": "6 months", "1y": "1 year or more", "2y": "2 years" }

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
    checkback_contact: `📇 <b>Letter page</b> — left their details to hear back in ${CHECKBACK_WORDS[String(d.when)] ?? escHtml(String(d.when ?? "later"))}`,
    form_submit: "📝 <b>Letter page</b> — sent the form",
    optout: "🚫 <b>Letter page</b> — asked to be taken off the list",
    second_device: `📱 <b>Letter page</b> — opened on another device${args.deviceCount ? ` (${args.deviceCount} devices now)` : ""}`,
  }
  const who = record.printed_name || record.owner_name || "(no name on the letter)"
  const version = letterVersion(record)
  const warm = warmTag(warmTier(record))
  const lines = [
    `${args.test ? "TEST · " : ""}${warm ? `<b>${warm}</b> · ` : ""}${what[kind]}`,
    `<b>${escHtml(who)}</b>`,
    `🏢 ${escHtml(buildingLine(record))}`,
    [version ? (warm ? `Warm letter${version === "VIP" ? " (VIP)" : ""}` : `Letter ${version}`) : null, DEVICE_LABEL[args.device], args.place ? escHtml(args.place) : null].filter(Boolean).join(" · "),
  ]
  if (kind === "form_submit") {
    if (typeof d.name === "string" && d.name.trim()) lines.push(`🙋 ${escHtml(d.name.trim().slice(0, 80))}`)
    if (typeof d.phone === "string" && d.phone.trim()) lines.push(`📞 ${escHtml(d.phone.trim().slice(0, 40))}`)
    if (typeof d.email === "string" && d.email.trim()) lines.push(`✉️ ${escHtml(d.email.trim().slice(0, 120))}`)
    const note = typeof d.details === "string" && d.details.trim() ? d.details : d.note
    if (typeof note === "string" && note.trim()) lines.push(`💬 "${escHtml(note.trim().slice(0, 300))}"`)
  }
  if (kind === "checkback_contact") {
    // The cleaned values (lib/scanCard parseCheckbackContact) ride in `extra`
    // when the contact was valid; the raw detail is shown capped otherwise.
    const cap = (k: string, n: number) => (typeof d[k] === "string" && (d[k] as string).trim() ? escHtml((d[k] as string).trim().slice(0, n)) : null)
    const name = cap("name", 80), phone = cap("phone", 40), property = cap("property", 120), note = cap("note", 300)
    if (name) lines.push(`🙋 ${name}`)
    if (phone) lines.push(`📞 ${phone}`)
    if (property) lines.push(`🏠 ${property}`)
    if (note) lines.push(`💬 "${note}"`)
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
    case "checkback_contact": {
      const bits = [
        typeof d.name === "string" && d.name.trim() ? `name ${d.name.trim().slice(0, 80)}` : null,
        typeof d.phone === "string" && d.phone.trim() ? `number ${d.phone.trim().slice(0, 40)}` : null,
        typeof d.property === "string" && d.property.trim() ? `property ${d.property.trim().slice(0, 120)}` : null,
      ].filter(Boolean)
      const note = typeof d.note === "string" && d.note.trim() ? `: "${d.note.trim().slice(0, 200)}"` : ""
      return `Left their details to hear back in ${CHECKBACK_WORDS[String(d.when)] ?? String(d.when ?? "a while")}${bits.length ? ` (${bits.join(", ")})` : ""}${note}`
    }
    case "form_open": return "Opened the form"
    case "form_submit": {
      const who = typeof d.name === "string" && d.name.trim() ? ` as ${d.name.trim().slice(0, 80)}` : ""
      const phone = typeof d.phone === "string" && d.phone.trim() ? ` with the number ${d.phone.trim().slice(0, 40)}` : ""
      const email = typeof d.email === "string" && d.email.trim() ? `${phone ? " and" : " with"} the email ${d.email.trim().slice(0, 120)}` : ""
      const raw = typeof d.details === "string" && d.details.trim() ? d.details : d.note
      const note = typeof raw === "string" && raw.trim() ? `: "${raw.trim().slice(0, 200)}"` : ""
      return `Sent the ${d.option === "curious" ? "\"just curious\" " : ""}form${who}${phone}${email}${note}`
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
      case "checkback_contact": bump("checkback_contact"); checkback = String(d.when ?? "") || checkback; break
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
  if (s.checkback) parts.push(`wants to hear back in ${CHECKBACK_WORDS[s.checkback] ?? s.checkback}${s.taps.checkback_contact ? " (left their details)" : ""}`)
  if (s.form_submitted) parts.push("sent the form")
  else if (s.taps.form_open) parts.push("opened the form but didn't send it")
  const longest = s.sections.find(x => x.id !== "top" && (x.seconds ?? 0) >= 5)
  if (longest) parts.push(`stopped longest on ${longest.label} (${longest.seconds} s)`)
  if (s.pages_after_letter.length) parts.push(`looked at ${plural(s.pages_after_letter.length, "other page")}`)
  const tapped = (s.taps.call ?? 0) + (s.taps.text ?? 0) > 0
  // contacted = the person reached out (a card that is only the scan card made
  // from the letter doesn't count — lib/scanCard).
  if (opts.contacted === true) parts.push("is already a card (called, texted or sent the form)")
  else if (s.cold_feet > 0) parts.push(s.taps.text ? "tapped Text, tapped Call, no call came in" : "tapped Call, no call came in")
  else if (tapped) parts.push(s.taps.call && s.taps.text ? "tapped Call and Text" : s.taps.call ? "tapped Call" : "tapped Text")
  else if (!s.opted_out && !s.form_submitted) parts.push(opts.contacted === false ? "never called" : "never tapped Call or Text")
  return cap(parts.join(", "))
}
