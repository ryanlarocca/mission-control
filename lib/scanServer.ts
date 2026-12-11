// Letter scan tracking — the database half (briefs/BRIEF_MF_JAN27_LIST_AND_SCAN_PAGE_2026-12-03.md, Task 2).
//
// The routes under app/api/scan/ are thin: they wire a ScanStore (Supabase
// below) and the side-effect functions into the handlers here, so the rules
// — test mode, once per record per kind per Pacific day, second device —
// run the same in the unit tests (an in-memory store) as in production.
//
// Side effects reuse the existing paths:
//   alerts         sendTelegramAlert (lib/leads), `about` = the card already
//                  linked to this letter, like every other alert about a person
//   do-not-contact a dnc_list row built by dncListFields (lib/dnc — the same
//                  building + mailing address fields markContactDnc writes for
//                  a phone / text opt-out); the DB trigger copies it to the
//                  master `suppression` list the mail scrub reads
//   lead           the website-form route itself (app/api/scan/event/route.ts)

import type { SupabaseClient } from "@supabase/supabase-js"
import { timingSafeEqual } from "node:crypto"
import {
  SCAN_RECORD_COLUMNS,
  buildPagePayload,
  buildingLine,
  campaignStarted,
  letterVersion,
  scanAlertEnabled,
  scanPageSettings,
  scanTimeline,
  scanVisit,
  tappedLine,
  isTestScan,
  cleanFacts,
  letterFormClaimKeys,
  parseLetterForm,
  normalizeScanCode,
  parseScanBatch,
  pacificDay,
  plannedScanEffects,
  scanAlertText,
  scanClaimKey,
  summarizeScans,
  type IncomingEvent,
  type LetterForm,
  type ScanAlertKind,
  type ScanPropertyFacts,
  type ScanBatch,
  type ScanDevice,
  type ScanEventRow,
  type ScanPagePayload,
  type ScanPageSettings,
  type ScanRecord,
  type ScanSummary,
} from "./scan"
import {
  checkbackContactClaimKeys,
  checkbackWhen,
  linkedCard,
  parseCheckbackContact,
  type CheckbackContact,
  type CheckbackWhen,
  type EnsureCardResult,
} from "./scanCard"

export interface ScanCampaign { id: string; parent_campaign_id: string | null; first_drop_date: string | null; name?: string | null }
/** `scan_only`: the card is only the one made from the letter (lib/scanCard) — the person never reached out. */
export interface LinkedLead { id: string; caller_phone: string | null; name: string | null; scan_only?: boolean }
export type PhotoStatus = "ok" | "none"

export interface ScanEventInsert {
  created_at: string
  mail_record_id: string
  campaign_id: string
  scan_code: string
  visitor_id: string
  session_id: string | null
  event: string
  path: string | null
  detail: Record<string, unknown>
  referrer: string | null
  user_agent: string | null
  device: string
  country: string | null
  region: string | null
  city: string | null
  is_test: boolean
}

/** Everything the handlers read or write. */
export interface ScanStore {
  recordByCode(code: string): Promise<ScanRecord | null>
  campaign(id: string): Promise<ScanCampaign | null>
  /** Distinct visitor ids already stored for the record, test or real. */
  visitorIds(recordId: string, isTest: boolean): Promise<string[]>
  insertEvents(rows: ScanEventInsert[]): Promise<void>
  /** True when this call took the key (first time); false when it was taken before. */
  claim(recordId: string, key: string): Promise<boolean>
  release(recordId: string, key: string): Promise<void>
  events(recordId: string): Promise<ScanEventRow[]>
  /** The newest card linked to this letter, if any. */
  linkedLead(recordId: string): Promise<LinkedLead | null>
  /**
   * An opt-out on the page (of the same class: a test opt-out made before the
   * mailing starts never hides the page from the real owner afterwards), or
   * the building already on the do-not-contact list.
   */
  optedOut(record: ScanRecord, isTest: boolean): Promise<boolean>
  photoStatus(recordId: string): Promise<PhotoStatus | null>
  savePhotoStatus(recordId: string, status: PhotoStatus, stored: boolean): Promise<void>
  /** County-record facts for the page's table (scan_property_facts); null when none are loaded. */
  facts?(recordId: string): Promise<ScanPropertyFacts | null>
}

