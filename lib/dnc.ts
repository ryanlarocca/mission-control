// Do-not-contact — one place for "is this person DNC?", "is this an explicit
// remove request?", and "mark this contact DNC" (opt-out audit, Ryan approved
// 2026-11-03).
//
// Ryan's rule: only an explicit ask to stop contact is DNC ("take me off your
// list", "remove me", "stop texting me"). "Not selling" / "not interested" is
// never DNC — a no today is a future seller. One confirmation reply after the
// opt-out is fine ("you're off my list"); nothing after that.
//
// DNC state lives in three places: leads.is_dnc (now written on EVERY row of
// the contact's cluster so row-level checks hold), dnc_list (address /
// parcel, for the mail scrub) and suppression (the master list; DB triggers
// copy both of the others into it).

import type { SupabaseClient } from "@supabase/supabase-js"
import { isAnonymousCaller } from "./anonymous"
import { isSuppressed, normalizeSuppressionEmail, normalizeSuppressionPhone, type SuppressionChannel } from "./suppression"
import {
  autoLinkMailRecord, linkMailRecordToCluster, mailSearchCampaignId, normStreet, normSurname, normText, ownerNameTokens, parseFreeAddress, releaseHeldMailMatch,
  startedLists, MAIL_RECORD_LITE_COLUMNS, type HeldMailMatch, type CampaignScopeLite, type MailRecordLite, type StartedList,
} from "./mailMatch"

