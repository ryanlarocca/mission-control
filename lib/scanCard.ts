// "A scan makes a card" (owner, 2026-12-06) — MF January 2027 letter page.
//
// Every REAL first scan of a B letter makes ONE lead card for the owner from
// what the mailing list knows (name, building, mailing address), linked to the
// letter (mail_record_id, auto_code) and its campaign. No phone, no email.
// "They get tagged somehow because they're going to end up in the warm
// campaign": the tag is the row's own lead_type = 'scan' (and source "Letter
// scan"), so `lead_type = 'scan'` finds every one of them later.
//
// A scan-only card is quiet: no Follow Ups, no drip, no autopilot, no judge,
// no campaign email, no alert beyond the scan alert. Every automation that
// walks leads keys on a phone / email / thread, a drip stamp, a follow-up
// date, website_ladder, status 'active' or hot/warm temperature — the card
// has none of them (twilio_number stays NULL too, which keeps it out of the
// Campaign Performance funnel SQL). The two that would still see it are
// guarded on lead_type: Campaign Performance (lib/campaignPerf) and the
// judge's sweep (scripts/judge.js). tests/scan-card.unit.test.ts pins it.
//
// When the person reaches out (call / text / form / email) the new row is
// linked to the same letter (address match, the cluster's link, or a Call /
// Text tap on the letter page in the 10 minutes before — linkByRecentTap) and
// adoptScanCards gives the scan card their phone / email: cards group by
// phone / email, so it is the SAME card from then on and behaves like any
// lead (the new row carries the drip stamp, status, Follow Ups, judge…).
//
// Check-back (the page's 3 months / 6 months / 1 year+ chips): the card gets
// a follow-up date that far out and a reason starting with
// CHECKBACK_REASON_PREFIX — the check-back tag — so it shows on Follow Ups ON
// that date, not before. The optional mini form after it (checkback_contact)
// stores the name / phone / note on the card; the phone becomes the card's
// phone so a later call lands on it.
//
// No static import of lib/leads (it imports lib/mailMatch, which calls back
// into this file): the few helpers needed from it are imported lazily.

import type { SupabaseClient } from "@supabase/supabase-js"
import { contactPhone } from "./anonymous"
import { normCity, normName, normStreet, ownerNameTokens } from "./mailNorm"
import { pacificDate } from "./pacificDate"
import { LETTER_FORM_MIN_MS, letterPhone, letterVersion, scanPageSettings, tappedLine, warmTag, warmTier, type ScanRecord } from "./scan"

export const SCAN_LEAD_TYPE = "scan"
export const SCAN_SOURCE = "Letter scan"

/** A row made by a scan (not by the person reaching out). */
export function isScanRow(r: { lead_type?: string | null }): boolean {
  return r.lead_type === SCAN_LEAD_TYPE
}

/** A card (its rows) that is nothing but a scan: the person never reached out. */
export function isScanOnlyCard(rows: readonly { lead_type?: string | null }[]): boolean {
  return rows.length > 0 && rows.every(isScanRow)
}

// ── Check-back ────────────────────────────────────────────────────────────

export type CheckbackWhen = "3m" | "6m" | "1y"
export const CHECKBACK_MONTHS: Record<CheckbackWhen, number> = { "3m": 3, "6m": 6, "1y": 12 }
const CHECKBACK_SPOKEN: Record<CheckbackWhen, string> = { "3m": "3 months", "6m": "6 months", "1y": "a year" }
/** The check-back tag: a follow-up reason starting with this came from the letter page's chips. */
export const CHECKBACK_REASON_PREFIX = "Asked on the letter page to hear back in "

export function checkbackWhen(raw: unknown): CheckbackWhen | null {
  return raw === "3m" || raw === "6m" || raw === "1y" ? raw : null
}

/** "2027-01-31" + 1 month → "2027-02-28" (the day is clamped to the month's end). */
export function addMonthsToDay(day: string, months: number): string {
  const [y, m, d] = day.split("-").map(Number)
  const first = new Date(Date.UTC(y, m - 1 + months, 1))
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate()
  const out = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), Math.min(d, last)))
  return out.toISOString().slice(0, 10)
}