export interface ScanEffects {
  alert(text: string, about: LinkedLead | null): Promise<boolean>
  /** Put the building + mailing address on the do-not-contact list. Returns a line for the alert. */
  addDoNotContact(record: ScanRecord): Promise<{ ok: boolean; line: string }>
  /** Create the website-form lead for a checked form. Returns a line for the alert and whether the lead's own alert went out. */
  createLead(record: ScanRecord, form: LetterForm, settings: ScanPageSettings): Promise<{ ok: boolean; line: string; alerted: boolean }>
  /** Page settings per parent campaign; defaults to config/scan-page.json (tests pass their own). */
  settings?: (parentCampaignId: string) => ScanPageSettings
  // "A scan makes a card" (2026-12-06, lib/scanCard). Real letters only; the
  // handlers never call these for a test scan.
  /** The card for a real scan: made from the letter unless one exists (linked, or a past lead for the same owner + building) or they opted out. */
  scanCard?(record: ScanRecord, opts: { optedOut: boolean }): Promise<EnsureCardResult>
  /** A check-back chip: the card's follow-up date = today + 3 / 6 / 12 months. */
  checkback?(record: ScanRecord, when: CheckbackWhen, now: Date, opts: { optedOut: boolean }): Promise<{ ok: boolean; lead: LinkedLead | null; line: string }>
  /** The mini form after a chip: date as above, plus name / phone / note on the card. */
  checkbackContact?(record: ScanRecord, contact: CheckbackContact, now: Date, opts: { optedOut: boolean }): Promise<{ ok: boolean; lead: LinkedLead | null; lines: string[] }>
  /** "Take me off": mark the letter's scan-only card do-not-contact (never warm mail). Returns rows marked. */
  markScanCardsDnc?(record: ScanRecord): Promise<number>
  /** "Take me off" when the letter's card is a person who reached out before (or a warm letter's card): the whole card goes do-not-contact like any opt-out (lib/dnc markContactDnc). */
  markCardDnc?(lead: LinkedLead): Promise<boolean>
  /** The scanned stamp (2026-12-10): a real scan stamps the letter's building(s) on the master list (scanned_on, status up to warm). Returns rows stamped. */
  markScanned?(record: ScanRecord): Promise<number>
}

// ── Page ──────────────────────────────────────────────────────────────────

export interface PhotoLookup {
  /** GOOGLE_MAPS_API_KEY is set. */
  enabled: boolean
  /** Street View metadata said OK for this building (free call). */
  check(record: ScanRecord): Promise<PhotoStatus>
}

/** GET /api/scan/page — 404 payload for an unknown code. */
export async function scanPage(
  store: ScanStore,
  rawCode: unknown,
  photo: PhotoLookup,
  now: Date = new Date()
): Promise<{ status: 200; body: ScanPagePayload } | { status: 404; body: { ok: false } }> {
  const code = normalizeScanCode(rawCode)
  const record = code ? await store.recordByCode(code) : null
  if (!record) return { status: 404, body: { ok: false } }
  const campaign = await store.campaign(record.campaign_id)
  const parentId = campaign ? campaign.parent_campaign_id ?? campaign.id : record.campaign_id
  const test = isTestScan(record, campaign?.first_drop_date, now)
  const [optedOut, hasPhoto, facts] = await Promise.all([
    store.optedOut(record, test),
    photoAvailable(store, record, photo),
    store.facts ? store.facts(record.id).catch(() => null) : Promise.resolve(null),
  ])
  return { status: 200, body: buildPagePayload({ record, parentCampaignId: parentId, test, optedOut, hasPhoto, facts }) }
}

/** has_photo: only with the key set and a cached (or fresh) OK from the metadata call. */
export async function photoAvailable(store: ScanStore, record: ScanRecord, photo: PhotoLookup): Promise<boolean> {
  if (!photo.enabled) return false
  const cached = await store.photoStatus(record.id)
  if (cached) return cached === "ok"
  try {
    const status = await photo.check(record)
    await store.savePhotoStatus(record.id, status, false)
    return status === "ok"
  } catch (e) {
    console.warn("[scan] street view check failed:", e instanceof Error ? e.message : String(e))
    return false
  }
}

// ── Events ────────────────────────────────────────────────────────────────

export interface ScanEventResult {
  stored: number
  /** Side effects still running (the route hands this to waitUntil). */
  effects: Promise<ScanEffectOutcome[]>
}

export interface ScanEffectOutcome { kind: ScanAlertKind; claimed: boolean; alerted: boolean; dnc?: boolean; lead?: boolean; card?: "created" | "past_lead" | "checkback"; cardDnc?: boolean; scanned?: number }

/** The one-time claim that makes the letter's card (lib/scanCard) — never per day. */
export const SCAN_CARD_CLAIM = "scan_card"

/** Did the person reach out? A scan-only card doesn't count; no card → unknown. */
function reachedOut(lead: LinkedLead | null): true | undefined {
  return lead && !lead.scan_only ? true : undefined
}

const escHtmlLite = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")

/**
 * POST /api/scan/event. Stores the batch (nothing for an unknown code, a bad
 * body or a bot) and starts the side effects; always answered with 204.
 */