// Same list as scripts/drip-engine.js HARD_STOP_PATTERNS — keep in step.
const EXPLICIT_OPTOUT_PATTERNS: RegExp[] = [
  /^\s*(?:stop|unsubscribe|stop all|end|quit|cancel)\s*[.!]*\s*$/i,
  /\btake me off\b/i,
  /\btake (?:my (?:name|number|address|house|property) )?off (?:of )?(?:your|the) (?:mailing |call |contact )?list\b/i,
  /\bremove me\b/i,
  /\bremove (?:my (?:name|number|address|house|property)) from\b/i,
  /\bstop (?:texting|messaging|emailing|calling|contacting|sending|mailing)\b/i,
  /\bquit (?:calling|texting|sending)\b/i,
  /\b(?:do not|don['’]?t|never) (?:ever )?(?:call|text|contact|mail|email|message) (?:me|us|this number) (?:again|anymore|ever)\b/i,
  /\b(?:do not|don['’]?t) contact me\b/i,
  /\bunsubscribe\b/i,
  /\bleave me alone\b/i,
  /\bfuck off\b/i,
  /\bcease (?:and desist|contact)\b/i,
]

/** The matched phrase when the text is an explicit remove request, else null. */
export function explicitOptOutPhrase(text: string | null | undefined): string | null {
  if (!text) return null
  for (const part of [text, ...text.split("\n")]) {
    for (const re of EXPLICIT_OPTOUT_PATTERNS) {
      const m = re.exec(part)
      if (m) return m[0]
    }
  }
  return null
}

/** Twilio's reserved opt-out keywords — Twilio itself replies and blocks the number. */
export function isTwilioStopKeyword(text: string | null | undefined): boolean {
  return /^\s*(?:stop|stopall|stop all|unsubscribe|cancel|end|quit|optout|opt out|revoke)\s*[.!]*\s*$/i.test(text ?? "")
}

/** Short courtesy replies ("thanks", "ok 👍") — no card, no reply needed. */
export function isCourtesyReply(text: string | null | undefined): boolean {
  const t = String(text ?? "").trim().toLowerCase().replace(/[.!]+/g, "").replace(/\uD83D[\uDE4F\uDC4D\uDE0A]/g, "").trim()
  if (!t) return true
  return t.length <= 40 && /^(?:ok(?:ay)?|k|thanks?(?: you)?(?: (?:so much|very much))?|thank you|ty|thx|great|perfect|appreciate (?:it|you)|got it|cool|sounds good|will do|no problem|np|you too|bye|have a (?:good|great|nice) (?:day|one|night|week))(?:[ ,]+(?:thanks?|thank you|ty|bye))*$/.test(t)
}

function phoneVariants(phone: string | null | undefined): string[] {
  // A blocked caller ID is a shared placeholder, not anyone's number.
  if (isAnonymousCaller(phone)) return []
  const ten = normalizeSuppressionPhone(phone)
  const out = new Set<string>()
  if (phone && phone.trim()) out.add(phone.trim())
  if (ten) { out.add(`+1${ten}`); out.add(ten) }
  return Array.from(out)
}

export interface DncCheck { dnc: boolean; why: string | null }

/**
 * Is this person do-not-contact for this channel? Checks every lead row with
 * the phone or email (is_dnc) and the master suppression list. Throws when a
 * lookup fails — callers block the send (fail safe).
 */
export async function checkContactDnc(
  sb: SupabaseClient,
  who: { phone?: string | null; email?: string | null },
  channel: SuppressionChannel
): Promise<DncCheck> {
  const ors: string[] = []
  for (const p of phoneVariants(who.phone)) ors.push(`caller_phone.eq.${p}`)
  const email = normalizeSuppressionEmail(who.email)
  if (email) ors.push(`email.ilike.${email}`)
  if (!ors.length) return { dnc: false, why: null }
  const { data, error } = await sb.from("leads").select("id").or(ors.join(",")).eq("is_dnc", true).limit(1)
  if (error) throw new Error(`DNC lookup failed: ${error.message}`)
  if (data && data.length) return { dnc: true, why: "lead is DNC" }
  if (await isSuppressed(sb, { phone: who.phone, email: who.email, channel })) {
    return { dnc: true, why: "on the do-not-contact list" }
  }
  return { dnc: false, why: null }
}

/**
 * The one confirmation reply after an opt-out ("you're off my list") is
 * allowed through the DNC gate exactly once: only when nothing has been sent
 * to the contact since their opt-out arrived.
 */
export async function optOutConfirmationAllowed(
  sb: SupabaseClient,
  who: { phone?: string | null; email?: string | null }
): Promise<boolean> {
  const ors: string[] = []
  for (const p of phoneVariants(who.phone)) ors.push(`caller_phone.eq.${p}`)
  const email = normalizeSuppressionEmail(who.email)
  if (email) ors.push(`email.ilike.${email}`)
  if (!ors.length) return false
  const { data: optOut } = await sb
    .from("leads")
    .select("created_at")
    .or(ors.join(","))
    .eq("is_dnc", true)
    .not("twilio_number", "is", null)
    .order("created_at", { ascending: true })
    .limit(1)
  const since = optOut?.[0]?.created_at as string | undefined
  if (!since) return false
  // Outbound rows carry no twilio_number (that column is the line they reached).
  const { data: sent } = await sb
    .from("leads")
    .select("id")
    .or(ors.join(","))
    .is("twilio_number", null)
    .in("lead_type", ["sms", "email"])
    .gt("created_at", since)
    .limit(1)
  return !sent || sent.length === 0
}

// ─── a DNC'd contact reaching us again ─────────────────────────────────────

export interface InboundDnc {
  dnc: boolean
  /** When they first asked off (earliest master-list entry), when known. */
  since: string | null
}

/**
 * Is someone calling, texting or emailing us already do-not-contact? Any of
 * their lead rows flagged is_dnc, or a seller opt-out on the master list.
 * Email-only list entries don't count (bounces and agent-campaign
 * unsubscribes, not a request to stop), nor do agent opt-outs — those belong
 * to Relationships. Withheld numbers are never a key. Throws on a read error.
 */
export async function inboundDncStatus(
  sb: SupabaseClient,
  who: { phone?: string | null; email?: string | null; excludeLeadId?: string | null }
): Promise<InboundDnc> {
  const phone = who.phone && !isAnonymousCaller(who.phone) ? who.phone : null
  const leadOrs: string[] = []
  for (const p of phoneVariants(phone)) leadOrs.push(`caller_phone.eq.${p}`)
  const email = normalizeSuppressionEmail(who.email)
  if (email) leadOrs.push(`email.ilike.${email}`)
  if (!leadOrs.length) return { dnc: false, since: null }

  let leadQ = sb.from("leads").select("id").or(leadOrs.join(",")).eq("is_dnc", true).limit(1)
  if (who.excludeLeadId) leadQ = leadQ.neq("id", who.excludeLeadId)
  const ten = normalizeSuppressionPhone(phone)
  const listQ = (col: "phone" | "email", value: string, channels: string[]) =>
    sb.from("suppression").select("created_at").eq(col, value).eq("audience", "seller").in("channel", channels)
      .order("created_at", { ascending: true }).limit(1)
  const [leadHit, phoneHit, emailHit] = await Promise.all([
    leadQ,
    ten ? listQ("phone", ten, ["all", "call", "sms"]) : null,
    email ? listQ("email", email, ["all"]) : null,
  ])
  for (const r of [leadHit, phoneHit, emailHit]) if (r?.error) throw new Error(`DNC lookup failed: ${r.error.message}`)
  const dates = [phoneHit?.data?.[0]?.created_at, emailHit?.data?.[0]?.created_at].filter((d): d is string => !!d).sort()
  const dnc = !!leadHit.data?.length || dates.length > 0
  return { dnc, since: dnc ? dates[0] ?? null : null }
}

/**
 * A new event row from someone already do-not-contact keeps their status:
 * is_dnc + dead, no follow-up date. Without this the card (which reads its
 * flags from the newest row) dropped the badge the first time they called
 * back (2026-11-09). Returns what it found; never throws.
 */
export async function inheritContactDnc(
  sb: SupabaseClient,
  leadId: string,
  who: { phone?: string | null; email?: string | null }
): Promise<InboundDnc> {
  try {
    const status = await inboundDncStatus(sb, { ...who, excludeLeadId: leadId })
    if (status.dnc) {
      const { error } = await sb.from("leads").update({ is_dnc: true, status: "dead", recommended_followup_date: null }).eq("id", leadId)
      if (error) console.warn(`[dnc] carrying DNC onto ${leadId} failed: ${error.message}`)
    }
    return status
  } catch (e) {
    console.warn(`[dnc] DNC check for ${leadId} failed:`, e instanceof Error ? e.message : String(e))
    return { dnc: false, since: null }
  }
}

/**
 * Undo a DNC for the whole contact: is_dnc off on every row of the cluster
 * and their dnc_list row removed (the DB triggers drop the matching
 * master-list entries). Opt-outs that came from elsewhere (an old Google
 * Voice request, a call note) stay on the master list.
 */
export async function clearContactDnc(sb: SupabaseClient, leadId: string): Promise<{ ok: boolean; error?: string }> {
  const { data: lead } = await sb
    .from("leads")
    .select("id, caller_phone, email, gmail_thread_id")
    .eq("id", leadId)
    .maybeSingle<Pick<LeadIdentity, "id" | "caller_phone" | "email" | "gmail_thread_id">>()
  if (!lead) return { ok: false, error: "lead not found" }
  const { data: rows, error } = await sb.from("leads").update({ is_dnc: false }).or(clusterOr(lead)).select("id")
  if (error) return { ok: false, error: error.message }
  const ids = (rows ?? []).map(r => r.id as string)
  if (!ids.includes(leadId)) ids.push(leadId)
  const { error: listErr } = await sb.from("dnc_list").delete().in("source_lead_id", ids)
  if (listErr) console.warn(`[dnc] dnc_list delete failed for ${leadId}: ${listErr.message}`)
  return { ok: true }
}

// ─── address match for opt-outs ────────────────────────────────────────────

const STREET_IN_TEXT = /\b\d{1,6}[A-Z]?\s+(?:[NSEW]\.?\s+)?[A-Za-z0-9][\w'’.-]*(?:\s+[A-Za-z][\w'’.-]*){0,4}/

/** The street address inside free text ("…mailing list for 765 N B40\nI am…" → "765 N B40"). */
export function extractStreetAddress(text: string | null | undefined): string | null {
  const t = String(text ?? "").trim()
  if (!t) return null
  if (parseFreeAddress(t).hasNumber && t.length <= 80) return t
  for (const line of t.split("\n")) {
    const re = new RegExp(STREET_IN_TEXT.source, "g")
    let m: RegExpExecArray | null
    while ((m = re.exec(line))) {
      // Looks like a street, not "I'm 88 and thinking…": a directional, a
      // street suffix, or a capitalized street name.
      const cand = m[0].trim()
      const words = cand.split(/\s+/)
      const hasDir = /^[NSEW]\.?$/i.test(words[1] ?? "") && words.length > 2
      const suffix = /^(.*?\b(?:st|street|ave|avenue|dr|drive|rd|road|blvd|ct|court|ln|lane|pl|place|way|cir|circle|ter|terrace|pkwy|hwy))\b\.?/i.exec(cand)
      if (suffix) return suffix[1]
      const capitalized = /^[A-Z0-9]/.test(words[1] ?? "")
      if (hasDir || capitalized) return cand
    }
  }
  return null
}

const DIRECTIONAL: Record<string, string> = { NORTH: "N", SOUTH: "S", EAST: "E", WEST: "W" }

/**
 * Opt-outs often write the address loosely ("765 N B40" for 765 N Branciforte
 * Ave). Within the mailed list for the line they contacted, a house number +
 * directional + first letter of the street name that hits exactly ONE record
 * is that house. Null otherwise — never guesses between two.
 */
export async function fuzzyMailRecordForOptOut(
  sb: SupabaseClient,
  campaignId: string | null,
  heard: string | null
): Promise<MailRecordLite | null> {
  if (!campaignId || !heard) return null
  const addr = parseFreeAddress(heard)
  if (!addr.hasNumber) return null
  const words = normStreet(addr.street).split(" ").map(w => DIRECTIONAL[w] ?? w)
  const num = words[0]
  if (!/^\d+[A-Z]?$/.test(num)) return null
  let i = 1
  const dir = ["N", "S", "E", "W"].includes(words[i] ?? "") ? words[i++] : null
  const heardName = words[i] ?? ""
  const firstLetter = heardName.charAt(0)
  if (!firstLetter) return null
  const { data } = await sb
    .from("mail_records")
    .select(`${MAIL_RECORD_LITE_COLUMNS}, site_street_norm`)
    .eq("campaign_id", campaignId)
    .like("site_street_norm", `${num} %`)
    .limit(50)
  const rows = ((data ?? []) as unknown as (MailRecordLite & { site_street_norm: string })[]).filter(r => {
    const w = String(r.site_street_norm).split(" ").map(x => DIRECTIONAL[x] ?? x)
    let j = 1
    const rDir = ["N", "S", "E", "W"].includes(w[j] ?? "") ? w[j++] : null
    if (dir && rDir !== dir) return false
    return streetNamesAgree(heardName, w[j] ?? "")
  })
  if (rows.length !== 1) return null
  const { site_street_norm: _s, ...rec } = rows[0]
  return rec
}

// Same rule as scripts/dnc-mail-scrub.mjs: a garbled / abbreviated street
// ("B40") matches on its first letter; a real word ("SWEETS") must look like
// the record's street (shared 3-letter prefix or ≤2 edits) — first letter
// alone linked 489 Sweets Dr → 489 Sioux Ln in the 11-03 test.
function streetNamesAgree(heard: string, rec: string): boolean {
  if (!heard || !rec || heard.charAt(0) !== rec.charAt(0)) return false
  if (!/^[A-Z]{3,}$/.test(heard)) return true
  if (rec.startsWith(heard) || heard.startsWith(rec)) return true
  let k = 0
  while (k < heard.length && k < rec.length && heard[k] === rec[k]) k++
  if (k >= 3) return true
  const d: number[][] = Array.from({ length: heard.length + 1 }, (_, x) => [x, ...Array(rec.length).fill(0)])
  for (let y = 1; y <= rec.length; y++) d[0][y] = y
  for (let x = 1; x <= heard.length; x++)
    for (let y = 1; y <= rec.length; y++)
      d[x][y] = Math.min(d[x - 1][y] + 1, d[x][y - 1] + 1, d[x - 1][y - 1] + (heard[x - 1] === rec[y - 1] ? 0 : 1))
  return d[heard.length][rec.length] <= 2
}

// ─── every mailed record the opt-out names, on any list (2026-11-30) ────────
// "Please remove PO Box 24159 (Harry & Elisabeth Thomas) and PO Box 24399
// (Delawarde Trust)": the strict + loose matches above only read a street
// address and only search the line's own list, and a contact is one record.
// This reads PO boxes and street addresses out of the sender's own words and
// finds them on EVERY list, by mailing address as well as house address. A
// hit is used only when it is one owner (one mailing address); a number that
// lands on different people in different towns is skipped unless their town
// or zip is in the message — never a guess between two.

const PO_BOX_IN_TEXT = /\b(?:P\.?\s*O\.?\s*BOX|POST\s+OFFICE\s+BOX|BOX)\s*#?\s*(\d{2,7})\b/gi
const STREET_SUFFIX_RE = /^(.*?\b(?:st|street|ave|avenue|dr|drive|rd|road|blvd|ct|court|ln|lane|pl|place|way|cir|circle|ter|terrace|pkwy|hwy))\b\.?/i

/** PO box numbers in free text: "PO Box 24159 and P.O. Box 24399" → ["24159", "24399"]. Bare "box 5" is ignored. */
export function poBoxesInText(text: string | null | undefined): string[] {
  const out = new Set<string>()
  const re = new RegExp(PO_BOX_IN_TEXT.source, "gi")
  let m: RegExpExecArray | null
  while ((m = re.exec(String(text ?? "")))) {
    const bare = !/^(?:P|POST)/i.test(m[0].trim())
    if (bare && m[1].length < 3) continue
    out.add(m[1])
  }
  return Array.from(out)
}

/** Every street address (number + name + street suffix) in free text, normalized. */
export function streetsInText(text: string | null | undefined): string[] {
  const out = new Set<string>()
  for (const line of String(text ?? "").split("\n")) {
    const re = new RegExp(STREET_IN_TEXT.source, "g")
    let m: RegExpExecArray | null
    while ((m = re.exec(line))) {
      const suffix = STREET_SUFFIX_RE.exec(m[0].trim())
      if (!suffix) continue
      const st = normStreet(suffix[1])
      if (/^\d+[A-Z]?\s+\S/.test(st)) out.add(st)
    }
  }
  return Array.from(out)
}

type NamedRow = OptOutRecord & { campaign_id: string | null }

/** Keep a group of hits only when it is one owner, or the message names the town / zip. */
function oneOwner(rows: NamedRow[], text: string): NamedRow[] {
  const key = (r: NamedRow) => `${normStreet(r.mail_address)}|${String(r.mail_zip ?? "").slice(0, 5) || normText(r.mail_city)}`
  if (new Set(rows.map(key)).size <= 1) return rows
  const t = normText(text)
  const named = rows.filter(r =>
    (r.mail_zip && t.includes(String(r.mail_zip).slice(0, 5))) ||
    (r.site_zip && t.includes(String(r.site_zip).slice(0, 5))) ||
    (r.mail_city && t.includes(normText(r.mail_city))) ||
    (r.site_city && t.includes(normText(r.site_city)))
  )
  return new Set(named.map(key)).size === 1 ? named : []
}

/**
 * Mailed records named in an opt-out's own words, across every STARTED list
 * (2026-12-03: a list loaded before its mailing is never read by intake). One
 * per property (the same house mailed on two lists counts once). Read-only.
 */
export async function findOptOutRecordsInText(sb: SupabaseClient, text: string | null | undefined): Promise<OptOutRecord[]> {
  const t = String(text ?? "")
  if (!t.trim()) return []
  const cols = `${RECORD_COLS}, campaign_id`
  const found: NamedRow[] = []
  const listIds = (await startedLists(sb)).map(l => l.id)
  if (!listIds.length) return []

  for (const box of poBoxesInText(t)) {
    const { data } = await sb.from("mail_records").select(cols).in("campaign_id", listIds).ilike("mail_address", `%box%${box}%`).limit(100)
    const exact = new RegExp(`\\bBOX\\s*#?\\s*${box}\\b`)
    found.push(...oneOwner(((data ?? []) as unknown as NamedRow[]).filter(r => exact.test(normText(r.mail_address))), t))
  }

  for (const street of streetsInText(t)) {
    const num = street.split(" ")[0]
    const [{ data: site }, { data: mail }] = await Promise.all([
      sb.from("mail_records").select(cols).in("campaign_id", listIds).eq("site_street_norm", street).limit(100),
      sb.from("mail_records").select(cols).in("campaign_id", listIds).ilike("mail_address", `${num} %`).limit(300),
    ])
    const rows = [
      ...((site ?? []) as unknown as NamedRow[]),
      ...((mail ?? []) as unknown as NamedRow[]).filter(r => normStreet(r.mail_address) === street),
    ]
    found.push(...oneOwner(rows, t))
  }

  const seen = new Set<string>()
  const out: OptOutRecord[] = []
  for (const r of found) {
    const k = r.parcel_number ? `apn:${normText(r.parcel_number)}` : `site:${normStreet(r.site_address)}|${normText(r.site_city)}`
    if (seen.has(k)) continue
    seen.add(k)
    const { campaign_id: _c, ...rec } = r
    out.push(rec)
  }
  return out
}

export interface OptOutRecord {
  id: string
  site_address: string | null
  site_city: string | null
  site_zip: string | null
  parcel_number: string | null
  owner_name: string | null
  mail_address: string | null
  mail_city: string | null
  mail_state: string | null
  mail_zip: string | null
  county: string | null
}

const RECORD_COLS = "id, site_address, site_city, site_zip, parcel_number, owner_name, mail_address, mail_city, mail_state, mail_zip, county"

interface LeadIdentity {
  id: string
  caller_phone: string | null
  email: string | null
  gmail_thread_id: string | null
  name: string | null
  property_address: string | null
  campaign_id: string | null
  mail_record_id: string | null
}

function clusterOr(lead: Pick<LeadIdentity, "id" | "caller_phone" | "email" | "gmail_thread_id">): string {
  const ors = [`id.eq.${lead.id}`]
  if (lead.caller_phone && !isAnonymousCaller(lead.caller_phone)) ors.push(`caller_phone.eq.${lead.caller_phone}`)
  if (lead.gmail_thread_id) ors.push(`gmail_thread_id.eq.${lead.gmail_thread_id}`)
  if (lead.email) ors.push(`email.ilike.${lead.email.toLowerCase()}`)
  return ors.join(",")
}

async function campaignScope(sb: SupabaseClient, campaignId: string | null): Promise<string | null> {
  if (!campaignId) return null
  const { data } = await sb.from("campaigns").select("id, parent_campaign_id, piece").eq("id", campaignId).maybeSingle()
  return mailSearchCampaignId((data as CampaignScopeLite | null) ?? null, campaignId)
}

/**
 * The loose opt-out match on the right list(s) (2026-12-03). The contact's own
 * letter list when it has started — as before. Otherwise (website number,
 * callback line, a campaign with no list such as MFM before January, or a
 * list that hasn't started) each STARTED list, newest first; a hit on a list
 * that isn't their letter's must also carry their surname, because a
 * house-number-and-first-letter guess on a list they never got a letter from
 * would block the wrong owner's mail. A list that hasn't started is never read.
 */
export async function fuzzyOptOutAcrossLists(
  sb: SupabaseClient,
  scope: string | null,
  heard: string | null,
  name: string | null,
  lists?: StartedList[]
): Promise<MailRecordLite | null> {
  if (!heard) return null
  const started = lists ?? (await startedLists(sb))
  if (scope && started.some(l => l.id === scope)) return fuzzyMailRecordForOptOut(sb, scope, heard)
  const surname = normSurname(name)
  if (!surname || surname.length < 3) return null
  for (const l of started) {
    const hit = await fuzzyMailRecordForOptOut(sb, l.id, heard)
    if (hit && ownerNameTokens(hit.owner_name).includes(surname)) return hit
  }
  return null
}

/** An opt-out still counts as a response to the letter (a removal) — credit it like any contact. */
async function creditQuietly(sb: SupabaseClient, leadId: string): Promise<void> {
  try {
    const { creditMailPerson } = await import("./mailCredit")
    await creditMailPerson(sb, leadId, { alert: false })
  } catch (e) {
    console.warn("[dnc] mail credit failed:", e instanceof Error ? e.message : String(e))
  }
}

/** Link the cluster to the mailed record the opt-out is about (exact match first, then the loose one). */
export async function matchOptOutAddress(
  sb: SupabaseClient,
  lead: LeadIdentity,
  heard: string | null,
  // Ryan's own DNC tap: he's on the card already — no "couldn't place" alert.
  announceMiss = true
): Promise<OptOutRecord | null> {
  // The strict match runs quietly: a miss it would announce ("Couldn't place
  // this address") waits for the looser opt-out match below, and goes out
  // only if that misses too.
  let held: HeldMailMatch | undefined
  if (!lead.mail_record_id) {
    try { held = (await autoLinkMailRecord(sb, lead.id, { alert: false }))?.held } catch (e) {
      console.warn("[dnc] mail auto-link failed:", e instanceof Error ? e.message : String(e))
    }
    const { data: again } = await sb.from("leads").select("mail_record_id").eq("id", lead.id).maybeSingle()
    lead.mail_record_id = (again?.mail_record_id as string | null) ?? null
  }
  if (!lead.mail_record_id) {
    const fuzzy = await fuzzyOptOutAcrossLists(sb, await campaignScope(sb, lead.campaign_id), heard ?? lead.property_address, lead.name)
    if (fuzzy) {
      await linkMailRecordToCluster(sb, lead, fuzzy.id, "auto_address", null, fuzzy.prior_pieces ?? null)
      lead.mail_record_id = fuzzy.id
      await creditQuietly(sb, lead.id)
    }
  }
  if (!lead.mail_record_id && held && announceMiss) {
    try { await releaseHeldMailMatch(sb, held) } catch (e) {
      console.warn("[dnc] unplaced-address alert failed:", e instanceof Error ? e.message : String(e))
    }
  }
  if (!lead.mail_record_id) return null
  const { data: rec } = await sb.from("mail_records").select(RECORD_COLS).eq("id", lead.mail_record_id).maybeSingle()
  return (rec as OptOutRecord | null) ?? null
}

export function dncListFields(rec: OptOutRecord | null, fallbackAddress: string | null, fallbackName: string | null) {
  if (!rec) return { site_address: fallbackAddress, owner_name: fallbackName }
  return {
    parcel_number: rec.parcel_number,
    owner_name: rec.owner_name ?? fallbackName,
    site_address: rec.site_address,
    site_city: rec.site_city,
    site_state: rec.site_address ? "CA" : null,
    site_zip: rec.site_zip,
    mail_address: rec.mail_address,
    mail_city: rec.mail_city,
    mail_state: rec.mail_state,
    mail_zip: rec.mail_zip,
    county: rec.county,
  }
}

export interface MarkDncResult {
  ok: boolean
  error?: string
  /** The mailed record the opt-out was matched to — the address the confirmation names. */
  record: OptOutRecord | null
  /** What they wrote / what triage heard, when no record matched. */
  heardAddress: string | null
  /** Every mailed record now off the list for this opt-out (record first, then others their message named). */
  records: OptOutRecord[]
  /** PO boxes / streets read from their message, for the alert when nothing matched. */
  heardInText: string[]
}

/**
 * Mark a contact do-not-contact: is_dnc + dead on every row of the cluster,
 * one dnc_list row carrying the matched mailed record's parcel / site /
 * mailing address, queued outreach halted. Idempotent. Alerts Telegram when
 * the flag can't be saved (10-08 → 11-03 it failed silently).
 */
export async function markContactDnc(
  sb: SupabaseClient,
  leadId: string,
  opts: {
    addedBy: "ai" | "ryan" | "system"
    heardAddress?: string | null
    reason?: string
    /** Their own words (email body without the quoted thread, text body). Every PO box / street in it is looked up on every list. */
    optOutText?: string | null
  }
): Promise<MarkDncResult> {
  const { data: lead } = await sb
    .from("leads")
    .select("id, caller_phone, email, gmail_thread_id, name, property_address, campaign_id, mail_record_id")
    .eq("id", leadId)
    .maybeSingle<LeadIdentity>()
  if (!lead) return { ok: false, error: "lead not found", record: null, heardAddress: null, records: [], heardInText: [] }
  const heard = extractStreetAddress(opts.heardAddress) ?? lead.property_address ?? null

  let record: OptOutRecord | null = null
  try {
    record = await matchOptOutAddress(sb, lead, heard, opts.addedBy !== "ryan")
  } catch (e) {
    console.warn("[dnc] address match failed:", e instanceof Error ? e.message : String(e))
  }

  // Everything their message names, on any list — PO boxes, mailing
  // addresses, a second owner in the same email (2026-11-30).
  const words = opts.optOutText ?? opts.heardAddress ?? null
  const heardInText = [...poBoxesInText(words).map(b => `PO Box ${b}`), ...streetsInText(words)]
  let named: OptOutRecord[] = []
  try {
    named = await findOptOutRecordsInText(sb, words)
  } catch (e) {
    console.warn("[dnc] named-address search failed:", e instanceof Error ? e.message : String(e))
  }
  const sameProperty = (a: OptOutRecord, b: OptOutRecord) =>
    a.id === b.id || (!!a.parcel_number && normText(a.parcel_number) === normText(b.parcel_number))
  const placedByNamed = !record && named.length > 0
  if (!record && named.length) record = named[0]
  const records = record ? [record, ...named.filter(n => !sameProperty(n, record as OptOutRecord))] : []

  const { data: rows, error } = await sb
    .from("leads")
    .update({ is_dnc: true, status: "dead", recommended_followup_date: null })
    .or(clusterOr(lead))
    .select("id")
  if (error) {
    const { sendTelegramAlert } = await import("./leads")
    await sendTelegramAlert(`⚠️ DNC flag NOT saved — lead ${leadId} (${lead.caller_phone ?? lead.email ?? "no contact"}): ${error.message}`).catch(() => {})
    return { ok: false, error: error.message, record, heardAddress: heard, records, heardInText }
  }
  const ids = (rows ?? []).map(r => r.id as string)
  if (!ids.includes(leadId)) ids.push(leadId)

  // One dnc_list row per contact; enrich it when the address is learned later.
  const { data: existing } = await sb.from("dnc_list").select("id, parcel_number").in("source_lead_id", ids).limit(1)
  if (!existing || existing.length === 0) {
    const { error: insErr } = await sb.from("dnc_list").insert({
      ...dncListFields(record, heard, lead.name),
      source_lead_id: leadId,
      reason: opts.reason ?? "requested",
      added_by: opts.addedBy,
    })
    if (insErr) console.warn(`[dnc] dnc_list insert failed for ${leadId}: ${insErr.message}`)
  } else if (record && !existing[0].parcel_number) {
    await sb.from("dnc_list").update(dncListFields(record, heard, lead.name)).eq("id", existing[0].id)
  }

  // The other properties their message named: one dnc_list row each (the
  // trigger copies it to `suppression`, which the mail scrub reads).
  for (const extra of records.slice(1)) {
    if (extra.parcel_number) {
      const { data: has } = await sb.from("dnc_list").select("id").eq("parcel_number", extra.parcel_number).limit(1)
      if (has && has.length) continue
    }
    const { error: xErr } = await sb.from("dnc_list").insert({
      ...dncListFields(extra, null, null),
      source_lead_id: leadId,
      reason: opts.reason ?? "requested",
      added_by: opts.addedBy,
    })
    if (xErr) console.warn(`[dnc] dnc_list insert (named property) failed for ${leadId}: ${xErr.message}`)
  }
  // Placed only from their words (no link on the card): show the house on the card.
  if (placedByNamed && record && !lead.property_address) {
    const line = optOutAddressLine(record)
    if (line) await sb.from("leads").update({ property_address: line }).or(clusterOr(lead))
  }

  try {
    const { haltOutreachForCluster } = await import("./leads")
    await haltOutreachForCluster(sb, { id: leadId, caller_phone: lead.caller_phone, email: lead.email, is_dnc: true })
  } catch (e) {
    console.warn(`[dnc] halt-outreach sweep failed for ${leadId}:`, e instanceof Error ? e.message : String(e))
  }
  return { ok: true, record, heardAddress: heard, records, heardInText }
}

/**
 * A DNC'd contact wrote back with a different address ("it's 22 Oak, not
 * 765"). Re-match on what they wrote; when it lands on one mailed record,
 * relink the cluster and move the dnc_list row to it. Returns the new record.
 */
export async function correctOptOutAddress(sb: SupabaseClient, leadId: string, text: string): Promise<OptOutRecord | null> {
  const { data: lead } = await sb
    .from("leads")
    .select("id, caller_phone, email, gmail_thread_id, name, property_address, campaign_id, mail_record_id")
    .eq("id", leadId)
    .maybeSingle<LeadIdentity>()
  if (!lead) return null
  const heard = extractStreetAddress(text)
  if (!heard) return null
  const own = await campaignScope(sb, lead.campaign_id)
  // Started lists only (2026-12-03): their own letter's list when it has
  // started, else every started list (exact), never one that hasn't.
  const lists = await startedLists(sb)
  const scope = own && lists.some(l => l.id === own) ? own : null
  const { suggestMailRecord } = await import("./mailMatch")
  const exact = await suggestMailRecord(sb, { campaignId: scope, propertyAddress: heard, name: null, lists: scope ? undefined : lists })
  const rec = exact.record ?? (await fuzzyOptOutAcrossLists(sb, scope, heard, lead.name, lists))
  if (!rec || rec.id === lead.mail_record_id) return null
  await linkMailRecordToCluster(sb, lead, rec.id, "auto_address", null, rec.prior_pieces ?? null)
  await creditQuietly(sb, lead.id)
  const { data: full } = await sb.from("mail_records").select(RECORD_COLS).eq("id", rec.id).maybeSingle()
  const record = (full as OptOutRecord | null) ?? null
  const { data: rows } = await sb.from("leads").select("id").or(clusterOr(lead))
  const ids = (rows ?? []).map(r => r.id as string)
  const { data: existing } = await sb.from("dnc_list").select("id").in("source_lead_id", ids.length ? ids : [leadId]).limit(1)
  if (existing && existing.length) {
    await sb.from("dnc_list").update(dncListFields(record, heard, lead.name)).eq("id", existing[0].id)
  } else {
    await sb.from("dnc_list").insert({ ...dncListFields(record, heard, lead.name), source_lead_id: leadId, reason: "requested", added_by: "ai" })
  }
  await sb.from("leads").update({ property_address: record?.site_address ? [record.site_address, record.site_city].filter(Boolean).join(", ") : heard }).or(clusterOr(lead))
  return record
}

/** "765 N Branciforte Ave, Santa Cruz" */
export function optOutAddressLine(rec: Pick<OptOutRecord, "site_address" | "site_city"> | null): string | null {
  if (!rec?.site_address) return null
  return [rec.site_address, rec.site_city].filter(Boolean).join(", ")
}

/**
 * Telegram lines for an opt-out: every property now off the mailing list, or
 * what their message named when nothing matched. HTML-escaped ("Harry &
 * Elisabeth" would break parse_mode HTML).
 */
export function optOutMailLines(out: Pick<MarkDncResult, "records" | "heardInText">, blockedNote = ""): string {
  const esc = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
  const lines = (out.records ?? [])
    .map(r => {
      const line = optOutAddressLine(r)
      return line ? esc(r.owner_name ? `${line} (${r.owner_name})` : line) : null
    })
    .filter((l): l is string => !!l)
  if (lines.length === 1) return `🏠 Off the mailing list: ${lines[0]}`
  if (lines.length > 1) return [`🏠 Off the mailing list (${lines.length} properties):`, ...lines.map(l => `• ${l}`)].join("\n")
  const heard = out.heardInText?.length ? `\nThey wrote: ${esc(out.heardInText.join(" · "))}, not found on any list.` : ""
  return `⚠️ No mailed address matched${blockedNote} — mail NOT blocked until we know the address.${heard}\nFix it with “Link mailed record” on the card.`
}

/** True when the Reply Planner draft is the opt-out confirmation (moment hard_no_optout). */
export async function isOptOutConfirmationDraft(sb: SupabaseClient, draftId: string | null | undefined): Promise<boolean> {
  if (!draftId) return false
  const { data } = await sb.from("reply_drafts").select("plan_json").eq("id", draftId).maybeSingle()
  const plan = (data?.plan_json ?? null) as { moment?: string } | null
  return plan?.moment === "hard_no_optout"
}