/** The follow-up a chip tap sets: today (Pacific) + 3 / 6 / 12 months, and the plain reason. */
export function checkbackFollowup(when: CheckbackWhen, now: Date = new Date()): { date: string; reason: string } {
  return {
    date: addMonthsToDay(pacificDate(now), CHECKBACK_MONTHS[when]),
    reason: `${CHECKBACK_REASON_PREFIX}${CHECKBACK_SPOKEN[when]}`,
  }
}

export function isCheckbackReason(reason: string | null | undefined): boolean {
  return !!reason && reason.startsWith(CHECKBACK_REASON_PREFIX)
}

// The optional mini form after a chip: { when, name?, phone?, property?, note? }.
export const CHECKBACK_CONTACT_LIMITS = { name: 80, property: 120, note: 500 } as const
/** Up to this many checkback_contact sends make changes per letter per Pacific day (the rest are stored only). */
export const CHECKBACK_CONTACT_DAILY_CAP = 3

export interface CheckbackContact {
  when: CheckbackWhen
  name: string | null
  /** E.164 or null (a typed number that isn't a real US number is dropped). */
  phone: string | null
  property: string | null
  note: string | null
}
export type CheckbackContactCheck = { ok: true; contact: CheckbackContact } | { ok: false; reason: "spam" | "no_when" | "empty" }

const LINK_RE = /https?:\/\/|www\./i
const HAS_LETTER = /[A-Za-zÀ-ɏͰ-ϿЀ-ӿ一-鿿가-힯]/

/**
 * The checkback_contact detail → a clean contact, or why not. Cleaned like
 * the 12-4 letter form (lib/scan parseLetterForm): control characters out,
 * every field capped, the phone checked; a filled trap box (`hp`) or a send
 * faster than a person types (`elapsed_ms` missing or under 3 s) is spam,
 * so is a name with a link or a note with more than two. The page sends
 * `hp` and `elapsed_ms` exactly as the offer form does. At least one of
 * name / phone / note must survive.
 */