export async function recordScanEvents(
  store: ScanStore,
  body: unknown,
  effects: ScanEffects,
  now: Date = new Date()
): Promise<ScanEventResult> {
  const none: ScanEventResult = { stored: 0, effects: Promise.resolve([]) }
  const batch = parseScanBatch(body, now)
  if (!batch) return none
  const record = await store.recordByCode(batch.code)
  if (!record) return none
  const campaign = await store.campaign(record.campaign_id)
  const test = isTestScan(record, campaign?.first_drop_date, now)
  // Read before storing this batch: who had this code before this visitor.
  const prior = await store.visitorIds(record.id, test)
  await store.insertEvents(batch.events.map(e => toRow(record, batch, e, test)))
  return { stored: batch.events.length, effects: runEffects(store, effects, record, campaign, batch, prior, test, now) }
}

function toRow(record: ScanRecord, b: ScanBatch, e: IncomingEvent, test: boolean): ScanEventInsert {
  return {
    created_at: e.at.toISOString(),
    mail_record_id: record.id,
    campaign_id: record.campaign_id,
    scan_code: b.code,
    visitor_id: b.visitor_id,
    session_id: b.session_id,
    event: e.event,
    path: e.path,
    detail: e.detail,
    referrer: b.referrer,
    user_agent: b.user_agent,
    device: b.device,
    country: b.country,
    region: b.region,
    city: b.city,
    is_test: test,
  }
}

/** Who did it, for the alert's device / place line. */
interface EffectSource { visitor_id: string; device: ScanDevice; city: string | null; region: string | null }

function parentOf(campaign: ScanCampaign | null, record: ScanRecord): string {
  return campaign ? campaign.parent_campaign_id ?? campaign.id : record.campaign_id
}

async function runEffects(
  store: ScanStore,
  fx: ScanEffects,
  record: ScanRecord,
  campaign: ScanCampaign | null,
  batch: ScanBatch,
  prior: string[],
  test: boolean,
  now: Date
): Promise<ScanEffectOutcome[]> {
  const planned = plannedScanEffects(batch, prior)
  const deviceCount = new Set([...prior, batch.visitor_id]).size
  return applyEffects(store, fx, record, campaign, batch, planned, test, now, deviceCount)
}

/**
 * Claim each planned side effect (once per record per kind per Pacific day),
 * do the do-not-contact write / lead for real letters, and send the alert
 * when the campaign's switch allows it (config/scan-page.json `alerts`,
 * `alert_events`). Shared by the event endpoint and the cold-feet sweep.
 */
async function applyEffects(
  store: ScanStore,
  fx: ScanEffects,
  record: ScanRecord,
  campaign: ScanCampaign | null,
  source: EffectSource,
  planned: { kind: ScanAlertKind; event: IncomingEvent | null }[],
  test: boolean,
  now: Date,
  deviceCount?: number
): Promise<ScanEffectOutcome[]> {
  if (!planned.length) return []
  const settings = (fx.settings ?? scanPageSettings)(parentOf(campaign, record))
  const out: ScanEffectOutcome[] = []
  let context: { events: ScanEventRow[]; heat: string; lead: LinkedLead | null } | null = null
  const place = [source.city, source.region].filter(Boolean).join(", ") || null
  for (const p of planned) {
    // The letter form: checked before anything is claimed. Spam (trap box,
    // too fast, links) and a form with no name / no way to reach them make
    // nothing: the event stays stored, quietly.
    let form: LetterForm | null = null
    if (p.kind === "form_submit") {
      const check = parseLetterForm(p.event?.detail)
      if (!check.ok) {
        console.warn(`[scan] form dropped (${check.reason}) for record ${record.id}`)
        out.push({ kind: p.kind, claimed: false, alerted: false })
        continue
      }
      form = check.form
    }
    // The check-back mini form: cleaned and checked before anything is claimed, like the letter form.
    let contact: CheckbackContact | null = null
    if (p.kind === "checkback_contact") {
      const check = parseCheckbackContact(p.event?.detail)
      if (!check.ok) {
        console.warn(`[scan] check-back details dropped (${check.reason}) for record ${record.id}`)
        out.push({ kind: p.kind, claimed: false, alerted: false })
        continue
      }
      contact = check.contact
    }
    // A form may make up to LETTER_FORM_DAILY_CAP leads per letter per day; every other kind once.
    const keys = p.kind === "form_submit"
      ? letterFormClaimKeys(test, p.event?.at ?? now)
      : p.kind === "checkback_contact"
        ? checkbackContactClaimKeys(test, pacificDay(p.event?.at ?? now))
        : [scanClaimKey(p.kind, test, p.event?.at ?? now)]
    let key = keys[0]
    let claimed = false
    for (const k of keys) {
      try {
        claimed = await store.claim(record.id, k)
      } catch (e) {
        console.error("[scan] claim failed:", e instanceof Error ? e.message : String(e))
        break
      }
      if (claimed) { key = k; break }
    }
    if (!claimed) { out.push({ kind: p.kind, claimed: false, alerted: false }); continue }
    try {
      if (!context) {
        const [events, lead] = await Promise.all([store.events(record.id), store.linkedLead(record.id)])
        const mine = events.filter(e => e.is_test === test)
        context = { events: mine, heat: summarizeScans(mine, { contacted: reachedOut(lead) }).heat, lead }
      }
      const result: ScanEffectOutcome = { kind: p.kind, claimed: true, alerted: false }
      const extra: string[] = []
      let madeCard = false
      // A real scan / check-back makes the letter's card once (claim
      // "scan_card", never per day): from the list, no phone (lib/scanCard).
      if (!test && (p.kind === "scan" || p.kind === "checkback" || p.kind === "checkback_contact") && fx.scanCard && !context.lead) {
        if (await store.claim(record.id, SCAN_CARD_CLAIM)) {
          const card = await fx.scanCard(record, { optedOut: await store.optedOut(record, false) })
          if (card.kind === "failed") {
            await store.release(record.id, SCAN_CARD_CLAIM)
            extra.push(`⚠️ Couldn't make their card from the letter (${escHtmlLite(card.error)}).`)
          } else if (card.kind === "created") {
            context.lead = card.lead
            madeCard = true
            result.card = "created"
            extra.push("🗂 Card made from the letter (scan only: not on Follow Ups, no texts, no drip).")
          } else if (card.kind === "past_lead") {
            context.lead = card.lead
            result.card = "past_lead"
            extra.push(card.linked ? "🗂 Past lead — their card is linked to this letter now (no new card)." : "🗂 Past lead with a hand-set letter link — no new card; the scan block isn't on their card.")
          } else if (card.kind === "linked") {
            context.lead = card.lead
          } else if (card.kind === "opted_out") {
            extra.push("🚫 Off the list — no card made.")
          }
        }
      }
      // The master list is the one truth (Ryan 12-10): every real scan stamps
      // the letter's building(s) "scanned", card or no card. Quiet on failure.
      if (!test && p.kind === "scan" && fx.markScanned) {
        try {
          result.scanned = await fx.markScanned(record)
        } catch (e) {
          console.error("[scan] master list stamp failed:", e instanceof Error ? e.message : String(e))
        }
      }
      if (p.kind === "checkback") {
        const when = checkbackWhen(p.event?.detail?.when)
        if (test) extra.push("🧪 Test letter — no card, no follow-up date.")
        else if (when && fx.checkback) {
          const cb = await fx.checkback(record, when, p.event?.at ?? now, { optedOut: await store.optedOut(record, false) })
          if (cb.lead) context.lead = cb.lead
          result.card = result.card ?? (cb.ok ? "checkback" : undefined)
          extra.push(cb.line)
        }
      }
      if (p.kind === "checkback_contact" && contact) {
        if (test) extra.push("🧪 Test letter — nothing saved on a card.")
        else if (fx.checkbackContact) {
          const cc = await fx.checkbackContact(record, contact, p.event?.at ?? now, { optedOut: await store.optedOut(record, false) })
          if (cc.lead) context.lead = cc.lead
          result.card = result.card ?? (cc.ok ? "checkback" : undefined)
          extra.push(...cc.lines)
        }
      }
      if (p.kind === "optout") {
        if (test) extra.push("🧪 Test letter — nothing added to the do-not-contact list.")
        else {
          const dnc = await fx.addDoNotContact(record)
          result.dnc = dnc.ok
          extra.push(dnc.line)
          if (context.lead?.scan_only && fx.markScanCardsDnc) {
            try {
              const n = await fx.markScanCardsDnc(record)
              result.cardDnc = n > 0
              extra.push(n ? "🗂 Their letter card is marked do-not-contact (no warm mail)." : "⚠️ Their letter card wasn't found to mark do-not-contact — check it.")
            } catch (e) {
              extra.push(`⚠️ Couldn't mark their letter card do-not-contact (${escHtmlLite(e instanceof Error ? e.message : String(e))}) — check it.`)
            }
          } else if (context.lead && fx.markCardDnc) {
            try {
              const ok = await fx.markCardDnc(context.lead)
              result.cardDnc = ok
              extra.push(ok ? "🗂 Their card is marked do-not-contact too: texts, emails, autopilot and mail all stop." : "⚠️ Their card couldn't be marked do-not-contact — check it.")
            } catch (e) {
              extra.push(`⚠️ Couldn't mark their card do-not-contact (${escHtmlLite(e instanceof Error ? e.message : String(e))}) — check it.`)
            }
          } else if (context.lead) extra.push("⚠️ Their card isn't marked do-not-contact — check it.")
        }
      }
      if (p.kind === "form_submit" && form) {
        if (test) extra.push("🧪 Test letter — no lead made.")
        else {
          const lead = await fx.createLead(record, form, settings)
          result.lead = lead.ok
          // The website-form intake sends the usual new-lead alert, which
          // names the mailing: one alert, not two.
          if (lead.ok && lead.alerted) { out.push(result); continue }
          extra.push(lead.line)
        }
      }
      if (!scanAlertEnabled(settings, p.kind)) { out.push(result); continue }
      // A scan visit counts the scans before this one (the batch is already stored).
      const visit = p.kind === "scan" ? scanVisit(context.events, p.event?.at ?? now) : undefined
      const text = scanAlertText({
        kind: p.kind, test, record, event: p.event, device: source.device, place,
        deviceCount: p.kind === "second_device" ? deviceCount : undefined, visit,
        heat: context.heat, extra, cardName: context.lead && !context.lead.scan_only && !madeCard ? context.lead.name ?? null : null,
      })
      result.alerted = await fx.alert(text, context.lead)
      // Telegram down: give the next event a chance to say it.
      if (!result.alerted && p.kind !== "optout" && p.kind !== "form_submit" && p.kind !== "cold_feet" && p.kind !== "checkback_contact") await store.release(record.id, key)
      out.push(result)
    } catch (e) {
      console.error(`[scan] ${p.kind} side effect failed:`, e instanceof Error ? e.message : String(e))
      out.push({ kind: p.kind, claimed: true, alerted: false })
    }
  }
  return out
}