export function parseCheckbackContact(detail: Record<string, unknown> | null | undefined): CheckbackContactCheck {
  const d = detail ?? {}
  const text = (k: string, max: number): string | null => {
    const v = d[k]
    if (typeof v !== "string") return null
    const s = v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").replace(/\s+/g, " ").trim().slice(0, max)
    return s || null
  }
  if (typeof d.hp === "string" && d.hp.trim()) return { ok: false, reason: "spam" }
  // Same two guards as the 12-4 offer form (lib/scan parseLetterForm): a
  // filled trap box, or no believable time on the form (missing or under
  // LETTER_FORM_MIN_MS). A missing trap box is fine.
  const elapsed = typeof d.elapsed_ms === "number" ? d.elapsed_ms : Number(d.elapsed_ms)
  if (!Number.isFinite(elapsed) || elapsed < LETTER_FORM_MIN_MS) return { ok: false, reason: "spam" }
  const when = checkbackWhen(d.when)
  if (!when) return { ok: false, reason: "no_when" }
  let name = text("name", CHECKBACK_CONTACT_LIMITS.name)
  if (name && LINK_RE.test(name)) return { ok: false, reason: "spam" }
  if (name && !HAS_LETTER.test(name)) name = null
  const note = text("note", CHECKBACK_CONTACT_LIMITS.note)
  if (note && (note.match(/https?:\/\//gi) ?? []).length > 2) return { ok: false, reason: "spam" }
  const property = text("property", CHECKBACK_CONTACT_LIMITS.property)
  const phone = letterPhone(d.phone)
  if (!name && !phone && !note) return { ok: false, reason: "empty" }
  return { ok: true, contact: { when, name, phone, property: property && !LINK_RE.test(property) ? property : null, note } }
}

/** The claim keys for a letter's checkback_contact sends that day (up to CHECKBACK_CONTACT_DAILY_CAP). */
export function checkbackContactClaimKeys(test: boolean, day: string): string[] {
  const base = `${test ? "test:" : ""}checkback_contact:${day}`
  return Array.from({ length: CHECKBACK_CONTACT_DAILY_CAP }, (_, i) => (i === 0 ? base : `${base}:${i + 1}`))
}

/** What the mini form said, one fact per line (the card's message). */
export function checkbackContactLines(c: CheckbackContact, letterStreet: string | null): string[] {
  const lines = [`From the letter page: hear back in ${CHECKBACK_SPOKEN[c.when]}`]
  if (c.name) lines.push(`Name: ${c.name}`)
  if (c.phone) lines.push(`Phone: ${c.phone}`)
  if (c.property) lines.push(`Property: ${c.property}${letterStreet && !c.property.toLowerCase().includes(letterStreet.toLowerCase()) ? ` (the letter was about ${letterStreet})` : ""}`)
  if (c.note) lines.push(`Note: ${c.note}`)
  return lines
}

// ── The card row ──────────────────────────────────────────────────────────

const siteLine = (r: Pick<ScanRecord, "site_address" | "site_city" | "site_zip">): string | null =>
  [r.site_address, r.site_city, ["CA", r.site_zip].filter(Boolean).join(" ")].filter(Boolean).join(", ") || null

const mailLine = (r: Pick<ScanRecord, "mail_address" | "mail_city" | "mail_state" | "mail_zip">): string | null =>
  [r.mail_address, r.mail_city, [r.mail_state, r.mail_zip].filter(Boolean).join(" ")].filter(Boolean).join(", ") || null

/**
 * The insert for a scan-only card. Quiet by construction: no phone, email,
 * thread, twilio_number, drip stamp, follow-up date, ladder, temperature.
 */
export function scanCardInsert(record: ScanRecord, campaignId: string | null): Record<string, unknown> {
  const version = letterVersion(record)
  const mailing = mailLine(record)
  return {
    source: SCAN_SOURCE,
    source_type: "direct_mail",
    lead_type: SCAN_LEAD_TYPE,
    twilio_number: null,
    caller_phone: null,
    email: null,
    name: record.printed_name?.trim() || record.owner_name?.trim() || null,
    property_address: siteLine(record),
    message: [
      warmTag(warmTier(record))
        ? `${warmTag(warmTier(record))} — scanned the QR code on their January warm letter; hasn't called, texted or sent the form yet`
        : `Scanned the QR code on letter ${version ?? ""}`.trim() + " — hasn't called, texted or sent the form yet",
      mailing ? `Mailing address: ${mailing}` : null,
    ].filter(Boolean).join("\n"),
    // Nurture, not New (owner, 2026-12-06: "Am I going to want to see them in
    // my lead follow-up? No"): kept out of the Leads tab New list. Once the
    // person calls / texts / sends the form, their own row (status New) drives
    // the card — statusAnchor and the Leads tab read the newest non-scan row.
    status: "nurture",
    is_junk: false,
    mail_record_id: record.id,
    mail_match_method: "auto_code",
    campaign_id: campaignId,
  }
}

// ── Database ──────────────────────────────────────────────────────────────

export interface CardLead { id: string; caller_phone: string | null; name: string | null; lead_type: string | null; scan_only: boolean }

const CARD_COLS = "id, caller_phone, email, name, lead_type, is_dnc, is_junk, recommended_followup_date, followup_reason, message, created_at, mail_match_method"
interface CardRow { id: string; caller_phone: string | null; email: string | null; name: string | null; lead_type: string | null; is_dnc: boolean | null; is_junk: boolean | null; recommended_followup_date: string | null; followup_reason: string | null; message: string | null; created_at: string; mail_match_method: string | null }

/**
 * The card already linked to this letter: the newest row that isn't a scan
 * row (the person reached out), else the newest scan row. Null when none.
 */
export async function linkedCard(sb: SupabaseClient, recordId: string): Promise<CardLead | null> {
  const { data, error } = await sb.from("leads").select(CARD_COLS).eq("mail_record_id", recordId).order("created_at", { ascending: false }).limit(50)
  if (error) throw new Error(`linked card lookup failed: ${error.message}`)
  const rows = (data ?? []) as CardRow[]
  if (!rows.length) return null
  const real = rows.find(r => !isScanRow(r))
  const pick = real ?? rows[0]
  return { id: pick.id, caller_phone: pick.caller_phone, name: pick.name, lead_type: pick.lead_type, scan_only: !real }
}

/** Same owner: the names match, or share two real name words ("PAT EXAMPLE" / "Example Pat & Lee"). */
export function sameOwner(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false
  if (normName(a) === normName(b)) return true
  const ta = new Set(ownerNameTokens(a))
  return ownerNameTokens(b).filter(t => ta.has(t)).length >= 2
}

/**
 * A past lead for this person: a card linked to another letter for the same
 * building (same parcel, or same street + city) addressed to the same owner.
 * Returns that card's newest row. Never a guess from an unlinked address.
 */
export async function pastLeadForRecord(sb: SupabaseClient, record: ScanRecord): Promise<{ lead: CardRow; viaRecord: { id: string; campaign_id: string } } | null> {
  const street = normStreet(record.site_address)
  const city = normCity(record.site_city)
  const others = new Map<string, { id: string; campaign_id: string; owner_name: string | null }>()
  const cols = "id, campaign_id, owner_name"
  if (record.parcel_number) {
    const { data } = await sb.from("mail_records").select(cols).eq("parcel_number", record.parcel_number).neq("id", record.id).limit(50)
    for (const r of (data ?? []) as { id: string; campaign_id: string; owner_name: string | null }[]) others.set(r.id, r)
  }
  if (street && /^\d/.test(street) && city) {
    const { data } = await sb.from("mail_records").select(cols).eq("site_street_norm", street).eq("site_city_norm", city).neq("id", record.id).limit(50)
    for (const r of (data ?? []) as { id: string; campaign_id: string; owner_name: string | null }[]) others.set(r.id, r)
  }
  const same = Array.from(others.values()).filter(r => sameOwner(r.owner_name, record.owner_name) || sameOwner(r.owner_name, record.printed_name))
  if (!same.length) return null
  const { data, error } = await sb.from("leads").select(`${CARD_COLS}, mail_record_id`).in("mail_record_id", same.map(r => r.id)).order("created_at", { ascending: false }).limit(20)
  if (error) throw new Error(`past lead lookup failed: ${error.message}`)
  const lead = ((data ?? []) as (CardRow & { mail_record_id: string })[]).find(r => !isScanRow(r)) ?? null
  if (!lead) return null
  const via = same.find(r => r.id === lead.mail_record_id) as { id: string; campaign_id: string }
  return { lead, viaRecord: { id: via.id, campaign_id: via.campaign_id } }
}

/**
 * The card a letter was written to (mail_records.card_lead_id — the warm
 * letters, 2026-12-10, whose records carry no parcel and often no building,
 * so pastLeadForRecord can't find them): that person's newest row that isn't
 * a scan row, found through the card's phone / email so a newer row wins.
 * viaRecord = the letter their card is linked to now (so that list keeps its
 * credit). Null when unset or the card is gone.
 */
export async function knownCardForRecord(sb: SupabaseClient, record: ScanRecord): Promise<{ lead: CardRow & { mail_record_id: string | null }; viaRecord: { id: string; campaign_id: string } | null } | null> {
  if (!record.card_lead_id) return null
  type Row = CardRow & { mail_record_id: string | null }
  const { data: base, error } = await sb.from("leads").select(`${CARD_COLS}, mail_record_id`).eq("id", record.card_lead_id).maybeSingle()
  if (error) throw new Error(`known card lookup failed: ${error.message}`)
  if (!base) return null
  const b = base as Row
  const ors = [`id.eq.${b.id}`]
  const phone = contactPhone(b.caller_phone)
  if (phone) ors.push(`caller_phone.eq.${phone}`)
  if (b.email) ors.push(`email.eq.${b.email.toLowerCase()}`)
  const { data: rows } = await sb.from("leads").select(`${CARD_COLS}, mail_record_id`).or(ors.join(",")).order("created_at", { ascending: false }).limit(50)
  const lead = ((rows ?? []) as Row[]).find(r => !isScanRow(r)) ?? b
  let viaRecord: { id: string; campaign_id: string } | null = null
  if (lead.mail_record_id && lead.mail_record_id !== record.id) {
    const { data: rec } = await sb.from("mail_records").select("id, campaign_id").eq("id", lead.mail_record_id).maybeSingle()
    if (rec) viaRecord = rec as { id: string; campaign_id: string }
  }
  return { lead, viaRecord }
}

/** The A/B child campaign of the record's mailing for its letter version, else the record's own campaign. */
export async function scanCardCampaignId(sb: SupabaseClient, record: ScanRecord): Promise<string | null> {
  const version = letterVersion(record)
  if (version) {
    const { data } = await sb.from("campaigns").select("id").eq("parent_campaign_id", record.campaign_id).eq("piece", version).limit(1)
    const child = (data ?? [])[0] as { id: string } | undefined
    if (child) return child.id
  }
  return record.campaign_id
}

/** Postgres unique_violation (23505), as PostgREST reports it. */
export function isUniqueViolation(error: { code?: string | null } | null | undefined): boolean {
  return error?.code === "23505"
}

export type EnsureCardResult =
  | { kind: "created"; lead: CardLead }
  | { kind: "linked"; lead: CardLead }
  | { kind: "past_lead"; lead: CardLead; linked: boolean }
  | { kind: "opted_out" }
  | { kind: "failed"; error: string }

/**
 * The card for a REAL scan (callers never pass a test scan). Nothing new when
 * a card is linked to the letter already, or when a past lead for the same
 * owner + building exists (that card is linked to this letter with auto_code
 * so the scan block shows on it — unless they were linked / unlinked by hand,
 * and the old list keeps its credit: pinCreditToRecord). Opted out on the
 * page or already on the do-not-contact list for the building → no card.
 */
export async function ensureScanCard(sb: SupabaseClient, record: ScanRecord, opts: { optedOut?: boolean } = {}): Promise<EnsureCardResult> {
  try {
    const linked = await linkedCard(sb, record.id)
    if (linked) return { kind: "linked", lead: linked }
    // A letter written to a known card (the warm letters) lands on that card,
    // opted out or not, so a "take me off" on the page reaches the card. The
    // link is "manual": the person was picked for this letter by hand, and no
    // automatic matcher may move it.
    const known = await knownCardForRecord(sb, record)
    if (known) {
      const lead: CardLead = { id: known.lead.id, caller_phone: known.lead.caller_phone, name: known.lead.name, lead_type: known.lead.lead_type, scan_only: false }
      const { linkMailRecordToCluster, pinCreditToRecord } = await import("./mailMatch")
      const ident = { id: known.lead.id, caller_phone: contactPhone(known.lead.caller_phone), email: known.lead.email }
      if (known.viaRecord) await pinCreditToRecord(sb, ident, known.viaRecord)
      await linkMailRecordToCluster(sb, ident, record.id, "manual")
      return { kind: "past_lead", lead, linked: true }
    }
    if (opts.optedOut) return { kind: "opted_out" }
    const past = await pastLeadForRecord(sb, record)
    if (past) {
      const lead: CardLead = { id: past.lead.id, caller_phone: past.lead.caller_phone, name: past.lead.name, lead_type: past.lead.lead_type, scan_only: false }
      const { linkMailRecordToCluster, pinCreditToRecord } = await import("./mailMatch")
      const ident = { id: past.lead.id, caller_phone: contactPhone(past.lead.caller_phone), email: past.lead.email }
      const ors = [`id.eq.${ident.id}`]
      if (ident.caller_phone) ors.push(`caller_phone.eq.${ident.caller_phone}`)
      if (ident.email) ors.push(`email.eq.${ident.email.toLowerCase()}`)
      const { data: hand } = await sb.from("leads").select("id").or(ors.join(",")).in("mail_match_method", ["manual", "rejected"]).limit(1)
      if (hand && hand.length) return { kind: "past_lead", lead, linked: false }
      await pinCreditToRecord(sb, ident, past.viaRecord)
      await linkMailRecordToCluster(sb, ident, record.id, "auto_code")
      return { kind: "past_lead", lead, linked: true }
    }
    const campaignId = await scanCardCampaignId(sb, record)
    const { data, error } = await sb.from("leads").insert(scanCardInsert(record, campaignId)).select("id, caller_phone, name, lead_type").single()
    if (error && isUniqueViolation(error)) {
      // Another request made this letter's card first (the partial unique
      // index leads_one_scan_card_per_letter): that card is the one.
      const other = await linkedCard(sb, record.id)
      if (other) return { kind: "linked", lead: other }
    }
    if (error || !data) return { kind: "failed", error: error?.message ?? "insert returned nothing" }
    const row = data as { id: string; caller_phone: string | null; name: string | null; lead_type: string | null }
    return { kind: "created", lead: { ...row, scan_only: true } }
  } catch (e) {
    return { kind: "failed", error: e instanceof Error ? e.message : String(e) }
  }
}

/**
 * The check-back date on the card. A scan-only card (made now if needed)
 * gets today + N months and the check-back reason, every tap moving it. A
 * card whose person already reached out keeps its own schedule unless it has
 * no date at all (Ryan's follow-up, or the judge's, wins).
 */
export async function applyCheckback(
  sb: SupabaseClient,
  record: ScanRecord,
  when: CheckbackWhen,
  now: Date,
  opts: { optedOut?: boolean } = {}
): Promise<{ ok: boolean; lead: CardLead | null; line: string; date: string | null }> {
  const card = await ensureScanCard(sb, record, opts)
  if (card.kind === "failed") return { ok: false, lead: null, date: null, line: `⚠️ Couldn't make their card (${card.error}) — the check-back date isn't set.` }
  if (card.kind === "opted_out") return { ok: true, lead: null, date: null, line: "🚫 They're off the list — no card, no check-back date." }
  const f = checkbackFollowup(when, now)
  const leadId = card.lead.id
  if (!card.lead.scan_only) {
    const { data: cur } = await sb.from("leads").select("id, recommended_followup_date").eq("id", leadId).maybeSingle()
    if (cur && (cur as { recommended_followup_date: string | null }).recommended_followup_date) {
      return { ok: true, lead: card.lead, date: null, line: "🗂 Their card already has a follow-up date — left as it is." }
    }
  }
  const { error } = await sb.from("leads").update({ recommended_followup_date: f.date, followup_reason: f.reason }).eq("id", leadId)
  if (error) return { ok: false, lead: card.lead, date: null, line: `⚠️ Couldn't set the check-back date (${error.message}).` }
  return { ok: true, lead: card.lead, date: f.date, line: `📆 On Follow Ups on ${f.date} (not before).${card.kind === "created" ? " Card made from the letter." : ""}` }
}

/**
 * The mini form after a chip: the check-back date (as applyCheckback), then
 * the name / phone / note on a scan-only card. The phone becomes the card's
 * phone so a later call or text lands on it (cards group by phone). A card
 * whose person already reached out gets the details in its alert only.
 */
export async function applyCheckbackContact(
  sb: SupabaseClient,
  record: ScanRecord,
  contact: CheckbackContact,
  now: Date,
  opts: { optedOut?: boolean; isOwnedNumber?: (phone: string) => boolean } = {}
): Promise<{ ok: boolean; lead: CardLead | null; lines: string[] }> {
  const cb = await applyCheckback(sb, record, contact.when, now, opts)
  const lines = [cb.line]
  if (!cb.lead) return { ok: cb.ok, lead: null, lines }
  if (!cb.lead.scan_only) {
    lines.push("🗂 Their card isn't scan-only — the details are in this alert, not written onto it.")
    return { ok: cb.ok, lead: cb.lead, lines }
  }
  const { data: cur } = await sb.from("leads").select(CARD_COLS).eq("id", cb.lead.id).maybeSingle()
  const row = cur as CardRow | null
  if (!row) return { ok: false, lead: cb.lead, lines: [...lines, "⚠️ Card vanished before the details could be saved."] }
  // The "is this one of our own lines" check is handed in by the server
  // caller (app/api/scan/effects.ts): importing lib/leads here would drag
  // server-only code (gmail) into the Leads tab's browser bundle through
  // lib/mailMatch, which broke the 12-6 production build.
  const isOwnedNumber = opts.isOwnedNumber ?? (() => false)
  let phone = contact.phone && !isOwnedNumber(contact.phone) ? contact.phone : null
  if (phone && row.caller_phone && row.caller_phone !== phone) {
    lines.push(`⚠️ The card already has ${row.caller_phone} — ${phone} is in this alert only.`)
    phone = null
  }
  const patch: Record<string, unknown> = {
    message: [row.message, ...checkbackContactLines(contact, record.site_address?.trim() || null)].filter(Boolean).join("\n"),
  }
  if (contact.name) patch.name = contact.name
  if (phone) patch.caller_phone = phone
  const { error } = await sb.from("leads").update(patch).eq("id", row.id)
  if (error) return { ok: false, lead: cb.lead, lines: [...lines, `⚠️ Couldn't save their details on the card (${error.message}).`] }
  if (phone) lines.push("📇 Their number is on the card now: a call or text from it lands there.")
  return { ok: cb.ok, lead: { ...cb.lead, caller_phone: phone ?? row.caller_phone, name: contact.name ?? row.name }, lines }
}

/**
 * "Take me off" on the page: every scan row of this letter is marked
 * do-not-contact (is_dnc + dead), which keeps the person out of the warm
 * mailing (the leads trigger copies it to the master suppression list).
 * Rows of a card whose person reached out are not touched here (the alert
 * tells Ryan to check that card). Returns how many rows were marked.
 */
export async function markScanCardsDnc(sb: SupabaseClient, recordId: string): Promise<number> {
  const { data, error } = await sb.from("leads").update({ is_dnc: true, status: "dead" }).eq("mail_record_id", recordId).eq("lead_type", SCAN_LEAD_TYPE).select("id")
  if (error) throw new Error(`scan card do-not-contact failed: ${error.message}`)
  return (data ?? []).length
}

/**
 * The person reached out and their new row is linked to a letter: every
 * scan row of that letter without a phone / email of its own takes theirs,
 * so the scan card and the new row are ONE card from here on (cards group
 * by phone, then email). A scan row that already carries a different phone
 * (the check-back form) keeps it. Withheld caller ID is never a key
 * (contactPhone). Best-effort; returns the rows adopted.
 */
export async function adoptScanCards(sb: SupabaseClient, leadId: string): Promise<number> {
  const { data: lead } = await sb.from("leads").select("id, caller_phone, email, lead_type, mail_record_id, mail_match_method").eq("id", leadId).maybeSingle()
  const l = lead as { id: string; caller_phone: string | null; email: string | null; lead_type: string | null; mail_record_id: string | null; mail_match_method: string | null } | null
  if (!l || isScanRow(l) || !l.mail_record_id || l.mail_match_method === "rejected") return 0
  const phone = contactPhone(l.caller_phone)
  const email = l.email?.trim().toLowerCase() || null
  if (!phone && !email) return 0
  const { data: scans } = await sb.from("leads").select("id, caller_phone, email").eq("mail_record_id", l.mail_record_id).eq("lead_type", SCAN_LEAD_TYPE)
  let n = 0
  for (const s of (scans ?? []) as { id: string; caller_phone: string | null; email: string | null }[]) {
    const patch: Record<string, unknown> = {}
    if (phone && !s.caller_phone) patch.caller_phone = phone
    if (email && !s.email) patch.email = email
    if (!Object.keys(patch).length) continue
    const { error } = await sb.from("leads").update(patch).eq("id", s.id)
    if (error) console.warn(`[scan-card] adopt ${s.id} failed: ${error.message}`)
    else n++
  }
  return n
}

// ── Tapped Call / Text, then called / texted ─────────────────────────────

/** A real tap on the letter page is matched to a call or text on the same line within this window. */
export const TAP_MATCH_WINDOW_MS = 10 * 60_000

/**
 * Pure: the one letter whose page tapped `line` in the window, or null when
 * none or more than one did (two owners tapping at once is no match).
 */
export function pickTappedRecord(
  taps: { mail_record_id: string; detail: Record<string, unknown> | null; version: string | null; parent_campaign_id: string }[],
  line: string
): string | null {
  const ids = new Set<string>()
  for (const t of taps) {
    if (tappedLine(t.detail, scanPageSettings(t.parent_campaign_id), t.version) === line) ids.add(t.mail_record_id)
  }
  return ids.size === 1 ? Array.from(ids)[0] : null
}

/**
 * A call / text that isn't linked to a letter yet, on a letter line, within
 * 10 minutes of exactly one REAL Call / Text tap for that line on a letter
 * page: link the caller to that letter (auto_code — they tapped the button on
 * their own letter's page), unless they were linked or unlinked by hand.
 * The caller's route then runs autoLinkMailRecord again for the credit and
 * the scan-card adoption. Returns the record id linked, or null.
 */
export async function linkByRecentTap(sb: SupabaseClient, leadId: string, line: string, kind: "call" | "text", now: Date = new Date()): Promise<string | null> {
  const { data: lead } = await sb.from("leads").select("id, caller_phone, email, mail_record_id").eq("id", leadId).maybeSingle()
  const l = lead as { id: string; caller_phone: string | null; email: string | null; mail_record_id: string | null } | null
  const phone = contactPhone(l?.caller_phone)
  if (!l || l.mail_record_id || !phone) return null
  const { data: tapRows, error } = await sb
    .from("scan_events")
    .select("mail_record_id, detail, campaign_id")
    .eq("event", kind === "call" ? "tap_call" : "tap_text")
    .eq("is_test", false)
    .gte("created_at", new Date(now.getTime() - TAP_MATCH_WINDOW_MS).toISOString())
    .lte("created_at", now.toISOString())
    .limit(100)
  if (error || !tapRows?.length) return null
  const recIds = Array.from(new Set((tapRows as { mail_record_id: string }[]).map(t => t.mail_record_id)))
  const { data: recs } = await sb.from("mail_records").select("id, piece, arm, campaign_id").in("id", recIds)
  const recMap = new Map(((recs ?? []) as { id: string; piece: string | null; arm: string | null; campaign_id: string }[]).map(r => [r.id, r]))
  const campIds = Array.from(new Set(Array.from(recMap.values()).map(r => r.campaign_id)))
  const { data: camps } = campIds.length ? await sb.from("campaigns").select("id, parent_campaign_id").in("id", campIds) : { data: [] }
  const parentOf = new Map(((camps ?? []) as { id: string; parent_campaign_id: string | null }[]).map(c => [c.id, c.parent_campaign_id ?? c.id]))
  const taps = (tapRows as { mail_record_id: string; detail: Record<string, unknown> | null }[]).flatMap(t => {
    const r = recMap.get(t.mail_record_id)
    return r ? [{ mail_record_id: t.mail_record_id, detail: t.detail, version: letterVersion(r), parent_campaign_id: parentOf.get(r.campaign_id) ?? r.campaign_id }] : []
  })
  const recordId = pickTappedRecord(taps, line)
  if (!recordId) return null
  const ors = [`id.eq.${l.id}`, `caller_phone.eq.${phone}`]
  if (l.email) ors.push(`email.eq.${l.email.toLowerCase()}`)
  const { data: hand } = await sb.from("leads").select("id").or(ors.join(",")).in("mail_match_method", ["manual", "rejected"]).limit(1)
  if (hand && hand.length) return null
  const { linkMailRecordToCluster } = await import("./mailMatch")
  await linkMailRecordToCluster(sb, { id: l.id, caller_phone: phone, email: l.email }, recordId, "auto_code")
  return recordId
}