// ── Cold feet: tapped Call, no call came in ───────────────────────────────

export const COLD_FEET_WAIT_MS = 10 * 60_000
export const COLD_FEET_MAX_AGE_MS = 90 * 60_000

export interface TapCallRow extends ScanEventRow {
  id: number
  mail_record_id: string
  campaign_id: string
  scan_code: string
}

export interface ColdFeetStore extends ScanStore {
  recordById(id: string): Promise<ScanRecord | null>
  /** tap_call events created in [from, to]. */
  tapCalls(from: Date, to: Date): Promise<TapCallRow[]>
  /** An inbound call (leads row, lead_type call / voicemail) on `line` created in [from, to]. */
  inboundCall(line: string, from: Date, to: Date): Promise<boolean>
}

export interface ColdFeetOutcome { tap_id: number; written: boolean; reason: "called" | "cold_feet" | "done_before" | "no_record" }

/**
 * The delayed pass (GET /api/scan/sweep): every Call tap 10–90 minutes old
 * with no inbound call on the tapped line between the tap and 10 minutes
 * after it gets ONE cold_feet event (claim `cold_feet_tap:<tap id>`) and the
 * cold_feet alert. A tap with a call is left alone; a second sweep writes
 * nothing new. Test taps follow the normal test rule.
 */
export async function sweepColdFeet(store: ColdFeetStore, fx: ScanEffects, now: Date = new Date()): Promise<ColdFeetOutcome[]> {
  const taps = await store.tapCalls(new Date(now.getTime() - COLD_FEET_MAX_AGE_MS), new Date(now.getTime() - COLD_FEET_WAIT_MS))
  const out: ColdFeetOutcome[] = []
  const records = new Map<string, ScanRecord | null>()
  const campaigns = new Map<string, ScanCampaign | null>()
  for (const tap of taps) {
    if (!records.has(tap.mail_record_id)) records.set(tap.mail_record_id, await store.recordById(tap.mail_record_id))
    const record = records.get(tap.mail_record_id) ?? null
    if (!record) { out.push({ tap_id: tap.id, written: false, reason: "no_record" }); continue }
    if (!campaigns.has(record.campaign_id)) campaigns.set(record.campaign_id, await store.campaign(record.campaign_id))
    const campaign = campaigns.get(record.campaign_id) ?? null
    const tapAt = new Date(tap.created_at)
    const line = tappedLine(tap.detail, (fx.settings ?? scanPageSettings)(parentOf(campaign, record)), letterVersion(record))
    if (line && (await store.inboundCall(line, tapAt, new Date(tapAt.getTime() + COLD_FEET_WAIT_MS)))) {
      out.push({ tap_id: tap.id, written: false, reason: "called" })
      continue
    }
    if (!(await store.claim(record.id, `cold_feet_tap:${tap.id}`))) {
      out.push({ tap_id: tap.id, written: false, reason: "done_before" })
      continue
    }
    const at = new Date(Math.min(tapAt.getTime() + COLD_FEET_WAIT_MS, now.getTime()))
    const detail = { tap_ts: tap.created_at, tap_id: tap.id, number: line }
    await store.insertEvents([{
      created_at: at.toISOString(), mail_record_id: record.id, campaign_id: tap.campaign_id, scan_code: tap.scan_code,
      visitor_id: tap.visitor_id, session_id: tap.session_id, event: "cold_feet", path: null, detail,
      referrer: null, user_agent: null, device: (tap.device as ScanDevice) ?? "other",
      country: tap.country ?? null, region: tap.region ?? null, city: tap.city ?? null, is_test: tap.is_test,
    }])
    out.push({ tap_id: tap.id, written: true, reason: "cold_feet" })
    const source: EffectSource = { visitor_id: tap.visitor_id, device: (tap.device as ScanDevice) ?? "other", city: tap.city ?? null, region: tap.region ?? null }
    await applyEffects(store, fx, record, campaign, source, [{ kind: "cold_feet", event: { event: "cold_feet", path: null, detail, at } }], tap.is_test, now)
  }
  return out
}

// ── Summaries (card + scans page) ─────────────────────────────────────────

export function scanStarted(campaign: ScanCampaign | null, now: Date = new Date()): boolean {
  return campaignStarted(campaign?.first_drop_date, now)
}

export { pacificDay }

// ── Supabase ──────────────────────────────────────────────────────────────

const PAGE = 1000

export function supabaseScanStore(sb: SupabaseClient): ColdFeetStore {
  return {
    async recordById(id) {
      const { data } = await sb.from("mail_records").select(SCAN_RECORD_COLUMNS).eq("id", id).maybeSingle()
      return (data as unknown as ScanRecord | null) ?? null
    },
    async tapCalls(from, to) {
      const { data, error } = await sb
        .from("scan_events")
        .select(`${SCAN_EVENT_COLUMNS}, campaign_id, scan_code`)
        .eq("event", "tap_call")
        .gte("created_at", from.toISOString())
        .lte("created_at", to.toISOString())
        .order("created_at", { ascending: true })
        .limit(500)
      if (error) throw new Error(`tap_call read failed: ${error.message}`)
      return (data ?? []) as unknown as TapCallRow[]
    },
    async inboundCall(line, from, to) {
      // Inbound calls are leads rows on the dialed Twilio line (app/api/leads/voice).
      const { data, error } = await sb
        .from("leads")
        .select("id")
        .eq("twilio_number", line)
        .in("lead_type", ["call", "voicemail"])
        .gte("created_at", from.toISOString())
        .lte("created_at", to.toISOString())
        .limit(1)
      if (error) throw new Error(`inbound call check failed: ${error.message}`)
      return (data ?? []).length > 0
    },
    async recordByCode(code) {
      // Codes are [a-z0-9] only (normalizeScanCode), so ilike is an exact,
      // case-insensitive match here — no wildcard can reach it.
      const { data, error } = await sb.from("mail_records").select(SCAN_RECORD_COLUMNS).ilike("scan_code", code).limit(1)
      if (error) throw new Error(`scan record lookup failed: ${error.message}`)
      return ((data ?? [])[0] as unknown as ScanRecord | undefined) ?? null
    },
    async campaign(id) {
      const { data } = await sb.from("campaigns").select("id, parent_campaign_id, first_drop_date, name").eq("id", id).maybeSingle()
      return (data as ScanCampaign | null) ?? null
    },
    async visitorIds(recordId, isTest) {
      const { data, error } = await sb.from("scan_events").select("visitor_id").eq("mail_record_id", recordId).eq("is_test", isTest).limit(5000)
      if (error) throw new Error(`scan visitors lookup failed: ${error.message}`)
      return Array.from(new Set((data ?? []).map(r => r.visitor_id as string)))
    },
    async insertEvents(rows) {
      const { error } = await sb.from("scan_events").insert(rows)
      if (error) throw new Error(`scan_events insert failed: ${error.message}`)
    },
    async claim(recordId, key) {
      const { data, error } = await sb
        .from("scan_alert_claims")
        .upsert({ mail_record_id: recordId, claim_key: key }, { onConflict: "mail_record_id,claim_key", ignoreDuplicates: true })
        .select("claim_key")
      if (error) throw new Error(`scan claim failed: ${error.message}`)
      return (data ?? []).length > 0
    },
    async release(recordId, key) {
      await sb.from("scan_alert_claims").delete().eq("mail_record_id", recordId).eq("claim_key", key)
    },
    async events(recordId) {
      return scanEventsFor(sb, { recordIds: [recordId] })
    },
    async linkedLead(recordId) {
      // The person's own row first; the scan-only card when that's all there is.
      const card = await linkedCard(sb, recordId).catch(() => null)
      return card ? { id: card.id, caller_phone: card.caller_phone, name: card.name, scan_only: card.scan_only } : null
    },
    async optedOut(record, isTest) {
      const { data: ev } = await sb.from("scan_events").select("id").eq("mail_record_id", record.id).eq("event", "optout").eq("is_test", isTest).limit(1)
      if (ev && ev.length) return true
      if (!record.parcel_number) return false
      const { data: dnc } = await sb.from("dnc_list").select("id").eq("parcel_number", record.parcel_number).limit(1)
      return !!(dnc && dnc.length)
    },
    async photoStatus(recordId) {
      const { data } = await sb.from("scan_photo_checks").select("status").eq("mail_record_id", recordId).maybeSingle()
      return ((data?.status as PhotoStatus | undefined) ?? null)
    },
    async facts(recordId) {
      // Missing table (migration not applied yet) or no row → no table on the page.
      const { data, error } = await sb
        .from("scan_property_facts")
        .select("lot_sqft, building_sqft, year_built, units, stories")
        .eq("mail_record_id", recordId)
        .maybeSingle()
      if (error) return null
      return cleanFacts(data as Partial<ScanPropertyFacts> | null)
    },
    async savePhotoStatus(recordId, status, stored) {
      const { error } = await sb
        .from("scan_photo_checks")
        .upsert({ mail_record_id: recordId, status, stored, checked_at: new Date().toISOString() }, { onConflict: "mail_record_id" })
      if (error) console.warn("[scan] photo status save failed:", error.message)
    },
  }
}

export const SCAN_EVENT_COLUMNS = "id, created_at, mail_record_id, event, path, detail, visitor_id, session_id, device, country, region, city, is_test"

/** Every event for some records or campaigns, oldest first, paged past PostgREST's 1000-row cap. */
export async function scanEventsFor(
  sb: SupabaseClient,
  where: { recordIds?: string[]; campaignIds?: string[] },
  max = 50_000
): Promise<(ScanEventRow & { mail_record_id: string })[]> {
  const out: (ScanEventRow & { mail_record_id: string })[] = []
  for (let from = 0; from < max; from += PAGE) {
    let q = sb.from("scan_events").select(SCAN_EVENT_COLUMNS)
    if (where.recordIds) q = q.in("mail_record_id", where.recordIds)
    if (where.campaignIds) q = q.in("campaign_id", where.campaignIds)
    const { data, error } = await q.order("created_at", { ascending: true }).order("id", { ascending: true }).range(from, from + PAGE - 1)
    if (error) throw new Error(`scan_events read failed: ${error.message}`)
    out.push(...((data ?? []) as unknown as (ScanEventRow & { mail_record_id: string })[]))
    if (!data || data.length < PAGE) break
  }
  return out
}

// ── Auth + Street View ────────────────────────────────────────────────────

/**
 * The website's function sends WEBSITE_FORM_SECRET in x-website-secret —
 * checked exactly as app/api/leads/website-form does (trimmed, constant-time,
 * fail closed when either side is missing). Route files can't export helpers,
 * so the check is repeated here for the scan routes.
 */
export function websiteSecretOk(headers: Headers, expectedRaw: string | undefined = process.env.WEBSITE_FORM_SECRET): boolean {
  const expected = expectedRaw?.trim()
  const got = headers.get("x-website-secret")?.trim()
  if (!expected || !got) return false
  const a = Buffer.from(expected)
  const b = Buffer.from(got)
  return a.length === b.length && timingSafeEqual(a, b)
}

/** Where to point Street View: the building's coordinates, else its address. */
export function streetViewLocation(r: Pick<ScanRecord, "latitude" | "longitude" | "site_address" | "site_city" | "site_zip">): string | null {
  if (typeof r.latitude === "number" && typeof r.longitude === "number") return `${r.latitude},${r.longitude}`
  if (!r.site_address) return null
  return [r.site_address, r.site_city, ["CA", r.site_zip].filter(Boolean).join(" ")].filter(Boolean).join(", ")
}

const SV_BASE = "https://maps.googleapis.com/maps/api/streetview"

export function streetViewUrls(location: string, key: string): { metadata: string; image: string } {
  const q = new URLSearchParams({ location, source: "outdoor", key })
  const img = new URLSearchParams({ size: "640x360", location, source: "outdoor", return_error_code: "true", key })
  return { metadata: `${SV_BASE}/metadata?${q}`, image: `${SV_BASE}?${img}` }
}

/** has_photo lookups: off without GOOGLE_MAPS_API_KEY; the metadata call is free. */
export function streetViewLookup(key: string | undefined = process.env.GOOGLE_MAPS_API_KEY?.trim(), fetcher: typeof fetch = fetch): PhotoLookup {
  return {
    enabled: !!key,
    async check(record) {
      const location = streetViewLocation(record)
      if (!key || !location) return "none"
      const res = await fetcher(streetViewUrls(location, key).metadata, { cache: "no-store" })
      if (!res.ok) throw new Error(`street view metadata HTTP ${res.status}`)
      const j = (await res.json().catch(() => null)) as { status?: string } | null
      return j?.status === "OK" ? "ok" : "none"
    },
  }
}

// ── Read side: the card section and the scans page ────────────────────────

export interface ScanRecordView {
  record_id: string
  building: string
  printed_name: string | null
  version: string | null
  /** A card is linked to this letter. */
  has_card: boolean
  real: ScanSummary
  /** Real + test events together (shown only with "Show test scans" on). */
  all: ScanSummary
  has_test: boolean
}

/** hasCard = the person reached out (a scan-only card made from the letter doesn't count). */
function viewFor(record: ScanRecord, events: ScanEventRow[], hasCard: boolean): ScanRecordView {
  const real = events.filter(e => !e.is_test)
  const contacted = hasCard ? true : undefined
  return {
    record_id: record.id,
    building: buildingLine(record),
    printed_name: record.printed_name ?? null,
    version: letterVersion(record),
    has_card: hasCard,
    real: summarizeScans(real, { contacted }),
    all: summarizeScans(events, { contacted }),
    has_test: real.length !== events.length,
  }
}

/** GET /api/scan/summary — one letter: its summaries and the plain-words timeline (newest first). */
export async function scanSummaryFor(sb: SupabaseClient, recordId: string, now: Date = new Date()) {
  const store = supabaseScanStore(sb)
  const { data: rec } = await sb.from("mail_records").select(SCAN_RECORD_COLUMNS).eq("id", recordId).maybeSingle()
  const record = rec as unknown as ScanRecord | null
  if (!record) return null
  const [events, lead, campaign] = await Promise.all([store.events(record.id), store.linkedLead(record.id), store.campaign(record.campaign_id)])
  return {
    ok: true as const,
    started: scanStarted(campaign, now),
    ...viewFor(record, events, !!lead && !lead.scan_only),
    timeline: scanTimeline(events),
  }
}

/** GET /api/scan/list — every letter of a campaign family with scan events, newest activity first. */
export async function campaignScanList(sb: SupabaseClient, campaignId: string, now: Date = new Date()) {
  const { data: camp } = await sb.from("campaigns").select("id, parent_campaign_id, first_drop_date, name").eq("id", campaignId).maybeSingle()
  const picked = camp as ScanCampaign | null
  if (!picked) return null
  const parentId = picked.parent_campaign_id ?? picked.id
  const { data: fam } = await sb.from("campaigns").select("id, parent_campaign_id, first_drop_date, name").or(`id.eq.${parentId},parent_campaign_id.eq.${parentId}`)
  const family = (fam ?? []) as ScanCampaign[]
  const parent = family.find(c => c.id === parentId) ?? picked
  const events = await scanEventsFor(sb, { campaignIds: family.map(c => c.id) })
  const byRecord = new Map<string, ScanEventRow[]>()
  for (const e of events) {
    const list = byRecord.get(e.mail_record_id)
    if (list) list.push(e)
    else byRecord.set(e.mail_record_id, [e])
  }
  const ids = Array.from(byRecord.keys())
  const records = new Map<string, ScanRecord>()
  const carded = new Set<string>()
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200)
    const [{ data: recs, error }, { data: leads }] = await Promise.all([
      sb.from("mail_records").select(SCAN_RECORD_COLUMNS).in("id", chunk),
      sb.from("leads").select("mail_record_id, lead_type").in("mail_record_id", chunk),
    ])
    if (error) throw new Error(`mail_records read failed: ${error.message}`)
    for (const r of (recs ?? []) as unknown as ScanRecord[]) records.set(r.id, r)
    for (const l of leads ?? []) if (l.mail_record_id && l.lead_type !== "scan") carded.add(l.mail_record_id as string)
  }
  const rows = ids
    .filter(id => records.has(id))
    .map(id => viewFor(records.get(id) as ScanRecord, byRecord.get(id) ?? [], carded.has(id)))
    .sort((a, b) => (b.all.last_activity ?? "").localeCompare(a.all.last_activity ?? ""))
  return {
    ok: true as const,
    campaign: { id: parent.id, name: parent.name ?? null, first_drop_date: parent.first_drop_date, started: scanStarted(parent, now) },
    rows,
  }
}
