import type { AlertSubject } from "./alertSubject"
import { createClient, type SupabaseClient } from "@supabase/supabase-js"
import { sidecarHeaders } from "./sidecar"
import emailCampaigns from "@/config/email-campaigns.json"
import { isAnonymousCaller, contactPhone } from "./anonymous"
import { CARD_LINE } from "./card-line"
import { LEAD_MOMENT_RUBRIC, isLeadMoment } from "@/lib/reply/moments"
import { completeText, extractJsonObject, hasLlmKey, SONNET } from "./llm"
import { autoLinkMailRecord, mailRecordSiteLine } from "./mailMatch"
import { OWED_PREFIX } from "./next-touch"
import { pacificDate, pacificDatePlusDays } from "@/lib/pacificDate"
import { parseAnalyzedAppointment, type AnalyzedAppointment } from "@/lib/appointmentTime"
import { reachNumber } from "./leadPhones"
import { WARM_LINE, applyWarmLine } from "./warmLine"

const BASE_CAMPAIGN_MAP: Record<string, string> = {
  "+16504364279": "MFM-A",
  "+16506803671": "MFM-B",
  // Outbound caller-ID number used by /api/leads/call. Listed here so that
  // when a lead dials it back (or texts it), the voice/sms webhooks resolve
  // a campaign label and don't mis-bucket the row as "Unknown". Twilio
  // console must point this number's Voice + Messaging webhooks at
  // /api/leads/voice and /api/leads/sms.
  "+16502043247": "Outbound",
  // The lrghomes.com website line (Twilio "Website (lrghomes.com)"). Was
  // the Google Ads landing-page number until Ryan stopped running Ads
  // (2026-10-27); historical rows keep source "Google" / google_ads.
  // Inbound voice + SMS get source_type=website and NO automatic drip
  // (see voice/sms route handlers).
  "+16506703914": "Website",
  // Legacy response lines ported in from Google Voice (Twilio shows them
  // created 2026-07-27) — the numbers printed on Ryan's old mailer campaigns
  // and agent marketing over the years. Ryan (2026-09-22): one universal
  // label for all of them. "Legacy DM" is the label the Google Voice email
  // ingest already gave every lead that came through these same lines
  // before the port (app/api/leads/email/route.ts), so pre- and post-port
  // history reads as one bucket. Not campaign-attributed (resolveCampaignId
  // returns null) — the specific mailer is long gone. Long-tail numbers: a
  // postcard can ring years after the send.
  // Which Google Voice mailbox each line belonged to (mapped from the GV
  // text-forward sender addresses `<gv line>.<sender>.<hash>@txt.voice.
  // google.com` still in those inboxes) — kept for forensics only:
  //   341-9402 ryansvg@ · 365-4925 ryansvj@ · 357-3835 ryansvr@ (Glenda
  //   McGovern's letter) · 357-3440 ryansva@ · 418-6294 ryansvb@ ·
  //   337-2785 / 418-8450 ryansvc@/ryansvd@ (no forwards left to tell apart).
  "+14083372785": "Legacy DM",
  "+14083419402": "Legacy DM",
  "+14083573440": "Legacy DM",
  "+14083573835": "Legacy DM",
  "+14083654925": "Legacy DM",
  // NOO Q4 2026 — absentee-owner SFR mailer (Ryan 2026-10-08). Reuses the
  // ported ryansvb@ line (418-6294): zero inbound in the 9 months before,
  // caller-ID test to Ryan's cell showed no spam label.
  //
  // A/B piece split (Ryan 2026-10-12, briefs/BRIEF_NOO_Q4_AB_PLUMBING_
  // 2026-10-12.md): piece A (bullets) prints 418-6294, piece B (prose)
  // prints 418-8450 — the idle ported ryansvc@/ryansvd@ line, previously
  // bucketed as "Legacy DM". The dialed line decides the piece; each label
  // resolves to its own child campaigns row (source_label NOO-Q4-2026-A /
  // -B, parent_campaign_id = NOO Q4 2026) via lib/campaigns.ts. The
  // legacy "NOO-Q4-2026" label still resolves (the parent row keeps it)
  // for rows written before the split. Mailboxes: ryansvx@ (A) and
  // ryansvy@ (B) on the campaigns@ hub (config/email-campaigns.json).
  "+14084186294": "NOO-Q4-2026-A",
  "+14084188450": "NOO-Q4-2026-B",
  // Office/administrative lines (same port): ryan@'s Google Voice number and
  // info@'s. info@ had 408-337-6857 until Nov 2025 (released when the seat
  // was reassigned), then 408-493-0632 from Mar 2026 — that is the line that
  // ported. See OFFICE_NUMBERS below: callers here are business contacts /
  // returning outreach, never fresh direct-mail leads.
  "+14084585442": "Office — Ryan",
  "+14084930632": "Office — Info",
}

// Administrative lines: log + forward + voicemail like every other number, but
// NEVER stamp a fresh drip cadence — a caller to an office line is responding
// to email outreach or existing business, and auto-enrolling them in the
// direct-mail drip would text mailer follow-ups at vendors/agents/clients.
const BASE_OFFICE_NUMBERS: readonly string[] = [CARD_LINE, "+14084930632"]
// The business-card line ("Office — Ryan") — lib/card-line.ts, re-exported.
export { CARD_LINE }

// Lines whose campaign label WINS over the cluster's inherited source. The
// intake routes normally keep a returning caller in their original campaign
// bucket (so Campaign Performance never flips a cluster). Ryan 2026-10-08:
// a prior MFM / Legacy caller who dials a NOO Q4 2026 line is responding
// to the NEW mailer — the new event row takes this line's label (earlier
// rows keep theirs, so the card shows both campaigns), and the cluster
// counts for both campaigns. Both A/B lines (418-6294 = A, 418-8450 = B).
const BASE_SOURCE_OVERRIDE_NUMBERS: readonly string[] = ["+14084186294", "+14084188450"]
// Reused lines (2026-12-03): MFM-A / MFM-B print again on MF January 2027.
// They are not in SOURCE_OVERRIDE_NUMBERS: they override only once a campaign
// declaring their label (campaigns.line_label) has started — see
// lineLabelCampaign in lib/campaigns. Before that first drop the intake is
// exactly today's: a returning caller keeps their inherited source.

// Lines where Jackie answers the calls Ryan misses (Ryan, 2026-11-03: no more
// coin flip): every number printed on mail — NOO Q4 A/B, MFM-A/B, and the
// Legacy DM lines ported from Google Voice. Her script assumes the caller
// got something in the mail, so the website, outbound, office and agents
// lines stay on voicemail. 408-337-2785 is Legacy DM but is the Jackie test
// line (its webhook is /api/voice-test/twiml), so it isn't listed.
const BASE_JACKIE_LINES: readonly string[] = [
  "+14084186294", "+14084188450", // NOO Q4 2026 A / B
  "+16504364279", "+16506803671", // MFM-A / MFM-B
  "+14083419402", "+14083573440", "+14083573835", "+14083654925", // Legacy DM
]

// The warm letter line (Warm January 2027, lib/warmLine.ts): while
// config/warm-line.json `active` is false these four tables are exactly the
// base ones above. Active → 408-493-0632 is labelled WARM-JAN-2027, leaves
// OFFICE_NUMBERS and joins SOURCE_OVERRIDE_NUMBERS + JACKIE_LINES, i.e. it is
// routed like the other mailer lines.
const LINES = applyWarmLine(WARM_LINE, {
  campaignMap: BASE_CAMPAIGN_MAP,
  officeNumbers: [...BASE_OFFICE_NUMBERS],
  jackieLines: [...BASE_JACKIE_LINES],
  overrideNumbers: [...BASE_SOURCE_OVERRIDE_NUMBERS],
})
export const CAMPAIGN_MAP: Record<string, string> = LINES.campaignMap
export const OFFICE_NUMBERS = new Set(LINES.officeNumbers)
export const SOURCE_OVERRIDE_NUMBERS = new Set(LINES.overrideNumbers)
export const JACKIE_LINES: ReadonlySet<string> = new Set(LINES.jackieLines)

// The labels those lines carry (their CAMPAIGN_MAP values). An email alias
// whose config/email-campaigns.json source is one of these labels is an
// override intake too (ryansvx@ = NOO-Q4-2026-A, ryansvy@ = -B), so the
// phone and email sides stay in sync by construction — add a number above
// and its alias follows.
export const SOURCE_OVERRIDE_LABELS: ReadonlySet<string> = new Set(
  Array.from(SOURCE_OVERRIDE_NUMBERS).map((n) => CAMPAIGN_MAP[n]).filter((l): l is string => !!l)
)
export function isSourceOverrideLabel(source: string | null | undefined): boolean {
  return !!source && SOURCE_OVERRIDE_LABELS.has(source)
}

// A response on a NOO Q4 line/alias comes back as New (brief
// BRIEF_TRIAGE_SONNET_DEDUPE_MATCHLINK_2026-10-21 §6, Ryan's 10/21 live
// test): +19492438530 called 418-6294, had called the MFM-A line in May and
// that cluster was dead + junk, so the new row inherited status "dead" and
// the card was buried under the Dead filter. Ryan's rule: a response to the
// new letter is a new lead. Scope is ONLY override intakes; legacy lines keep
// today's inheritance. DNC wins: a cluster with any is_dnc row keeps today's
// behaviour entirely. Drip-stamp inheritance is untouched by this decision.
// The reset is for history from BEFORE the letter: once the person has
// already answered a NOO Q4 line/alias, their next call / text / email keeps
// the status they have (2026-11-05: a seller's follow-up texts on the same
// letter dropped her back to New, and the daily digest moved her to Active
// twice).
export const RESET_TO_NEW_SUFFIX = " (returning caller, reset to New)"

export interface IntakeStatusInput {
  /** The dialed line / emailed alias is a SOURCE_OVERRIDE line or label. */
  override: boolean
  /** A prior inbound row exists for this caller / sender (the cluster). */
  hasPriorRow: boolean
  /** What the cluster's latest inbound row would hand the new row. */
  inheritedStatus: LeadStatus
  /** That row's source label — an override label means they already answered this letter. */
  priorSource?: string | null
  /** Any row in the cluster has is_dnc = true (see clusterHasDnc). */
  clusterDnc: boolean
  /**
   * Reused lines (2026-12-03): the caller's latest inbound row is already in
   * the started campaign's family — same letter, keep their status. Labels
   * can't tell (MFM-A was April's label too), so the line override passes
   * this instead of relying on priorSource.
   */
  alreadyAnswered?: boolean
}

export interface IntakeStatusDecision {
  status: LeadStatus
  /** `false` = write is_junk = false on the new row; undefined = leave it alone. */
  isJunk: false | undefined
  /** A returning caller was reset to New — append RESET_TO_NEW_SUFFIX to the alert. */
  reset: boolean
}

/** Pure: what status / is_junk the new intake row gets. */
export function resolveIntakeStatus(input: IntakeStatusInput): IntakeStatusDecision {
  if (!input.override || !input.hasPriorRow || input.clusterDnc || isSourceOverrideLabel(input.priorSource) || input.alreadyAnswered) {
    return { status: input.inheritedStatus, isJunk: undefined, reset: false }
  }
  return { status: "new", isJunk: false, reset: input.inheritedStatus !== "new" }
}

/**
 * Does any row sharing this cluster key carry is_dnc = true? Same key
 * cascade as the cluster lookups (phone → gmail thread → email); anonymous
 * placeholder phones are never a key. False on a query error (the DNC
 * check must never block an intake).
 */
export async function clusterHasDnc(
  sb: SupabaseClient,
  keys: { caller_phone?: string | null; email?: string | null; gmail_thread_id?: string | null }
): Promise<boolean> {
  const ors: string[] = []
  if (keys.caller_phone && !isAnonymousCaller(keys.caller_phone)) ors.push(`caller_phone.eq.${keys.caller_phone}`)
  if (keys.gmail_thread_id) ors.push(`gmail_thread_id.eq.${keys.gmail_thread_id}`)
  if (keys.email) ors.push(`email.eq.${keys.email.toLowerCase()}`)
  if (!ors.length) return false
  const { data, error } = await sb.from("leads").select("id").or(ors.join(",")).eq("is_dnc", true).limit(1)
  if (error) {
    console.warn("[intake] cluster DNC check failed:", error.message)
    return false
  }
  return !!data?.length
}

/**
 * The name this person already carries on another of their rows (newest
 * first), or null. A blank row takes this before a model's guess: the model
 * re-reads the whole conversation, so it brings back a mishearing the mailing
 * list already corrected — a seller's follow-up texts came in as the misheard
 * surname after her call row had been respelled (2026-11-05).
 */
export async function knownClusterName(
  sb: SupabaseClient,
  row: { id: string; caller_phone?: string | null; email?: string | null }
): Promise<string | null> {
  const ors: string[] = []
  if (row.caller_phone && !isAnonymousCaller(row.caller_phone)) ors.push(`caller_phone.eq.${row.caller_phone}`)
  if (row.email) ors.push(`email.eq.${row.email.toLowerCase()}`)
  if (!ors.length) return null
  const { data, error } = await sb
    .from("leads")
    .select("name")
    .or(ors.join(","))
    .neq("id", row.id)
    .not("name", "is", null)
    .order("created_at", { ascending: false })
    .limit(20)
  if (error) {
    console.warn("[leads] cluster name lookup failed:", error.message)
    return null
  }
  return (data ?? []).map((r) => (r.name as string | null)?.trim() || "").find((n) => n && !isPlaceholderName(n)) || null
}

// Inbound calls/SMS to this number are almost always a lead returning Ryan's
// outreach, not a fresh intake. The voice + sms webhooks dedup against the
// existing lead group instead of starting a new drip cycle.
export const OUTBOUND_TWILIO_NUMBER = "+16502043247"

// Website inbound number (lrghomes.com) — drives source_type=website in the
// voice/sms webhooks. No drip is stamped on intake: a caller off the site
// may be an agent or a curious visitor, not a seller.
export const WEBSITE_NUMBER = "+16506703914"

// Ryan's cell — every inbound call forwards here, and it is the number that
// texts the campaign lines during testing. Owned for the same reason as the
// Twilio lines: traffic from it is never a prospect.
export const FORWARD_TO = "+14085006293"

// Every phone number WE own on the Twilio account. A webhook whose `From` is
// one of these is our own infrastructure talking to itself, never a lead.
//
// 2026-09-03: the landing page sends a "🔔 NEW LEAD" alert SMS from the Google
// Ads number to the Office — Info line. /api/leads/sms had no sender check, so
// it ingested that alert as an inbound lead whose caller_phone was our own
// landing-page number. Clicking Call then dialed ourselves — Ryan reached the
// LRG voicemail greeting and the outbound leg logged a SECOND self-lead on the
// outbound caller-ID number. 33 rows across 4 of our numbers had accumulated
// this way.
//
// CAMPAIGN_MAP holds the lead-facing lines (OFFICE_NUMBERS and the outbound
// caller-ID line are keys there too); the agents line is owned by the
// email-campaign stack (app/api/campaign/voice) and isn't in that map, so it
// is listed explicitly, as is Ryan's forward-to cell. Keep in sync with the
// Twilio console.
//
// 2026-10-12: this is the ONE owned-number list. app/api/leads/email/route.ts
// used to keep a parallel `LRG_OWN_NUMBERS` (CAMPAIGN_MAP + FORWARD_TO) for
// the quoted-mailer phone filter and the Google Voice self-text guard; it
// now calls isOwnedNumber() (tests/owned-numbers.unit.test.ts pins that the
// old membership is still covered).
export const AGENTS_LINE_NUMBER = "+16509104007"
// Ryan's own non-Twilio numbers. 650-691-8079 is his old personal Google
// Voice line — his April 2026 test calls to the mailer lines from it became a
// 9-row "lead" (removed 2026-11-05).
const RYAN_PERSONAL_NUMBERS: readonly string[] = ["+16506918079"]
const OWNED_NUMBER_LIST: readonly string[] = [
  ...Object.keys(CAMPAIGN_MAP),
  AGENTS_LINE_NUMBER,
  FORWARD_TO,
  ...RYAN_PERSONAL_NUMBERS,
]
export const OWNED_NUMBERS: ReadonlySet<string> = new Set(OWNED_NUMBER_LIST)
// Compared on the last 10 digits so unformatted variants ("6506703914",
// "1 650-670-3914") match the E.164 form Twilio normally sends.
const last10 = (n: string): string => n.replace(/\D/g, "").slice(-10)
const OWNED_LAST10: ReadonlySet<string> = new Set(OWNED_NUMBER_LIST.map(last10))

// Env-provided lines, read at call time (no env is needed at module init /
// build): TWILIO_NUMBER is the click-to-call caller ID (getTwilioNumber), and
// LRG_OWN_NUMBERS is an optional comma-separated list for a line that was
// bought on Twilio but not yet added to CAMPAIGN_MAP — a redeploy-free guard.
function envOwnedLast10(): string[] {
  const raw = [process.env.TWILIO_NUMBER, process.env.LRG_OWN_NUMBERS]
    .filter((v): v is string => !!v && v.trim() !== "")
    .join(",")
  if (!raw) return []
  return raw
    .split(",")
    .map((n) => last10(n))
    .filter((d) => d.length === 10)
}

// True when a phone number is one of our own lines (Twilio numbers, Ryan's
// cell, env-provided extras). Webhook callers must drop the event rather than
// write a lead row; the email route skips such numbers when it pulls a
// callback number out of a reply that quotes our mailer.
export function isOwnedNumber(raw: string | null | undefined): boolean {
  if (!raw) return false
  const d = String(raw).replace(/\D/g, "")
  if (d.length < 10) return false
  const tail = d.slice(-10)
  return OWNED_LAST10.has(tail) || envOwnedLast10().includes(tail)
}

// Phase 7C-may8 Bug 6: explicit STOP keywords flag the lead DNC and kill the
// drip. DNC_KEYWORDS is the reference list; the matching in isDncMessage is
// deliberately NOT a blanket substring scan — see the comment there.
export const DNC_KEYWORDS = [
  "stop",
  "unsubscribe",
  "do not contact",
  "remove me",
  "opt out",
] as const

// Decide whether an inbound message is a Do-Not-Contact / opt-out request.
//
// A blanket substring match killed real leads: "I'll stop by Tuesday", "the
// bus stop", "don't stop reaching out" all contain "stop". So:
//   - "stop"        → opt-out only when the whole message IS "stop", or
//                     "stop" is aimed at the contact ("stop texting me")
//   - "unsubscribe" → unambiguous; match as a whole word anywhere
//   - multi-word phrases ("do not contact", "remove me", "opt out") →
//     match as a whole phrase anywhere, word-bounded so e.g. "adopt
//     outside" does not trip "opt out"
export function isDncMessage(text: string | null | undefined): boolean {
  if (!text) return false
  const normalized = text.toLowerCase().trim()
  if (!normalized) return false
  // Whole message is a bare single-word opt-out (allow trailing punctuation).
  const bare = normalized.replace(/[.!?,\s]+$/, "")
  if (bare === "stop" || bare === "unsubscribe") return true
  if (/\bunsubscribe\b/.test(normalized)) return true
  // "stop" only counts when it's aimed at the contact channel itself.
  if (/\bstop\s+(texting|contacting|messaging|calling|emailing|mailing|reaching|sending)\b/.test(normalized)) {
    return true
  }
  // Unambiguous multi-word opt-out phrases, word-bounded.
  for (const phrase of ["do not contact", "remove me", "opt out"]) {
    if (new RegExp(`\\b${phrase.replace(/ /g, "\\s+")}\\b`).test(normalized)) return true
  }
  return false
}

// Phase 7C-may8 Bug 5: mobile-home / lot detection. Direct mail and Google
// Ads pull in addresses like "123 Main St Lot 191" — those are mobile homes
// in a park, not deals Ryan wants. Match "lot" followed by digits anywhere
// in the address or message body.
export function isMobileHome(text: string | null | undefined): boolean {
  if (!text) return false
  return /\blot\s+\d+/i.test(text)
}

// Mailers also list one email address per campaign that route through
// Gmail Push → Pub/Sub → /api/leads/email and land in the same `leads`
// table as their phone-number siblings. Source of truth lives in
// config/email-campaigns.json; both the watch-setup and watch-renewal
// scripts read the same file. To add a mailbox, run:
//   node scripts/add-email-mailbox.mjs <email> <campaign-label>
//
// Email mailboxes share campaign labels with their phone-number siblings
// (e.g. ryansvg@lrghomes.com → MFM-A, same bucket as +16504364279) so a
// customer who calls *and* emails surfaces under one unified campaign in
// reporting.
export interface EmailCampaign {
  source: string
  source_type: string
  /** Set when this address is an alias delivering into another real mailbox (campaigns@ hub). */
  mailbox?: string
  note?: string
}

const UNKNOWN_EMAIL_CAMPAIGN: EmailCampaign = { source: "Unknown", source_type: "direct_mail" }

export const EMAIL_CAMPAIGN_MAP: Record<string, EmailCampaign> =
  emailCampaigns as Record<string, EmailCampaign>

export function getEmailCampaign(emailAddress: string | null | undefined): EmailCampaign {
  if (!emailAddress) return UNKNOWN_EMAIL_CAMPAIGN
  return EMAIL_CAMPAIGN_MAP[emailAddress.toLowerCase()] || UNKNOWN_EMAIL_CAMPAIGN
}

// Aliases (2026-10-12). A map entry with `mailbox` is an alias that delivers
// into that real Workspace account; the account is the only thing the
// service account can impersonate or register a Gmail watch on. The address a
// message was sent TO decides the campaign label, so one real mailbox can
// host every mailer address (campaigns@ hub, one alias per campaign / A-B side).
export function resolveMailbox(address: string | null | undefined): string | null {
  if (!address) return null
  const a = address.toLowerCase()
  const entry = EMAIL_CAMPAIGN_MAP[a]
  return (entry?.mailbox || a).toLowerCase()
}

/** Real mailboxes to impersonate / watch — map keys minus aliases, deduped. */
export function watchedMailboxes(): string[] {
  const out = new Set<string>()
  for (const [addr, entry] of Object.entries(EMAIL_CAMPAIGN_MAP)) out.add((entry.mailbox || addr).toLowerCase())
  return Array.from(out)
}

/** Addresses (aliases + the mailbox itself) that deliver into `mailbox`. */
export function addressesForMailbox(mailbox: string): string[] {
  const mb = mailbox.toLowerCase()
  return Object.entries(EMAIL_CAMPAIGN_MAP)
    .filter(([addr, entry]) => (entry.mailbox || addr).toLowerCase() === mb)
    .map(([addr]) => addr.toLowerCase())
}

const ADDR_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi

/**
 * Which mapped address was this message sent to? Checks the envelope-ish
 * headers first (Delivered-To is the alias for alias-addressed mail), then
 * To / Cc / X-Original-To. Falls back to the mailbox's own entry. Returns the
 * address plus its campaign so callers stamp `email:<address>` and replies
 * go back out as that address.
 */
export function resolveRecipientCampaign(
  headers: { name?: string | null; value?: string | null }[] | undefined,
  mailbox: string
): { address: string; campaign: EmailCampaign } {
  const mb = mailbox.toLowerCase()
  const candidates = new Set(addressesForMailbox(mb))
  const order = ["delivered-to", "x-original-to", "to", "cc", "x-forwarded-to"]
  for (const want of order) {
    for (const h of headers || []) {
      if ((h.name || "").toLowerCase() !== want) continue
      for (const m of (h.value || "").match(ADDR_RE) || []) {
        const a = m.toLowerCase()
        if (candidates.has(a) && EMAIL_CAMPAIGN_MAP[a]) return { address: a, campaign: EMAIL_CAMPAIGN_MAP[a] }
      }
    }
  }
  return { address: mb, campaign: getEmailCampaign(mb) }
}

export function getEmailCampaignSource(emailAddress: string | null | undefined): string {
  return getEmailCampaign(emailAddress).source
}

// Reverse lookup: source label → owning mailbox email. Used by the
// /api/leads/sync-email proxy to know which mailbox the gog CLI should
// impersonate when pulling a Gmail thread (the thread record only exists
// in the inbox where the email landed).
export function getMailboxForSource(source: string | null | undefined): string | null {
  if (!source) return null
  for (const [address, campaign] of Object.entries(EMAIL_CAMPAIGN_MAP)) {
    if (campaign.source === source) return (campaign.mailbox || address).toLowerCase()
  }
  return null
}

// RFC 2047 encoded-word for an email header value. Email headers must be
// 7-bit ASCII — a raw UTF-8 character (em-dash, curly quote) dropped straight
// into a `Subject:` line renders as mojibake ("Ã¢Â€Â"") in the recipient's
// client. Plain-ASCII values pass through untouched so the wire stays
// human-readable for the common case. Used by every buildRawEmail().
export function encodeEmailHeader(value: string): string {
  if (/^[\x00-\x7F]*$/.test(value)) return value
  return `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`
}

// getGmailClient lives in lib/gmail.ts (2026-11-10): keeping the googleapis
// import out of this file spares every route that imports lib/leads its
// cold-start cost. Do not re-export it from here.

// Normalize a free-form phone string to E.164. Inputs like "(555) 123-4567",
// "555.123.4567", "5551234567", "+1 555-123-4567", and "1 555 123 4567" all
// produce "+15551234567". 11-digit non-1 country codes pass through with a
// "+" prefix. Anything we can't normalize is returned trimmed so the caller
// can log/raise rather than silently overwriting with junk.
export function normalizePhone(raw: string | null | undefined): string {
  if (!raw) return ""
  const digits = String(raw).replace(/\D/g, "")
  if (digits.length === 10) return `+1${digits}`
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`
  if (digits.length >= 10 && digits.length <= 15) return `+${digits}`
  return String(raw).trim()
}

// Blocked / withheld caller-ID detection lives in lib/anonymous.ts (a
// dependency-free module — this file pulls in googleapis and can't be
// bundled client-side). Imported for internal use here + re-exported so
// existing `@/lib/leads` importers keep working.
export { isAnonymousCaller }

// FORWARD_TO (Ryan's cell) is declared above, next to the other owned
// numbers, because OWNED_NUMBERS is built from it at module init.

// Outbound Twilio number used as caller ID for click-to-call relays
// (`/api/leads/call` + `/api/leads/call/bridge`). Throws on missing so a
// misconfigured env doesn't silently fall back and surprise the lead.
export function getTwilioNumber(): string {
  // Defensive trim — `echo "..." | vercel env add` ships a trailing newline
  // which then ends up inside `callerId="…"` in TwiML and breaks Twilio.
  const n = process.env.TWILIO_NUMBER?.trim()
  if (!n) throw new Error("TWILIO_NUMBER must be set")
  return n
}

// The verified US A2P 10DLC messaging service ("Low Volume Mixed", campaign
// VERIFIED). Every line we text FROM must sit in its sender pool or carriers
// drop the message AFTER the API accepted it (status "undelivered", error
// 30034) — verified 2026-09-22 with a probe from 408-357-3835: Twilio said
// "accepted", the text never arrived. So pool membership is checked up
// front (read-only, cached) rather than inferred from a rejection.
export const A2P_MESSAGING_SERVICE_SID = "MG70a9310fb28d0aa7926e87a5e3941c2b"
export function getMessagingServiceSid(): string {
  return process.env.TWILIO_MESSAGING_SERVICE_SID?.trim() || A2P_MESSAGING_SERVICE_SID
}

let senderPoolCache: { at: number; numbers: Set<string> } | null = null
const SENDER_POOL_TTL_MS = 10 * 60 * 1000

// Numbers registered under the A2P campaign (the messaging service's sender
// pool). Null when Twilio can't be reached — callers must then treat every
// non-default line as unregistered rather than risk a 30034 drop.
export async function getSenderPool(): Promise<Set<string> | null> {
  if (senderPoolCache && Date.now() - senderPoolCache.at < SENDER_POOL_TTL_MS) return senderPoolCache.numbers
  const sid = process.env.TWILIO_ACCOUNT_SID
  const token = process.env.TWILIO_AUTH_TOKEN
  if (!sid || !token) return null
  try {
    const auth = Buffer.from(`${sid}:${token}`).toString("base64")
    const res = await fetch(
      `https://messaging.twilio.com/v1/Services/${getMessagingServiceSid()}/PhoneNumbers?PageSize=100`,
      { headers: { Authorization: `Basic ${auth}` }, cache: "no-store" }
    )
    if (!res.ok) {
      console.error(`[sender-pool] Twilio ${res.status} listing the messaging service sender pool`)
      return null
    }
    const json = (await res.json()) as { phone_numbers?: { phone_number?: string }[] }
    const numbers = new Set((json.phone_numbers ?? []).map((p) => p.phone_number ?? "").filter(Boolean))
    senderPoolCache = { at: Date.now(), numbers }
    return numbers
  } catch (e) {
    console.error("[sender-pool] fetch threw:", e instanceof Error ? e.message : String(e))
    return null
  }
}

// Which of OUR lines should a text to this lead come from? The one they
// last contacted. A lead who texted the mailer number on their postcard
// and got a reply from a different number sees a stranger (Ryan,
// 2026-09-22, Glenda McGovern: she texted 408-357-3835, the reply came from
// 650-204-3247). Inbound rows carry the line they hit in `twilio_number`;
// "email:<mailbox>" markers and anything we don't own are skipped. Null
// when the lead has never texted/called a line (the default line is used).
export async function resolveReplyLine(
  sb: SupabaseClient,
  phone: string
): Promise<string | null> {
  const { data } = await sb
    .from("leads")
    .select("twilio_number")
    .eq("caller_phone", phone)
    .not("twilio_number", "is", null)
    .order("created_at", { ascending: false })
    .limit(10)
  for (const row of data ?? []) {
    const n = typeof row.twilio_number === "string" ? row.twilio_number.trim() : ""
    if (!n.startsWith("+")) continue
    if (!isOwnedNumber(n)) continue
    return n
  }
  return null
}

// One warning per line per process — the fallback works, but Ryan should
// know a line isn't in the A2P pool so replies from it aren't landing.
const replyLineWarned = new Set<string>()

export interface TwilioSmsResult {
  sid: string | null
  from: string
  fellBack: boolean
}

// Send one SMS through the A2P messaging service, from `preferredFrom`
// (the line the lead contacted) when that line is registered in the
// service's sender pool, otherwise from the default outbound line so the
// text still lands. A synchronous Twilio rejection of the preferred line
// (21712 / 21606) also falls back. Throws on any other failure.
//
// `strictFrom` (Relationships Card #, 2026-10-26): send from `preferredFrom`
// or not at all — throws when the line is missing, not in the sender pool,
// the pool is unreadable, or Twilio rejects it. A text to an agent from the
// default line would show them a stranger's number.
export async function sendTwilioSms(args: {
  to: string
  body: string
  preferredFrom?: string | null
  strictFrom?: boolean
  statusCallback?: string
}): Promise<TwilioSmsResult> {
  const sid = process.env.TWILIO_ACCOUNT_SID
  const token = process.env.TWILIO_AUTH_TOKEN
  if (!sid || !token) throw new Error("TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN must be set")
  if (args.strictFrom && !args.preferredFrom) throw new Error("strictFrom needs a preferredFrom line")
  const defaultFrom = getTwilioNumber()
  const service = getMessagingServiceSid()
  const auth = Buffer.from(`${sid}:${token}`).toString("base64")

  let preferred = args.preferredFrom && args.preferredFrom !== defaultFrom ? args.preferredFrom : null
  if (preferred) {
    const pool = await getSenderPool()
    if (args.strictFrom && (!pool || !pool.has(preferred))) {
      throw new Error(pool
        ? `${preferred} is not in the A2P sender pool — not sending from another line`
        : `A2P sender pool unreadable — not sending from ${preferred} unverified`)
    }
    if (!pool || !pool.has(preferred)) {
      console.warn(`[sendTwilioSms] ${preferred} is not in the A2P sender pool${pool ? "" : " (pool unreadable)"} — sending from ${defaultFrom}`)
      if (pool && !replyLineWarned.has(preferred)) {
        replyLineWarned.add(preferred)
        sendTelegramAlert(`⚠️ Text sent from ${defaultFrom} instead of ${preferred} — that line isn't registered under the A2P campaign. Add it in Twilio → Messaging → Services → "Low Volume Mixed" → Sender Pool so replies come from the line the lead contacted.`).catch(() => {})
      }
      preferred = null
    }
  }

  const attempt = async (from: string) => {
    const form = new URLSearchParams({ To: args.to, Body: args.body, MessagingServiceSid: service, From: from })
    if (args.statusCallback) form.set("StatusCallback", args.statusCallback)
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
      method: "POST",
      headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    })
    const json = (await res.json().catch(() => ({}))) as { sid?: string; code?: number; message?: string }
    return { ok: res.ok, status: res.status, json }
  }

  if (preferred) {
    const r = await attempt(preferred)
    if (r.ok) return { sid: r.json.sid ?? null, from: preferred, fellBack: false }
    const rejectedLine = r.json.code === 21712 || r.json.code === 21606
    if (!rejectedLine || args.strictFrom) throw new Error(r.json.message || `Twilio HTTP ${r.status}`)
    console.warn(`[sendTwilioSms] ${preferred} rejected (${r.json.code}); falling back to ${defaultFrom}`)
  }
  const r = await attempt(defaultFrom)
  if (!r.ok) throw new Error(r.json.message || `Twilio HTTP ${r.status}`)
  return { sid: r.json.sid ?? null, from: defaultFrom, fellBack: !!args.preferredFrom && args.preferredFrom !== defaultFrom }
}

export type LeadType =
  | "call"
  | "voicemail"
  | "sms"
  | "form"
  | "email"
  // Phase 7B: drip-engine-generated outbound rows. The lead_type prefix
  // makes them easy to filter out of activity checks ("did Ryan reply
  // since the last drip?") and to badge separately in the timeline.
  | "drip_imessage"
  | "drip_email"
  // 2026-12-06: the card made from a scanned letter (lib/scanCard) — not
  // the person talking and not Ryan reaching out.
  | "scan"

// Phase 7D lifecycle. Statuses are mutually exclusive stages in the funnel
// that Ryan moves a lead through manually. Temperature (hot/warm/cold) lives
// in its own `temperature` column and is AI-driven — Ryan never clicks it.
// DNC / Junk / Bad-Number remain orthogonal boolean flags.
// Phase 7C's transitional values (hot/warm as statuses) were remapped by
// phase7d-lifecycle-temperature.sql: hot/warm→active+temperature. The
// "nurture" value is manual-only — Ryan parks long-term follow-ups here so
// they leave the New/Contacted/Active filters without going Dead.
export type LeadStatus =
  | "new"
  | "contacted"
  | "active"
  | "nurture"
  | "dead"

// Phase 7D — AI-driven temperature column. Drives the read-only emoji badge
// on the lead card and the Temperature filter chip in the Leads tab. Never
// touched by the lifecycle dropdown; only `analyzeCallTranscript` /
// `applyAnalyzeCallResult` write to it.
export type Temperature = "hot" | "warm" | "cold"

export const VALID_TEMPERATURES: readonly Temperature[] = ["hot", "warm", "cold"] as const

export const TEMPERATURE_BADGE: Record<Temperature, { emoji: string; label: string }> = {
  hot:  { emoji: "🔥", label: "Hot" },
  warm: { emoji: "☀️", label: "Warm" },
  cold: { emoji: "❄️", label: "Cold" },
}

// Single source of truth for the hot/warm/cold rubric. Embedded verbatim in
// every prompt that classifies temperature (analyzeCallTranscript +
// triageEmailLead) so the three code paths can't drift apart — drift was the
// root cause of the "temperature is inconsistent" complaint. The rubric
// grades CURRENT engagement & deal viability, not just the seller's stated
// timeline: a real lead with no urgency is `cold` (still drip + nurture), not
// blank. Ryan owns the lifecycle "dead" status manually — the AI never picks it.
export const TEMPERATURE_RUBRIC = `Classify the lead's CURRENT engagement and deal viability — not just their stated timeline. Pick exactly one:

  hot  — Ready to TRANSACT now. Any of: asked Ryan for an offer / price quote,
         wants to sell within ~2 months, is actively negotiating (counter-
         offering, comparing Ryan's number to another), or stated explicit
         urgency. Warrants a call this week.
  warm — Active engagement OPENING A CONVERSATION, without (yet) asking to
         transact. Examples: responded to outreach by leaving a voicemail
         asking for a callback to discuss, confirmed which property they own
         + provided callback numbers, routed Ryan to their agent for details,
         asked clarifying questions about Ryan's process — anything that
         signals "I'm engaged, but I haven't asked for an offer yet."
         A simple "call me back" voicemail with property context IS warm —
         not hot (no offer requested) and not cold (real engagement). 3-6
         month timelines also land here. Worth periodic personal touches.
  cold — A real lead, but no urgency AND no active engagement right now. No
         timeline, "maybe someday", a vague or near-empty voicemail with no
         property context, or a price gap that stalled with no movement.
         Still gets the automated drip + a long-cycle follow-up — just not a
         priority call.

NEVER leave temperature blank. A price disagreement, a one-word voicemail, and
even an explicit "no / don't call me" all classify as cold — Ryan owns the
"dead" lifecycle status manually.`

// Conventions (no extra columns — keeps schema simple):
//   - `message` holds the text content of the event regardless of type:
//       SMS rows       → the SMS body (inbound or outbound)
//       voicemail rows → the Whisper transcription (also live-call recordings)
//       call rows      → null until the recording callback attaches transcript
//   - `twilio_number IS NULL` means the row is outbound. All inbound rows
//     have twilio_number set: a real Twilio number for SMS/voice/voicemail,
//     or `"email:<receiving-mailbox>"` for inbound email leads (e.g.
//     `"email:ryansvg@lrghomes.com"`). The "email:" prefix is non-null so
//     isOutbound() returns false, AND it tells /api/leads/email-reply
//     which mailbox to send the reply from without an extra lookup.
//   - `source_type` is the high-level bucket ('direct_mail' | 'google_ads')
//     while `source` is the specific campaign ('MFM-A', 'MFM-B', 'Google Ads').
export interface Lead {
  id: string
  created_at: string
  source: string | null
  source_type: string | null
  twilio_number: string | null
  caller_phone: string | null
  lead_type: LeadType | null
  message: string | null
  recording_url: string | null
  status: LeadStatus
  notes: string | null
  ai_notes: string | null
  name: string | null
  email: string | null
  property_address: string | null
  suggested_reply: string | null
  // Phase 7B: drip-tracking columns. Null on legacy rows that pre-date the
  // drip engine; the engine's eligible-lead query filters those out via
  // `drip_campaign_type IS NOT NULL`.
  drip_campaign_type?: string | null
  drip_touch_number?: number | null
  last_drip_sent_at?: string | null
  // Phase 7C flags + intelligence columns.
  is_dnc?: boolean | null
  is_junk?: boolean | null
  is_bad_number?: boolean | null
  // Why the number can't take texts — 'landline' | 'unreachable' — when an
  // autopilot text bounced (scripts/autopilot.js); null for a hand-set flag.
  bad_number_reason?: string | null
  // On an outbound text row: it didn't deliver, and why (same values).
  send_error?: string | null
  ai_summary?: string | null
  ai_summary_generated_at?: string | null
  recommended_followup_date?: string | null
  followup_reason?: string | null
  followup_generated_at?: string | null
  suggested_status?: LeadStatus | null
  suggested_status_reason?: string | null
  campaign_label?: string | null
  // Phase 7D — AI-driven temperature, separate axis from lifecycle status.
  temperature?: Temperature | null
  // Personal-cell channel: when true, texts route through the iMessage
  // sidecar (Ryan's personal cell) instead of Twilio, and the lead is
  // excluded from the automated drip engine (assisted-manual).
  use_personal_cell?: boolean | null
  // Direct-mail tracking (2026-10-08): the mailed record this lead answered.
  // Written cluster-wide (every row sharing the phone/email), like is_dnc.
  // method: auto_address | auto_mail_address | auto_surname | auto_soundalike | manual.
  // candidates: ids when auto-match found several records and attached none.
  mail_record_id?: string | null
  mail_match_method?: string | null
  mail_match_candidates?: string[] | null
}

// Lifecycle statuses — must match the lib/leads.ts LeadStatus union.
export const VALID_LEAD_STATUSES: readonly LeadStatus[] = [
  "new",
  "contacted",
  "active",
  "nurture",
  "dead",
] as const

// Boolean flags on a lead. Used by the API PATCH route to whitelist
// allowed body fields and by the UI to drive badges + button visibility.
export const LEAD_FLAG_FIELDS = ["is_dnc", "is_junk", "is_bad_number"] as const
export type LeadFlagField = typeof LEAD_FLAG_FIELDS[number]

// Cluster-key derivation. ONE function in the codebase — used by the
// drips API (forecast cluster dedupe), campaigns/performance API
// (siblings + offer hoist), and the dedupeClusterStamps helper. Returns
// null when no real identifier exists; callers that need a guaranteed
// non-null bucket key (e.g. dedupe walks where each row needs a slot)
// can use clusterKeyOrId.
//
// A blocked / withheld caller-ID value is NOT a real key. Twilio sends
// one of several placeholders ("Anonymous", "Restricted", "Unavailable",
// "Private", ...) — every withheld-ID call collapses onto one of them, so
// treating it as a cluster identity would merge unrelated people. Match
// the FULL set via isAnonymousCaller() (a literal "Anonymous"-only check
// silently merged every "Restricted"/"Unavailable" caller). Fall through
// to thread/email/null for those.
//
// Email is lowercased so case variants don't fork the cluster.
export type ClusterIdentity = {
  caller_phone: string | null
  email: string | null
  gmail_thread_id?: string | null
}
export function clusterKey(r: ClusterIdentity): string | null {
  if (r.caller_phone && !isAnonymousCaller(r.caller_phone)) return `phone:${r.caller_phone}`
  if (r.gmail_thread_id) return `thread:${r.gmail_thread_id}`
  if (r.email) return `email:${r.email.toLowerCase()}`
  return null
}
// ── Relationships membership ────────────────────────────────────────────────
// Ryan, 2026-09-09: "if it goes to Relationships, it should just be in
// Relationships." Promote already marks the cluster dead, but a later
// outbound call inserts a fresh "contacted" row (Chris Shoemaker, 9/2), and
// a revive script un-deaded a promoted contact (Cinepol, 9/1) — so status
// alone can't keep them out of the tab. The Leads list and Follow Ups both
// drop any row whose phone or email matches a Relationships contact.
export interface RelationshipContactKeys {
  phones: Set<string>
  emails: Set<string>
}

export async function fetchRelationshipContactKeys(sb: SupabaseClient): Promise<RelationshipContactKeys> {
  const phones = new Set<string>()
  const emails = new Set<string>()
  const PAGE = 1000
  // Three pages per round trip (2026-11-10): the table is ~2,100 rows, so the
  // whole read is one wave. A page past the end comes back empty.
  const WAVE = 3
  const page = (from: number) => sb
    .from("relationships")
    .select("phone, email")
    .order("id", { ascending: true })
    .range(from, from + PAGE - 1)
  let done = false
  for (let from = 0; !done; from += PAGE * WAVE) {
    const results = await Promise.all(Array.from({ length: WAVE }, (_, i) => page(from + i * PAGE)))
    for (const { data, error } of results) {
      if (error) {
        console.error("[relationship-keys] query failed:", error.message)
        done = true
        break
      }
      for (const r of (data ?? []) as { phone: string | null; email: string | null }[]) {
        const p = r.phone ? normalizePhone(r.phone) : ""
        if (p) phones.add(p)
        const e = (r.email ?? "").trim().toLowerCase()
        if (e) emails.add(e)
      }
      if (!data || data.length < PAGE) { done = true; break }
    }
  }
  return { phones, emails }
}

export function isRelationshipContact(
  keys: RelationshipContactKeys,
  row: { caller_phone?: string | null; email?: string | null }
): boolean {
  if (row.caller_phone && keys.phones.has(normalizePhone(row.caller_phone))) return true
  const e = (row.email ?? "").trim().toLowerCase()
  return !!e && keys.emails.has(e)
}

export function clusterKeyOrId(r: ClusterIdentity & { id: string }): string {
  return clusterKey(r) ?? `id:${r.id}`
}

// Standalone offer-detection helper. Used by outbound send paths
// (send-email, send SMS/iMessage) to capture offers Ryan verbalizes in
// outgoing messages. Same prompt rules as analyzeCallTranscript's offer
// block: Ryan's price TO the seller, not the seller's asking price.
// Caller is responsible for applying the hands-off write-back rule
// (only stamp when current offer_amount is null).
export interface OfferDetectionResult {
  offer_amount: number | null
  offer_verbalized: boolean
}
export async function detectOfferFromText(
  text: string,
  ctx?: { channel?: "email" | "sms" | "imessage"; lead_name?: string | null; property?: string | null }
): Promise<OfferDetectionResult | null> {
  if (!hasLlmKey()) return null
  const trimmed = (text || "").trim()
  if (trimmed.length < 10) return null
  // Cheap regex pre-filter — bail if there's no $-amount + Ryan-cue at all.
  // Saves a model call on routine "thanks for the info" / "calling you back"
  // type messages.
  const hasMoney = /\$\s*[\d,]+(?:\.\d+)?\s*[kKmM]?|\b\d+(?:\.\d+)?\s*(?:million|thousand|[kKmM])\b|\b\d{3},\d{3}\b/.test(trimmed)
  if (!hasMoney) return { offer_amount: null, offer_verbalized: false }
  const channel = ctx?.channel ?? "email"
  const prompt = `You are reading an outgoing ${channel} from Ryan (a cash home buyer / investor in the Bay Area) to a real estate seller lead${ctx?.lead_name ? ` named ${ctx.lead_name}` : ""}${ctx?.property ? ` regarding ${ctx.property}` : ""}. Your job is to decide whether Ryan stated a specific purchase-price offer in this message, and if so capture the amount.

CRITICAL: this is RYAN'S price TO the seller. NOT a market reference / comp / asking price the seller mentioned previously.

Return JSON only:
{
  "offer_amount": number | null,
  "offer_verbalized": true | false
}

RULES:
- offer_verbalized=true ONLY when Ryan states a specific dollar amount he would pay / offer / do for THIS lead's property in THIS message.
- Soft / conditional offers count: "I could probably do around $700K" → 700000.
- Ranges → take the midpoint, round to nearest 1k: "$700-750K" → 725000.
- Discussion of OTHER market activity, comps, or seller's prior asking price does NOT count.
- When in doubt, return false. False positives lose campaign-performance signal.

OUTGOING MESSAGE:
"""
${trimmed}
"""

Respond with ONLY the JSON object.`
  try {
    const out = await completeText({ model: SONNET, prompt, maxTokens: 150, thinking: false, tag: "[detect-offer]" })
    const parsed = JSON.parse(extractJsonObject(out.text)) as { offer_amount?: unknown; offer_verbalized?: unknown }
    return {
      offer_amount: typeof parsed.offer_amount === "number" && Number.isFinite(parsed.offer_amount) && parsed.offer_amount > 0
        ? parsed.offer_amount : null,
      offer_verbalized: parsed.offer_verbalized === true,
    }
  } catch (e) {
    console.warn("[detect-offer] threw:", e instanceof Error ? e.message : String(e))
    return null
  }
}

// Apply a detected offer to a lead row's cluster, honoring the hands-off
// rule: only stamps offer_amount + offer_verbalized_at when the row's
// current values are both null. Stamps timestamp = now() (live action).
// Returns true if a write happened.
export async function applyDetectedOfferToCluster(
  sb: SupabaseClient,
  args: { leadId: string; caller_phone: string | null; email: string | null; gmail_thread_id?: string | null; offer_amount: number }
): Promise<boolean> {
  // Check every row in the cluster — if ANY of them already has an offer
  // stamped, do nothing (Ryan's earlier pencil edit or a prior analyzer
  // pass wins).
  const orParts: string[] = []
  if (contactPhone(args.caller_phone)) orParts.push(`caller_phone.eq.${args.caller_phone}`)
  if (args.email) orParts.push(`email.eq.${args.email}`)
  if (args.gmail_thread_id) orParts.push(`gmail_thread_id.eq.${args.gmail_thread_id}`)
  if (orParts.length === 0) {
    // Fallback: stamp directly on the lead row only.
    const { data: cur } = await sb.from("leads").select("offer_amount").eq("id", args.leadId).single()
    if (cur?.offer_amount != null) return false
    const now = new Date().toISOString()
    const { error } = await sb.from("leads").update({ offer_amount: args.offer_amount, offer_verbalized_at: now }).eq("id", args.leadId)
    return !error
  }
  const { data: cluster } = await sb.from("leads").select("id, offer_amount").or(orParts.join(","))
  const existing = (cluster ?? []).find(r => r.offer_amount != null)
  if (existing) return false
  // Stamp on the leadId provided (typically the just-inserted outbound row).
  const now = new Date().toISOString()
  const { error } = await sb.from("leads").update({ offer_amount: args.offer_amount, offer_verbalized_at: now }).eq("id", args.leadId)
  return !error
}

// Pick the cluster's authoritative drip-driver row out of N stamped
// candidates. The decision is two-stage so a user-applied campaign
// change (e.g. Long-Term Nurture on a cluster previously running
// direct_mail_call) wins over a sibling with higher touch progress on
// the old campaign:
//   1. Group rows by drip_campaign_type. For each campaign group, find
//      the most-recent action time (max last_drip_sent_at, falling back
//      to created_at when the engine never touched the row). The campaign
//      with the latest action represents the most recent intent.
//   2. Inside the winning campaign group, pick the best row by:
//      engine-touched > highest drip_touch_number > most-recent
//      last_drip_sent_at > most-recent created_at.
// Exported for tests + the engine's defense-in-depth dedupe path (which
// duplicates the same logic in plain JS — the engine runs without TS).
type ClusterRow = {
  id: string
  drip_campaign_type: string | null
  drip_touch_number: number | null
  last_drip_sent_at: string | null
  created_at: string
}
export function pickClusterWinner<T extends ClusterRow>(rows: T[]): T {
  if (rows.length === 0) throw new Error("pickClusterWinner: called with empty rows")
  if (rows.length === 1) return rows[0]
  const byCampaign = new Map<string, T[]>()
  for (const r of rows) {
    const k = r.drip_campaign_type || "__null__"
    if (!byCampaign.has(k)) byCampaign.set(k, [])
    byCampaign.get(k)!.push(r)
  }
  let winningCampaign = rows[0].drip_campaign_type ?? "__null__"
  let bestActionTs = -Infinity
  byCampaign.forEach((crows, campaign) => {
    const maxTs = Math.max(...crows.map(r =>
      r.last_drip_sent_at ? new Date(r.last_drip_sent_at).getTime() : new Date(r.created_at).getTime()
    ))
    if (maxTs > bestActionTs) { bestActionTs = maxTs; winningCampaign = campaign }
  })
  const pool = byCampaign.get(winningCampaign)!
  return [...pool].sort((a, b) => {
    const aT = a.last_drip_sent_at != null
    const bT = b.last_drip_sent_at != null
    if (aT !== bT) return bT ? 1 : -1
    const aN = a.drip_touch_number ?? 0
    const bN = b.drip_touch_number ?? 0
    if (aN !== bN) return bN - aN
    const aL = a.last_drip_sent_at ? new Date(a.last_drip_sent_at).getTime() : 0
    const bL = b.last_drip_sent_at ? new Date(b.last_drip_sent_at).getTime() : 0
    if (aL !== bL) return bL - aL
    return new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
  })[0]
}

// Cluster-stamp deduplication. The CRMS drip engine processes leads by
// scanning every row where `drip_campaign_type IS NOT NULL`, so a cluster
// (same phone / email / thread) with N stamped rows generates N parallel
// touches. Brian Bernasconi 2026-05-17 was the canonical case: 3 voicemail
// rows on +14089791400 all stamped direct_mail_call → 3 pending drips in
// the queue every cadence step.
//
// `dedupeClusterStamps` picks the canonical "active driver" row for a
// cluster and un-stamps every other stamped row. Used by the apply-drip /
// long-term-nurture endpoints (after stamping, sweep siblings), the
// engine's eligibility scan (defense-in-depth), and the one-shot
// backfill (`scripts/backfill-dedupe-cluster-stamps-2026-05-17.mjs`).
//
// Winner selection: among the cluster's stamped rows,
//   1. prefer rows the engine has actually touched (last_drip_sent_at IS NOT NULL)
//   2. within those, the highest drip_touch_number
//   3. tiebreak: most-recent last_drip_sent_at
//   4. then most-recent created_at
// EXCEPT when `preferredId` is passed — that row is forced to win regardless,
// which is what `apply-drip` and `long-term-nurture` use to make a user's
// just-applied campaign stamp authoritative even if cluster siblings have
// higher touch progress on a different campaign.
export async function dedupeClusterStamps(
  sb: SupabaseClient,
  clusterIdentity: { caller_phone?: string | null; email?: string | null; gmail_thread_id?: string | null },
  options: { preferredId?: string; dryRun?: boolean } = {}
): Promise<{ kept: string | null; unstamped: string[]; skipped: boolean }> {
  const { preferredId, dryRun } = options
  const { caller_phone, email, gmail_thread_id } = clusterIdentity

  // Find every stamped row in the cluster. We OR phone+email+thread so we
  // catch the case where a single physical person has rows that share
  // some-but-not-all identifiers (e.g. a phone row + an email-only row
  // with the same email).
  const orParts: string[] = []
  if (contactPhone(caller_phone)) orParts.push(`caller_phone.eq.${caller_phone}`)
  if (email) orParts.push(`email.eq.${email}`)
  if (gmail_thread_id) orParts.push(`gmail_thread_id.eq.${gmail_thread_id}`)
  if (orParts.length === 0) return { kept: null, unstamped: [], skipped: true }

  const { data: rows, error } = await sb
    .from("leads")
    .select("id, drip_campaign_type, drip_touch_number, last_drip_sent_at, created_at")
    .or(orParts.join(","))
    .not("drip_campaign_type", "is", null)
  if (error) {
    console.error("[dedupe-cluster] lookup failed:", error.message)
    return { kept: null, unstamped: [], skipped: true }
  }
  if (!rows || rows.length <= 1) {
    // 0 or 1 stamped rows — nothing to dedupe.
    return { kept: rows?.[0]?.id ?? null, unstamped: [], skipped: true }
  }

  let winner: typeof rows[0]
  if (preferredId && rows.some(r => r.id === preferredId)) {
    winner = rows.find(r => r.id === preferredId)!
  } else {
    winner = pickClusterWinner(rows)
  }

  const losers = rows.filter(r => r.id !== winner.id)
  if (losers.length === 0) return { kept: winner.id, unstamped: [], skipped: true }

  if (dryRun) return { kept: winner.id, unstamped: losers.map(r => r.id), skipped: false }

  // Un-stamp the losers fully — drip_campaign_type AND drip_touch_number
  // AND last_drip_sent_at all cleared. Leaves the row's lead history
  // (lead_type, message, recording_url, ai_summary, ...) untouched.
  const { error: updErr } = await sb
    .from("leads")
    .update({ drip_campaign_type: null, drip_touch_number: null, last_drip_sent_at: null })
    .in("id", losers.map(r => r.id))
  if (updErr) {
    console.error("[dedupe-cluster] unstamp failed:", updErr.message)
    return { kept: winner.id, unstamped: [], skipped: true }
  }
  return { kept: winner.id, unstamped: losers.map(r => r.id), skipped: false }
}

// Halt all in-flight outreach for the cluster a lead belongs to. Fired when
// a lead gets junked or DNC'd — we have to sweep BOTH the Drips tab queue
// (pending/approved rows that were generated before the flag was set) and
// the Follow-Ups tab (any `recommended_followup_date` on cluster rows).
// Walks the cluster via caller_phone/email so siblings stamped with their
// own drip_campaign_type are caught too. Skips drip rows instead of
// deleting them so the audit trail survives.
//
// Idempotent / no-op when nothing to clean up. Designed to be called from
// any handler that flips is_junk or is_dnc to true on a lead row.
export async function haltOutreachForCluster(
  sb: SupabaseClient,
  flaggedLead: { id: string; caller_phone: string | null; email: string | null; is_dnc?: boolean | null; is_junk?: boolean | null; status?: string | null },
): Promise<{ skippedDrips: number; clearedFollowups: number }> {
  const reason = flaggedLead.is_dnc
    ? "lead_marked_dnc"
    : flaggedLead.is_junk
    ? "lead_marked_junk"
    : flaggedLead.status === "dead"
    ? "lead_marked_dead"
    : "lead_marked_junk"

  // Find every leads-table row in the cluster (same phone OR same email).
  // Falls back to just the flagged row if neither identifier is set.
  const orParts: string[] = []
  if (contactPhone(flaggedLead.caller_phone)) orParts.push(`caller_phone.eq.${flaggedLead.caller_phone}`)
  if (flaggedLead.email) orParts.push(`email.eq.${flaggedLead.email}`)
  let clusterIds: string[]
  if (orParts.length > 0) {
    const { data: siblings } = await sb.from("leads").select("id").or(orParts.join(","))
    clusterIds = (siblings ?? []).map((r) => r.id as string)
    if (!clusterIds.includes(flaggedLead.id)) clusterIds.push(flaggedLead.id)
  } else {
    clusterIds = [flaggedLead.id]
  }

  // (1) Skip any pending/approved drip_queue rows for the cluster.
  const { data: killed, error: dqErr } = await sb
    .from("drip_queue")
    .update({ status: "skipped", error: reason })
    .in("lead_id", clusterIds)
    .in("status", ["pending", "approved"])
    .select("id")
  if (dqErr) console.warn(`[halt-outreach] drip_queue sweep failed:`, dqErr.message)
  const skippedDrips = (killed ?? []).length
  if (skippedDrips > 0) console.log(`[halt-outreach] skipped ${skippedDrips} drip_queue row(s) for cluster of ${flaggedLead.id} (${reason})`)

  // (2) Clear recommended_followup_date so the Follow-Ups tab drops the row.
  // Also clear followup_reason so a future un-junk doesn't leave stale text.
  const { data: cleared, error: fuErr } = await sb
    .from("leads")
    .update({ recommended_followup_date: null, followup_reason: null })
    .in("id", clusterIds)
    .not("recommended_followup_date", "is", null)
    .select("id")
  if (fuErr) console.warn(`[halt-outreach] follow-up clear failed:`, fuErr.message)
  const clearedFollowups = (cleared ?? []).length
  if (clearedFollowups > 0) console.log(`[halt-outreach] cleared follow-up on ${clearedFollowups} cluster row(s) of ${flaggedLead.id} (${reason})`)

  return { skippedDrips, clearedFollowups }
}

// Does this leads row make a drafted drip out of date? Any non-drip event
// does — except Ryan's own call that never connected (call_conversation =
// false, stamped by /api/leads/call/status): "rang out" is no news, and the
// draft usually says "I tried calling you" anyway (Ranjeet Lal, 2026-12-04).
export function makesDraftStale(r: { lead_type?: string | null; call_conversation?: boolean | null }): boolean {
  if (!r.lead_type || r.lead_type.startsWith("drip_")) return false
  if (r.call_conversation === false) return false
  return true
}

// A placed call that became a real conversation (status callback, 2026-12-04):
// the drafted text it was standing next to is now out of date — skip it.
// Calls that ring out leave the draft alone (see registerManualTouch's
// keepQueuedDrafts) so Ryan can send it.
export async function skipQueuedDraftsForCluster(sb: SupabaseClient, callerPhone: string, reason: string): Promise<number> {
  if (!contactPhone(callerPhone)) return 0
  const { data: siblings } = await sb.from("leads").select("id").eq("caller_phone", callerPhone)
  const ids = (siblings ?? []).map((r) => r.id as string)
  if (ids.length === 0) return 0
  const { data: killed, error } = await sb
    .from("drip_queue")
    .update({ status: "skipped", error: reason })
    .in("lead_id", ids)
    .in("status", ["pending", "approved"])
    .select("id")
  if (error) console.warn(`[manual-touch] call-connected draft sweep failed:`, error.message)
  return (killed ?? []).length
}

// A manual outreach — a completed follow-up call, a hand-sent email or text —
// counts as a drip touch. The drip campaign is a fixed sequence of touches on
// a cadence; when Ryan reaches out himself, that manual outreach stands in for
// the drip touch that was next, so the cadence picks up at the touch AFTER it.
// Without this a stale `last_drip_sent_at` makes the next drip forecast
// immediately overdue and the contact stays pinned to the top of the Follow
// Ups worklist the moment Ryan finishes with them.
//
// For every drip-stamped row in the contact's cluster this:
//   (1) restarts the cadence clock (last_drip_sent_at = now), so the next
//       touch is a full interval out from this manual touch; and
//   (2) consumes the touch that was about to fire —
//         · a pending/approved drip_queue row is skipped (its touch number
//           was already advanced when the engine queued it), or
//         · a pure forecast advances drip_touch_number by one.
// Either way the net effect is the same: the next drip is the one after
// whatever the manual outreach replaced. This generalises the existing Skip
// behaviour (drip-queue Skip for a queued touch, forecast-skip for a
// forecast) so it fires automatically on Done / Email / Text.
//
// It ALSO consumes the contact's follow-up CALL reminder (step 3 below) when
// one is due/overdue — the manual outreach stands in for that too. This used
// to live only in the Follow Ups compose popup, so a send from the Leads tab
// reset the drip but left an overdue reminder pinning the contact to the top
// of the worklist. Owning both touches here is the durable fix.
//
// `keepQueuedDrafts` (placing a call, 2026-12-04): restart the clock and
// consume the reminder, but leave a drafted text in place. A call that rings
// out is exactly when Ryan wants to send the "tried calling you" text — the
// old sweep cancelled it the moment he tapped Call (Ranjeet Lal, 12-04: Send
// then failed with "cannot send row with status=skipped"). A call that turns
// into a real conversation sweeps the draft from the status callback instead
// (skipQueuedDraftsForCluster).
export async function registerManualTouch(
  sb: SupabaseClient,
  lead: { id: string; caller_phone: string | null; email: string | null },
  opts: { keepQueuedDrafts?: boolean } = {},
): Promise<{ clockReset: number; advanced: number; skippedDrips: number; followupsConsumed: number }> {
  // Resolve the cluster — same phone OR same email — so the reset lands on
  // whichever sibling row actually carries the drip campaign.
  const orParts: string[] = []
  if (contactPhone(lead.caller_phone)) orParts.push(`caller_phone.eq.${lead.caller_phone}`)
  if (lead.email) orParts.push(`email.eq.${lead.email}`)
  let clusterIds: string[]
  if (orParts.length > 0) {
    const { data: siblings } = await sb.from("leads").select("id").or(orParts.join(","))
    clusterIds = (siblings ?? []).map((r) => r.id as string)
    if (!clusterIds.includes(lead.id)) clusterIds.push(lead.id)
  } else {
    clusterIds = [lead.id]
  }

  const touchAt = new Date().toISOString()

  // Skip any live drip_queue rows — the manual touch supersedes them — and
  // note which leads had one: those already had drip_touch_number advanced
  // at queue time, so they must NOT be advanced again below.
  const { data: liveQueue, error: lqErr } = await sb
    .from("drip_queue")
    .select("id, lead_id")
    .in("lead_id", clusterIds)
    .in("status", ["pending", "approved"])
  if (lqErr) console.warn(`[manual-touch] drip_queue lookup failed:`, lqErr.message)
  const queuedLeadIds = new Set((liveQueue ?? []).map((r) => r.lead_id as string))
  let skippedDrips = 0
  if ((liveQueue ?? []).length > 0 && !opts.keepQueuedDrafts) {
    const { data: killed, error: dqErr } = await sb
      .from("drip_queue")
      .update({ status: "skipped", error: "superseded_by_manual_touch" })
      .in("id", (liveQueue ?? []).map((r) => r.id as string))
      .select("id")
    if (dqErr) console.warn(`[manual-touch] drip_queue sweep failed:`, dqErr.message)
    skippedDrips = (killed ?? []).length
  }

  // For every drip-stamped row in the cluster: restart the cadence clock,
  // and advance the touch counter unless a (now-skipped) queue row already
  // did so when the engine queued it.
  const { data: dripRows, error: drErr } = await sb
    .from("leads")
    .select("id, drip_touch_number, drip_campaign_type")
    .in("id", clusterIds)
    .not("drip_campaign_type", "is", null)
  if (drErr) console.warn(`[manual-touch] drip-row lookup failed:`, drErr.message)

  let clockReset = 0
  let advanced = 0
  for (const r of (dripRows ?? []) as { id: string; drip_touch_number: number | null; drip_campaign_type: string | null }[]) {
    const update: Record<string, unknown> = { last_drip_sent_at: touchAt }
    // Autopilot (scripts/autopilot.js): Ryan's own touch restarts its clock
    // but doesn't use up one of the 8 fixed texts.
    if (!queuedLeadIds.has(r.id) && r.drip_campaign_type !== "autopilot") {
      update.drip_touch_number = (r.drip_touch_number ?? 0) + 1
      advanced++
    }
    const { error: upErr } = await sb.from("leads").update(update).eq("id", r.id)
    if (upErr) console.warn(`[manual-touch] cadence update failed for ${r.id}:`, upErr.message)
    else clockReset++
  }

  // (3) Consume the cluster's follow-up CALL reminder too. A manual outreach
  // IS the touch — but until now this only reset the drip clock, so a contact
  // with an overdue `recommended_followup_date` bounced straight back to the
  // top of the worklist the moment Ryan texted them (the chronic Raymond bug:
  // the drip side reset, the call reminder didn't). The follow-up roll lived
  // only in the Follow Ups compose popup, so any send from the Leads tab /
  // Telegram / API skipped it. Owning it here makes the invariant hold on
  // EVERY send path.
  //
  //   · Only DUE/overdue reminders (date ≤ today) are consumed — a deliberate
  //     future reminder ("call back in 3 months") is left exactly as set.
  //   · Active drip campaign → the drip cadence is now the next touch, so we
  //     clear the date (no double-surfacing).
  //   · Follow-up-only contact → roll a single reminder ~1 week out so they
  //     stay on the radar.
  // Compare in Ryan's wall clock (Pacific): the engine runs in UTC and a bare
  // calendar date near midnight would otherwise mis-bucket by a day.
  const todayLocal = new Date().toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" })
  const { data: dueFollowups, error: fuErr } = await sb
    .from("leads")
    .select("id")
    .in("id", clusterIds)
    .not("recommended_followup_date", "is", null)
    .lte("recommended_followup_date", todayLocal)
  if (fuErr) console.warn(`[manual-touch] follow-up lookup failed:`, fuErr.message)
  let followupsConsumed = 0
  const dueIds = (dueFollowups ?? []).map((r) => r.id as string)
  if (dueIds.length > 0) {
    // Clear every due/overdue reminder in the cluster first (keeps "one
    // reminder per contact" — no duplicate dates left behind).
    const { error: clrErr } = await sb
      .from("leads")
      .update({ recommended_followup_date: null, followup_reason: null })
      .in("id", dueIds)
    if (clrErr) console.warn(`[manual-touch] follow-up clear failed:`, clrErr.message)
    else followupsConsumed = dueIds.length

    const hasActiveDrip = (dripRows ?? []).length > 0
    if (!hasActiveDrip) {
      const inAWeek = new Date(Date.now() + 7 * 86_400_000).toLocaleDateString("en-CA", {
        timeZone: "America/Los_Angeles",
      })
      const { error: rollErr } = await sb
        .from("leads")
        .update({ recommended_followup_date: inAWeek, followup_reason: "Followed up manually" })
        .eq("id", dueIds[0])
      if (rollErr) console.warn(`[manual-touch] follow-up roll-forward failed:`, rollErr.message)
    }
  }

  if (clockReset > 0 || skippedDrips > 0 || followupsConsumed > 0) {
    console.log(`[manual-touch] cluster of ${lead.id}: reset ${clockReset} cadence clock(s) (${advanced} advanced), skipped ${skippedDrips} queued drip(s), consumed ${followupsConsumed} follow-up reminder(s)`)
  }
  return { clockReset, advanced, skippedDrips, followupsConsumed }
}

// Display label for a lead. Prefers campaign_label (Phase 7C overlay) over
// the historical source column. Both can be null on imports that didn't
// match a known mailbox or twilio number.
export function getLeadDisplayCampaign(
  lead: Pick<Lead, "campaign_label" | "source">
): string {
  return lead.campaign_label || lead.source || "Unknown"
}

export function isOutbound(lead: Pick<Lead, "twilio_number">): boolean {
  return !lead.twilio_number
}

let cached: SupabaseClient | null = null
export function getLeadsClient(): SupabaseClient {
  if (cached) return cached
  const url = process.env.LRG_SUPABASE_URL
  const key = process.env.LRG_SUPABASE_SERVICE_KEY
  if (!url || !key) {
    throw new Error("LRG_SUPABASE_URL and LRG_SUPABASE_SERVICE_KEY must be set")
  }
  // 2026-05-17 — `cache: "no-store"` on every Supabase fetch is critical
  // in the Next.js App Router. Next/Vercel automatically caches GET fetch()
  // responses at the URL level, and supabase-js makes its REST calls via
  // fetch. Without this override, every GET to PostgREST gets a stale
  // response indefinitely after the first successful read — caused the
  // Candace / Bill Koester "offer not showing on Campaigns" bugs where the
  // pencil-edit wrote to Supabase but subsequent reads from the function
  // returned the pre-write snapshot. force-dynamic on the route handler
  // only stops caching of the route's RESPONSE; the inner fetches still
  // get cached. This setting fixes that at the source.
  cached = createClient(url, key, {
    auth: { persistSession: false },
    global: {
      fetch: (input: RequestInfo | URL, init?: RequestInit) =>
        fetch(input, { ...(init ?? {}), cache: "no-store" }),
    },
  })
  return cached
}

export function getCampaignSource(twilioNumber: string | null | undefined): string {
  if (!twilioNumber) return "Unknown"
  return CAMPAIGN_MAP[twilioNumber] || "Unknown"
}

// Best-effort lead name for a phone number, used to label Telegram alerts.
// A fresh inbound text only carries a phone, but a returning lead's cluster
// usually has a name on an earlier row — pull the most recent usable one.
// "Anonymous" is Twilio's literal payload for blocked caller-ID and is
// skipped (same rule as /api/leads/names-by-phone). Returns null when no
// real name is known yet. Never throws — alerting must not be blocked by a
// name lookup.
export async function lookupLeadName(
  sb: SupabaseClient,
  phone: string | null | undefined
): Promise<string | null> {
  if (!contactPhone(phone)) return null
  try {
    const { data, error } = await sb
      .from("leads")
      .select("name")
      .eq("caller_phone", phone)
      .not("name", "is", null)
      .neq("name", "Anonymous")
      .order("created_at", { ascending: false })
      .limit(1)
    if (error) {
      console.warn("[leads] lookupLeadName failed:", error.message)
      return null
    }
    const name = data?.[0]?.name as string | null | undefined
    return name && name.trim() ? name.trim() : null
  } catch (e) {
    console.warn("[leads] lookupLeadName threw:", e instanceof Error ? e.message : String(e))
    return null
  }
}

// Twilio requires strict E.164. DB caller_phone is already E.164 (it comes
// from Twilio webhooks), so this is mostly defensive — but a malformed input
// would otherwise be rejected by Twilio with an opaque 21211.
export function normalizeE164(raw: string): string | null {
  const trimmed = raw.trim()
  if (trimmed.startsWith("+") && /^\+\d{10,15}$/.test(trimmed)) return trimmed
  const digits = trimmed.replace(/\D/g, "")
  if (digits.length === 10) return `+1${digits}`
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`
  return null
}

// A lead "name" that is really just a phone number — the fallback the Google
// Voice / phone intake paths use when no name is known (e.g. "(415) 555-0143").
// Treat it as a placeholder the AI MAY overwrite once a real name shows up in a
// transcript: the analyze passes fill name if it's empty OR a placeholder, but
// never clobber a real (alphabetic) name a human or earlier call established.
export function isPlaceholderName(name: string | null | undefined): boolean {
  if (!name || !name.trim()) return true
  const t = name.trim()
  // Only phone-ish characters AND a 10–11 digit count → it's a phone number,
  // not a real name. Any letter (a real name) makes this false.
  const digits = t.replace(/\D/g, "")
  return /^[\d\s().+-]+$/.test(t) && digits.length >= 10 && digits.length <= 11
}

export type SendLeadSmsResult = {
  success: boolean
  status: number
  messageSid?: string | null
  leadId?: string | null
  logError?: string | null
  error?: string
}

// Personal-cell send path: route a text through the Mac-mini iMessage
// sidecar (the same daemon the Relationships tab uses) so it goes out from
// Ryan's personal cell with the iMessage→SMS fallback. The sidecar expects a
// 10-digit number. Returns a Twilio-shaped result so sendLeadSms can branch
// transparently. Unlike Twilio, this depends on the sidecar/tunnel being up —
// a failure here is surfaced, not silently dropped.
async function sendLeadViaSidecar(
  phone: string,
  message: string,
): Promise<{ ok: boolean; status: number; service?: string; error?: string }> {
  const sidecarUrl = process.env.SIDECAR_URL || "http://localhost:5799"
  const ten = phone.replace(/\D/g, "").slice(-10)
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 35_000) // iMessage send + 5s error probe + SMS fallback
  try {
    const res = await fetch(`${sidecarUrl}/send`, {
      method: "POST",
      headers: sidecarHeaders(),
      body: JSON.stringify({ phone: ten, message }),
      signal: controller.signal,
    })
    clearTimeout(timeout)
    const data = (await res.json().catch(() => ({}))) as { success?: boolean; service?: string; error?: string }
    if (!res.ok || data?.success === false) {
      return { ok: false, status: 502, error: data?.error || `sidecar HTTP ${res.status}` }
    }
    return { ok: true, status: 200, service: data?.service }
  } catch (e) {
    clearTimeout(timeout)
    const isAbort = e instanceof Error && e.name === "AbortError"
    return { ok: false, status: 503, error: isAbort ? "sidecar timeout" : "sidecar unavailable" }
  }
}

// Outbound lead SMS — the single source of truth for sending a text to a
// lead. Used by /api/leads/send (Leads + Follow Ups tabs) AND the Telegram
// reply webhook, so a reply from your phone behaves exactly like a Send
// click: same DNC guard, same outbound timeline row, same offer
// auto-detection, same new→contacted promotion, same cadence reset. The
// transport is the only thing that varies: a lead flagged use_personal_cell
// goes out through the iMessage sidecar (Ryan's personal cell); everyone
// else goes through the Twilio A2P business line. `status` is an HTTP-style
// code the route can pass straight through.
export async function sendLeadSms(input: {
  phone: string
  message: string
  source?: string | null
  /** The one "you're off my list" reply after an opt-out — passes the DNC gate once (lib/dnc.ts). */
  optOutConfirmation?: boolean
}): Promise<SendLeadSmsResult> {
  const source = input.source ?? null

  if (!input.phone || typeof input.phone !== "string") {
    return { success: false, status: 400, error: "phone is required" }
  }
  if (!input.message || typeof input.message !== "string" || !input.message.trim()) {
    return { success: false, status: 400, error: "message is required" }
  }
  const message = input.message
  const phone = normalizeE164(input.phone)
  if (!phone) {
    return { success: false, status: 400, error: `Invalid phone: ${input.phone}` }
  }

  // Dedup guard — if the exact same message was already sent to this phone
  // in the last 60 seconds, drop silently. Prevents double-sends when two
  // systems (e.g., the Telegram webhook AND a manual agent action) both try
  // to forward the same reply to a lead at the same time.
  try {
    const sbDedup = getLeadsClient()
    const sixtySecAgo = new Date(Date.now() - 60_000).toISOString()
    const { data: recent } = await sbDedup
      .from("leads")
      .select("id")
      .eq("caller_phone", phone)
      .is("twilio_number", null) // outbound marker
      .eq("message", message)
      .gte("created_at", sixtySecAgo)
      .limit(1)
    if (recent && recent.length > 0) {
      console.warn(`[sendLeadSms] Dedup: identical message to ${phone} already sent within 60s — dropping`)
      return { success: true, status: 200, messageSid: null, leadId: recent[0].id, logError: null }
    }
  } catch (e) {
    // Best-effort — never block a send on a dedup check failure.
    console.error("[sendLeadSms] Dedup check threw:", e)
  }

  // DNC guard — never text a do-not-contact person: any lead row with this
  // phone flagged DNC, or the number on the master suppression list. The one
  // opt-out confirmation is let through once. Fail-safe: a failed check blocks.
  try {
    const { checkContactDnc, optOutConfirmationAllowed } = await import("@/lib/dnc")
    const sbDnc = getLeadsClient()
    const dnc = await checkContactDnc(sbDnc, { phone }, "sms")
    if (dnc.dnc && !(input.optOutConfirmation && (await optOutConfirmationAllowed(sbDnc, { phone })))) {
      return { success: false, status: 409, error: dnc.why || "lead is DNC" }
    }
  } catch (e) {
    console.error("[sendLeadSms] DNC check failed:", e)
    return { success: false, status: 503, error: "DNC check failed — send blocked" }
  }

  // Text their best number when the card has one (lib/leadPhones) — the
  // number they called from may be someone else's line. The row, reply line
  // and cadence stay on the card's number; only the destination changes.
  const to = await reachNumber(getLeadsClient(), phone)
  if (to !== phone) {
    try {
      const { checkContactDnc } = await import("@/lib/dnc")
      const dncBest = await checkContactDnc(getLeadsClient(), { phone: to }, "sms")
      if (dncBest.dnc && !input.optOutConfirmation) {
        return { success: false, status: 409, error: dncBest.why || "lead is DNC" }
      }
    } catch (e) {
      console.error("[sendLeadSms] DNC check (best number) failed:", e)
      return { success: false, status: 503, error: "DNC check failed — send blocked" }
    }
  }

  // Pick the transport. A lead flagged use_personal_cell (any row in its
  // phone cluster) is texted from Ryan's personal cell via the iMessage
  // sidecar; everyone else goes through Twilio. The check is by phone so it
  // matches the same cluster the DNC guard above does.
  let usePersonalCell = false
  try {
    const sbCh = getLeadsClient()
    const { data: pcRows } = await sbCh
      .from("leads")
      .select("id")
      .eq("caller_phone", phone)
      .eq("use_personal_cell", true)
      .limit(1)
    usePersonalCell = !!(pcRows && pcRows.length > 0)
  } catch (e) {
    // Best-effort — default to the Twilio path rather than block a send.
    console.error("[sendLeadSms] personal-cell check threw:", e)
  }

  let messageSid: string | null = null

  if (usePersonalCell) {
    // Personal cell → iMessage sidecar (Ryan's number, iMessage→SMS fallback).
    const sc = await sendLeadViaSidecar(to, message)
    if (!sc.ok) {
      return { success: false, status: sc.status, error: `personal-cell send failed: ${sc.error}` }
    }
    // The sidecar returns no message SID; the outbound row below is the record.
  } else {
    // Send via the Twilio Messaging API, from the line the lead contacted
    // (falls back to the default outbound line — see sendTwilioSms).
    let preferredFrom: string | null = null
    try {
      preferredFrom = await resolveReplyLine(getLeadsClient(), phone)
    } catch (e) {
      console.error("[sendLeadSms] reply-line lookup threw:", e)
    }
    try {
      const sent = await sendTwilioSms({ to, body: message, preferredFrom })
      messageSid = sent.sid
      console.log(`[sendLeadSms] → ${to} from ${sent.from}${sent.fellBack ? " (fallback)" : ""}`)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      console.error("[sendLeadSms] Twilio message create failed:", msg)
      return { success: false, status: 502, error: msg }
    }
  }

  // Send succeeded — log the outbound row + downstream bookkeeping. All
  // best-effort: the message already went out, so we still return success
  // but surface a logging failure.
  let loggedId: string | null = null
  let logError: string | null = null
  // Inherit the cluster's campaign source when the caller didn't supply one.
  // Both Telegram reply paths pass `source: null` outright, and the UI send
  // route defaults to null when the client omits it — so a reply Ryan fired
  // from his phone wrote an outbound row orphaned from the campaign it belongs
  // to (2026-09-03: "Sure" to +16504643993 landed with source=null while the
  // inbound it answered was source="Outbound"). That breaks attribution and
  // makes the card's source depend on which row happens to be newest.
  // Best-effort: a lookup failure must never block a send that already went.
  let effectiveSource = source
  if (!effectiveSource) {
    try {
      const sbSrc = getLeadsClient()
      const { data: prior } = await sbSrc
        .from("leads")
        .select("source")
        .eq("caller_phone", phone)
        .not("source", "is", null)
        .order("created_at", { ascending: false })
        .limit(1)
      effectiveSource = prior?.[0]?.source ?? null
    } catch (e) {
      console.warn("[sendLeadSms] source inheritance lookup failed:", e)
    }
  }
  try {
    const sb = getLeadsClient()
    // twilio_number=null is the outbound marker (isOutbound() === !twilio_number).
    const { data, error } = await sb
      .from("leads")
      .insert({
        source: effectiveSource,
        twilio_number: null,
        caller_phone: phone,
        lead_type: "sms",
        message,
        status: "contacted",
      })
      .select("id")
      .single()
    if (error) {
      logError = error.message
      console.error("[sendLeadSms] Insert failed:", error)
    } else {
      loggedId = data?.id ?? null
    }

    // Auto-detect a verbalized offer in this outbound SMS and stamp the cluster.
    if (loggedId) {
      try {
        const result = await detectOfferFromText(message, { channel: "sms" })
        if (result?.offer_verbalized && typeof result.offer_amount === "number") {
          const wrote = await applyDetectedOfferToCluster(sb, {
            leadId: loggedId,
            caller_phone: phone,
            email: null,
            offer_amount: result.offer_amount,
          })
          if (wrote) console.log(`[sendLeadSms] auto-stamped offer $${result.offer_amount} on ${phone}`)
        }
      } catch (e) {
        console.warn(`[sendLeadSms] offer detection failed:`, e instanceof Error ? e.message : String(e))
      }
    }

    // Promote the original intake row (twilio_number IS NOT NULL) new→contacted
    // so the lead card's group status reflects that Ryan reached out.
    const { data: intake } = await sb
      .from("leads")
      .select("id, status")
      .eq("caller_phone", phone)
      .not("twilio_number", "is", null)
      .order("created_at", { ascending: false })
      .limit(1)
    const intakeRow = intake?.[0]
    if (intakeRow && intakeRow.status === "new") {
      const { error: promoteErr } = await sb
        .from("leads")
        .update({ status: "contacted" })
        .eq("id", intakeRow.id)
      if (promoteErr) console.error("[sendLeadSms] Status promote failed:", promoteErr)
    }

    // Reset the drip cadence clock — a manual Send is a real touch.
    if (loggedId) {
      try {
        await registerManualTouch(sb, { id: loggedId, caller_phone: phone, email: null })
      } catch (e) {
        console.warn("[sendLeadSms] cadence reset failed:", e instanceof Error ? e.message : String(e))
      }
    }
  } catch (e) {
    logError = e instanceof Error ? e.message : String(e)
    console.error("[sendLeadSms] Insert threw:", logError)
  }

  return { success: true, status: 200, messageSid, leadId: loggedId, logError }
}

// Lead alerts post from the Marketing bot (@Marketing6677bot) since
// 2026-08-27 — Ryan retired Thadius as his day-to-day bot. Replies to these
// alerts land on /api/campaign/telegram, which routes lead-alert replies
// through sendLeadSms (lead line). Falls back to the legacy token if the
// campaign bot isn't configured.
export function leadAlertBotToken(): string | undefined {
  return process.env.CAMPAIGN_BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN
}

// Machine-health alerts (Mac mini, bridge, disk) post from the helper bot
// (@LRGHelperBot, OPS_BOT_TOKEN). Anything about a person stays on
// sendTelegramAlert. Falls back down the chain until OPS_BOT_TOKEN is set.
export function opsAlertBotToken(): string | undefined {
  return process.env.OPS_BOT_TOKEN || process.env.CAMPAIGN_BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN
}

export interface TelegramButton {
  text: string
  // callback_data (handled by /api/campaign/telegram) or a URL to open.
  data?: string
  url?: string
}

function inlineKeyboard(buttons: TelegramButton[][]) {
  return {
    inline_keyboard: buttons.map((row) =>
      row.map((b) => (b.url ? { text: b.text, url: b.url } : { text: b.text, callback_data: b.data ?? "" }))
    ),
  }
}

// Returns whether Telegram accepted the message — callers that must not
// fail silently (the website-lead alert) check it; the rest ignore it.
// `about` = who the alert is for (lib/alertSubject): a reply or "Draft:" to
// it finds the person by message id instead of parsing the text.
export async function sendTelegramAlert(
  text: string,
  opts?: { buttons?: TelegramButton[][]; about?: AlertSubject | null }
): Promise<boolean> {
  const token = leadAlertBotToken()
  const chatId = process.env.TELEGRAM_CHAT_ID
  if (!token || !chatId) {
    console.warn("[telegram] Missing CAMPAIGN_BOT_TOKEN/TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID")
    return false
  }
  const payload: Record<string, unknown> = { chat_id: chatId, text, parse_mode: "HTML" }
  if (opts?.buttons?.length) payload.reply_markup = inlineKeyboard(opts.buttons)
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    })
    if (!res.ok) {
      console.error(`[telegram] sendMessage failed ${res.status}: ${await res.text()}`)
      return false
    }
    if (opts?.about) await rememberAbout(res, opts.about)
    return true
  } catch (e) {
    console.error("[telegram] Alert failed:", e)
    return false
  }
}

// Plain HTML message from the helper bot — no buttons, no person attached.
// Returns whether Telegram accepted it.
export async function sendOpsAlert(text: string): Promise<boolean> {
  const token = opsAlertBotToken()
  const chatId = process.env.TELEGRAM_CHAT_ID
  if (!token || !chatId) {
    console.warn("[telegram] Missing OPS_BOT_TOKEN/CAMPAIGN_BOT_TOKEN/TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID")
    return false
  }
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: "HTML" }),
    })
    if (!res.ok) {
      console.error(`[telegram] ops alert failed ${res.status}: ${await res.text()}`)
      return false
    }
    return true
  } catch (e) {
    console.error("[telegram] Ops alert failed:", e)
    return false
  }
}

async function rememberAbout(res: Response, about: AlertSubject): Promise<void> {
  const { messageIdOf, rememberAlertSubject } = await import("./alertSubject")
  const json = await res.json().catch(() => null)
  await rememberAlertSubject(messageIdOf(json), about)
}

// Send an audio buffer to Telegram as a playable voice note. Falls back to
// sendTelegramAlert (text-only) on failure so Ryan still gets the alert.
export async function sendTelegramVoice(
  audioBuffer: Buffer,
  caption: string,
  filename: string = "voicemail.mp3",
  opts?: { buttons?: TelegramButton[][]; about?: AlertSubject | null }
): Promise<void> {
  const token = leadAlertBotToken()
  const chatId = process.env.TELEGRAM_CHAT_ID
  if (!token || !chatId) {
    console.warn("[telegram] Missing CAMPAIGN_BOT_TOKEN/TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID")
    return
  }
  try {
    const form = new FormData()
    form.append("chat_id", chatId)
    form.append("voice", new Blob([new Uint8Array(audioBuffer)], { type: "audio/mpeg" }), filename)
    form.append("caption", caption.slice(0, 1024)) // Telegram caption limit
    form.append("parse_mode", "HTML")
    if (opts?.buttons?.length) form.append("reply_markup", JSON.stringify(inlineKeyboard(opts.buttons)))

    const res = await fetch(`https://api.telegram.org/bot${token}/sendVoice`, {
      method: "POST",
      body: form,
    })
    if (!res.ok) {
      const errText = await res.text()
      console.error(`[telegram] sendVoice failed ${res.status}: ${errText}`)
      // Fall back to text-only so Ryan still gets the alert
      await sendTelegramAlert(caption, opts)
      return
    }
    if (opts?.about) await rememberAbout(res, opts.about)
  } catch (e) {
    console.error("[telegram] sendVoice threw:", e)
    await sendTelegramAlert(caption, opts)
  }
}

// Download a Twilio recording with Basic Auth and return the audio bytes.
// Twilio appends `.mp3` automatically when fetching with the .mp3 URL.
export async function fetchTwilioAudio(url: string): Promise<Buffer | null> {
  const sid = process.env.TWILIO_ACCOUNT_SID
  const token = process.env.TWILIO_AUTH_TOKEN
  if (!sid || !token) {
    console.error("[twilio-audio] Missing TWILIO credentials")
    return null
  }
  const auth = Buffer.from(`${sid}:${token}`).toString("base64")
  // Retry transient CDN errors — same failure class as Whisper 5xx. A single
  // network blip silently stamps Cold with no orphan row to recover from
  // (recording_url IS set, so retranscribe-missing won't find it unless
  // message remains null after the cold default fires).
  const MAX_ATTEMPTS = 4
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let notReady = false
    try {
      // Defensive cache: no-store. Twilio recording URLs are unique per
      // recording so cache hits would return the same audio (not stale
      // data), but the audio buffers can be multi-MB — letting Next.js
      // hold them in its fetch cache would waste serverless memory.
      const res = await fetch(url, { headers: { Authorization: `Basic ${auth}` }, cache: "no-store" })
      if (res.ok) {
        const ab = await res.arrayBuffer()
        return Buffer.from(ab)
      }
      console.error(`[twilio-audio] Fetch failed ${res.status} (attempt ${attempt}/${MAX_ATTEMPTS}): ${url}`)
      // 404 on the .mp3 means Twilio hasn't finished transcoding it yet —
      // the MP3 is produced on demand and long recordings lag the status
      // callback. Wait longer and retry. Any other 4xx won't improve.
      notReady = res.status === 404
      if (res.status < 500 && !notReady) return null
    } catch (e) {
      console.error(`[twilio-audio] Fetch threw (attempt ${attempt}/${MAX_ATTEMPTS}):`, e)
    }
    if (attempt < MAX_ATTEMPTS) await new Promise(r => setTimeout(r, (notReady ? 8000 : 2000) * attempt))
  }
  return null
}

// Bytes a complete MP3 of this recording must have (32 kbps ≈ 4,000 B/s,
// 90% of that), or 0 when there's nothing to check. The callback's
// RecordingDuration is NOT the file's length for a <Record> voicemail: it
// counts the trailing timeout="5" silence that Twilio then trims from the
// file, so a 9s voicemail arrives as "14s" and the whole file looks partial
// (2026-11-15, a DNC caller's voicemail thrown away as "download failed").
// When the bytes fall short, Twilio's stored duration — the trimmed one —
// has the final word.
export async function expectedRecordingBytes(fullUrl: string, callbackDurationSec: number | null | undefined, gotBytes: number): Promise<number> {
  const fromCallback = callbackDurationSec && callbackDurationSec > 0 ? Math.floor(callbackDurationSec * 3600) : 0
  if (!fromCallback || gotBytes >= fromCallback) return fromCallback
  const sid = process.env.TWILIO_ACCOUNT_SID
  const token = process.env.TWILIO_AUTH_TOKEN
  if (!sid || !token) return fromCallback
  try {
    const res = await fetch(fullUrl.replace(/\.mp3$/, ".json"), {
      headers: { Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString("base64")}` },
      cache: "no-store",
    })
    if (!res.ok) return fromCallback
    const stored = Number((await res.json())?.duration)
    // -1 while Twilio is still processing it.
    if (!Number.isFinite(stored) || stored <= 0) return fromCallback
    return Math.min(fromCallback, Math.floor(stored * 3600))
  } catch {
    return fromCallback
  }
}

// Cities on our mailed lists (2026-11-03). Passed to Whisper as vocabulary so
// a caller's "Los Gatos" isn't heard as "Las Vegas" (Gary, NOO Q4 A).
const WHISPER_CITY_HINTS = [
  "San Jose", "Santa Clara", "Sunnyvale", "Palo Alto", "Milpitas", "San Mateo", "Santa Cruz", "Cupertino",
  "Mountain View", "Campbell", "Foster City", "Los Gatos", "Los Altos", "Menlo Park", "San Carlos", "Saratoga",
  "Belmont", "Millbrae", "Redwood City", "San Bruno", "Monte Sereno", "Los Altos Hills", "Capitola", "Fremont",
]
const WHISPER_PROMPT = `LRG Homes. ${WHISPER_CITY_HINTS.join(", ")}.`

/** Whisper can echo its prompt back on near-silent audio: a run of our city names is that, not a caller. */
export function echoesWhisperPrompt(text: string): boolean {
  const t = text.toLowerCase()
  return WHISPER_CITY_HINTS.filter(c => t.includes(c.toLowerCase())).length >= 5
}

// OpenAI Whisper transcription. Returns the text or null on failure.
export async function transcribeAudio(
  audioBuffer: Buffer,
  filename: string = "voicemail.mp3"
): Promise<string | null> {
  const apiKey = process.env.OPENAI_API_KEY
  if (!apiKey) {
    console.warn("[whisper] OPENAI_API_KEY not set; skipping transcription")
    return null
  }
  // Retry transient failures (5xx / network blips / rate limits). A single
  // transient Whisper error used to silently lose the whole transcript — that
  // was how a real 23-min seller call got mislabeled "cold, no message".
  // A 4xx (bad request) won't get better on retry, so we stop on those.
  const MAX_ATTEMPTS = 3
  let usePrompt = true
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const form = new FormData()
      form.append("file", new Blob([new Uint8Array(audioBuffer)], { type: "audio/mpeg" }), filename)
      form.append("model", "whisper-1")
      if (usePrompt) form.append("prompt", WHISPER_PROMPT)
      const res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}` },
        body: form,
      })
      if (res.ok) {
        const json = await res.json() as { text?: string }
        const text = (json.text ?? "").trim()
        if (usePrompt && echoesWhisperPrompt(text)) {
          console.warn(`[whisper] transcript echoed the city hints; retrying without them`)
          usePrompt = false
          attempt -= 1 // the retry doesn't count against the failure budget
          continue
        }
        return text || null
      }
      const errText = await res.text()
      const retryable = res.status === 429 || res.status >= 500
      console.error(`[whisper] Transcription failed ${res.status} (attempt ${attempt}/${MAX_ATTEMPTS}): ${errText.slice(0, 300)}`)
      if (!retryable) return null
    } catch (e) {
      console.error(`[whisper] Threw (attempt ${attempt}/${MAX_ATTEMPTS}):`, e)
    }
    if (attempt < MAX_ATTEMPTS) await new Promise(r => setTimeout(r, 1500 * attempt))
  }
  return null
}

export function parseTwilioBody(body: string): URLSearchParams {
  return new URLSearchParams(body)
}


// Shared background pipeline for both inbound recording callbacks
// (/api/leads/voice/recording) and outbound call recordings
// (/api/leads/call/recording). Downloads audio, runs Whisper, optionally
// runs AI auto-triage (only when status is still "new" so manual triage
// isn't clobbered), and posts the audio + caption to Telegram.
//
// `direction` flips the Telegram caption header so Ryan can tell at a
// glance whether the recording is from an inbound voicemail/call or an
// outbound call he made.
export async function processRecordingBackground(args: {
  fullUrl: string
  callerPhone: string
  source: string
  leadId: string | null
  direction?: "inbound" | "outbound"
  // "voicemail" = the caller left a message after the greeting; "call" = a
  // recorded live conversation (inbound answered, or Ryan's outbound call).
  // Only voicemails go to Telegram (Ryan, 2026-09-09): he reads live-call
  // transcripts in the Leads tab, and the 1,024-char caption limit was
  // clipping them anyway. Defaults to "voicemail" so older callers keep
  // their alert.
  kind?: "voicemail" | "call"
  // Twilio's RecordingDuration (seconds) from the status callback. It is
  // the authoritative "was there a real conversation" signal — the byte
  // count of whatever we managed to download is not (a failed or partial
  // download looks exactly like a hang-up). See 2026-09-22 Glenda McGovern:
  // a 20-min live call was stamped "left no message" because the audio
  // fetch came back empty.
  recordingDurationSec?: number | null
  // A Jackie (AI receptionist) conversation, not a voicemail (lib/jackie.ts):
  // the transcript is labelled, her promised callback becomes an Owed
  // follow-up, and the Telegram note says it was Jackie.
  jackie?: boolean
}): Promise<void> {
  const { fullUrl, callerPhone, source, leadId } = args
  const direction = args.direction ?? "inbound"
  const kind = args.kind ?? (direction === "outbound" ? "call" : "voicemail")
  try {
    // Twilio fires the recording status callback the moment the recording
    // resource is created, but the MP3 at RecordingUrl may not be fully
    // encoded yet — especially on longer calls. Downloading immediately
    // returns a partial or empty file, causing Whisper to return null.
    // 10 seconds covers encoding lag for any realistic call length.
    await new Promise(r => setTimeout(r, 10_000))
    let audio = await fetchTwilioAudio(fullUrl)

    // Partial-file guard. Twilio serves the .mp3 while it is still being
    // encoded on long recordings, so a 200 with fewer bytes than the
    // duration implies is a truncated file — Whisper would happily return
    // a transcript of the first N minutes and nothing downstream would
    // know it was cut off. 32 kbps ≈ 4,000 B/s; require 90% of that.
    const durationSecForSize = args.recordingDurationSec ?? 0
    const expectedBytes = audio ? await expectedRecordingBytes(fullUrl, durationSecForSize, audio.length) : 0
    let partial = !!audio && expectedBytes > 0 && audio.length < expectedBytes
    for (let i = 1; i <= 3 && partial; i++) {
      console.warn(`[recording-bg] Lead ${leadId} audio is ${audio!.length} bytes but ${durationSecForSize}s implies ≥${expectedBytes} — partial file, re-downloading (${i}/3)`)
      await new Promise(r => setTimeout(r, 15_000))
      const again = await fetchTwilioAudio(fullUrl)
      if (again && again.length > audio!.length) audio = again
      partial = !!audio && audio.length < expectedBytes
    }
    if (partial) {
      console.error(`[recording-bg] Lead ${leadId} audio still partial after retries (${audio!.length}/${expectedBytes} bytes) — not transcribing a truncated file; left for the rescue sweep`)
      audio = null
    }

    let transcription: string | null = null
    // Sales Coach (2026-11-02): <Dial> recordings are dual-channel now, so
    // a live call or an outbound voicemail gets a speaker-separated
    // "Ryan: / Lead:" transcript (lib/coach/transcript). Inbound <Record>
    // voicemails are mono and keep the mixed-track path. Any dual failure
    // falls back to it too.
    // Jackie's calls split the same way (2026-11-04, Ryan: her card showed
    // one run-on block) as "Jackie: / Caller:". The caller is the parent
    // leg (channel 0) and she is the <Dial><Sip> leg (channel 1). `separated`
    // and the talk ratio stay Ryan-only — they feed the Sales Coach.
    let separated = false
    let talkRatio: number | null = null
    // How long callers waited on Jackie, from the recording (2026-11-05).
    let jackieTiming: import("@/lib/coach/transcript").ReplyTiming | null = null
    if (audio) {
      if (args.jackie) {
        const { transcribeDualChannel } = await import("@/lib/coach/transcript")
        const dual = await transcribeDualChannel({ mp3Url: fullUrl, ryanChannel: 1, otherLabel: "Caller", selfLabel: "Jackie", measureReplies: true })
        if (dual) {
          transcription = dual.labeled
          jackieTiming = dual.replies ?? null
        }
      }
      if (kind === "call" && !args.jackie) {
        const { transcribeDualChannel } = await import("@/lib/coach/transcript")
        const dual = await transcribeDualChannel({ mp3Url: fullUrl, ryanChannel: direction === "outbound" ? 0 : 1, otherLabel: "Lead" })
        if (dual) {
          transcription = dual.labeled
          separated = true
          const total = dual.ryanSec + dual.otherSec
          talkRatio = total > 0 ? dual.ryanSec / total : null
        }
      }
      if (!transcription) transcription = await transcribeAudio(audio)
      if (transcription && args.jackie) {
        const { JACKIE_TRANSCRIPT_PREFIX } = await import("@/lib/jackie")
        transcription = JACKIE_TRANSCRIPT_PREFIX + transcription
      }
      if (transcription && leadId) {
        try {
          const sb = getLeadsClient()
          // Phase 7C-may8 Bug 5: if the caller spoke a mobile-home address
          // ("123 Main St lot 5"), flag the lead as junk so it filters out.
          const update: Record<string, unknown> = { message: transcription }
          if (isMobileHome(transcription)) update.is_junk = true
          const { error } = await sb
            .from("leads")
            .update(update)
            .eq("id", leadId)
          if (error) console.error("[recording-bg] Transcription save failed:", error)
          else console.log(`[recording-bg] Saved transcription for lead ${leadId}`)
        } catch (e) {
          console.error("[recording-bg] Transcription save threw:", e)
        }
      }
    }

    // Website call ladder (lib/websiteLead): a long outbound call the status
    // callback couldn't call either way — the transcript decides whether it
    // was a conversation or a voicemail ("just tried you" follows the latter).
    if (direction === "outbound" && leadId) {
      try {
        const { classifyLadderCall } = await import("@/lib/websiteLead")
        await classifyLadderCall(getLeadsClient(), leadId, transcription)
      } catch (e) {
        console.error("[ladder] classify failed:", e instanceof Error ? e.message : String(e))
      }
    }

    // Outbound calls get a short summary saved to `ai_notes` (Ryan made
    // the call and already knows the classification, so no triage — just
    // a "what was discussed / next steps" line for the timeline).
    // We ALSO run analyze-call on the transcript to extract a follow-up
    // recommendation (date + reason). The status portion of that result
    // is dropped via applyFollowupOnlyResult — Ryan made the call and
    // already knows where the lead stands.
    // A real two-way conversation (not a voicemail, not Jackie): the
    // analyzer is shown the card's property details and returns the updated
    // set, and what it establishes (meeting set, number given) is handed to
    // the Sales Coach as fact.
    const liveCall = kind === "call" && !args.jackie && (args.recordingDurationSec ?? 0) >= 120
    const liveCardDetails = async (): Promise<PropertyDetail[] | null> => {
      if (!liveCall || !leadId) return null
      const sb = getLeadsClient()
      const { data } = await sb.from("leads").select("id, caller_phone, email, property_details").eq("id", leadId).maybeSingle()
      if (!data) return null
      return (await cardPropertyDetails(sb, data as { id: string; caller_phone: string | null; email: string | null; property_details: unknown })).details
    }
    let callAnalysis: AnalyzeCallResult | null = null
    let outboundSummary: string | null = null
    if (direction === "outbound" && transcription && leadId) {
      outboundSummary = await summarizeOutboundCall(transcription)
      if (outboundSummary) {
        try {
          const sb = getLeadsClient()
          const { error } = await sb
            .from("leads")
            .update({ ai_notes: outboundSummary })
            .eq("id", leadId)
          if (error) console.error("[summarize] Update failed:", error)
          else console.log(`[summarize] Saved outbound summary for lead ${leadId}: ${outboundSummary}`)
        } catch (e) {
          console.error("[summarize] Save threw:", e)
        }
      }
      try {
        // 2026-05-11 Fix 2 — pull prior conversation history so the
        // analyzer can extract name / property / follow-up context from
        // the FULL cluster, not just this single outbound recording.
        const sb = getLeadsClient()
        const clusterHistory = await fetchClusterHistory(sb, {
          callerPhone,
          excludeId: leadId,
        })
        const followup = await analyzeCallTranscript(transcription, { clusterHistory, cardDetails: await liveCardDetails() })
        if (followup) {
          callAnalysis = followup
          await applyFollowupOnlyResult(leadId, followup, { liveCall })
          if (followup.recommended_followup_date) {
            console.log(`[followup-only] Lead ${leadId} → ${followup.recommended_followup_date}: ${followup.followup_reason}`)
          }
        }
      } catch (e) {
        console.error("[followup-only] Threw:", e)
      }
    }

    // Phase 7D — single analyzer pass for every inbound recording.
    // Writes temperature + ai_summary + name + property_address + email +
    // follow-up. Lifecycle status is left alone for Ryan to manage.
    //
    // If there's no transcript (caller hung up without leaving a message, or
    // Whisper failed) OR the analyzer can't produce a result, we fall back to
    // applyColdNoSignalDefault — the lead is still real, so it gets a cold
    // badge + a 6-month nurture follow-up instead of a blank badge and no
    // follow-up forever.
    let analysis: AnalyzeCallResult | null = null
    // Hidden caller ID: read the number they said on the call FIRST (once —
    // reused by the card update below), so the analyzer gets THAT person's
    // history. The "Anonymous" placeholder itself never keys history
    // (fetchClusterHistory → contactPhone): every blocked caller shares it.
    let spokenCallback: { number: string | null; unclear: boolean } | null = null
    if (direction === "inbound" && isAnonymousCaller(callerPhone) && transcription && leadId) {
      try {
        const { extractSpokenCallback } = await import("@/lib/spokenNumber")
        spokenCallback = await extractSpokenCallback(transcription)
      } catch (e) {
        console.error(`[spoken-number] extract threw for ${leadId}:`, e)
      }
    }
    if (direction === "inbound" && leadId) {
      if (transcription) {
        try {
          // 2026-05-11 Fix 2 — same cluster-history wiring as the outbound
          // path. Especially important for follow-up voicemails ("I'm busy,
          // call me back") that don't restate the lead's name / property
          // from earlier rows in the cluster.
          const sb = getLeadsClient()
          const clusterHistory = await fetchClusterHistory(sb, {
            callerPhone: spokenCallback?.number ?? callerPhone,
            excludeId: leadId,
          })
          analysis = await analyzeCallTranscript(transcription, { clusterHistory, cardDetails: await liveCardDetails() })
          if (analysis) {
            callAnalysis = analysis
            await applyAnalyzeCallResult(leadId, analysis, { liveCall })
            console.log(`[analyze-call] Lead ${leadId} → ${analysis.temperature}: ${analysis.summary.slice(0, 100)}`)
          }
        } catch (e) {
          console.error("[analyze-call] Threw:", e)
        }
      }
      if (!analysis) {
        // Distinguish a genuine no-message (caller hung up → little/no audio)
        // from a TRANSCRIPTION FAILURE on a real call (substantial audio, but
        // Whisper returned nothing). Stamping the latter "cold — left no
        // message" is exactly the bug that buried Jesus's 23-min seller call.
        // Only apply the cold default when there was no real conversation to
        // lose; otherwise leave it untouched for the reconciliation pass
        // (scripts/retranscribe-missing.mjs) to recover.
        const audioBytes = audio?.length ?? 0
        const durationSec = args.recordingDurationSec ?? 0
        // 50 KB ≈ 12 seconds at Twilio's 32 kbps — anything above that is a
        // real voicemail worth preserving. Previous threshold (300 KB) missed
        // short but genuine voicemails (~30s = 120 KB) and stamped them cold.
        // Twilio's own duration is checked too: if the download failed or
        // came back partial, the byte count lies but the duration doesn't.
        const realRecording = audioBytes > 50_000 || durationSec > 12
        if (!transcription && realRecording) {
          const why = !audio
            ? (expectedBytes > 0 ? "the downloaded audio was shorter than the recording (partial file)" : "the audio download failed")
            : audioBytes <= 50_000
              ? `only ${Math.round(audioBytes / 1024)} KB downloaded (partial file)`
              : "Whisper returned nothing"
          console.error(`[analyze-call] Lead ${leadId} → NO transcript for a real ${durationSec}s recording (${why}) — NOT stamping cold; left for the rescue sweep.`)
          sendTelegramAlert(`⚠️ Transcription failed — lead ${leadId} (${callerPhone}) has a real ${durationSec ? `${Math.round(durationSec / 60)}-min ` : ""}${kind} recording but ${why}. The 15-min rescue sweep will retry; run scripts/retranscribe-missing.mjs to force it.`).catch(() => {})
        } else if (transcription) {
          // Transcript exists but analyzer returned null (AI 500, JSON parse
          // failure, etc.). The transcript IS saved so the lead is recoverable
          // — leave temperature untouched rather than stamping cold incorrectly.
          console.error(`[analyze-call] Lead ${leadId} → analyzer failed on real transcript; temperature left untouched.`)
          sendTelegramAlert(`⚠️ Call analysis failed — lead ${leadId} (${callerPhone}) has its ${kind} transcript saved but the AI summary/temperature didn't run. The 15-min rescue sweep will retry; the card's re-analyze button also works.`).catch(() => {})
        } else {
          await applyColdNoSignalDefault(leadId)
          console.log(`[analyze-call] Lead ${leadId} → cold (no-signal default: no transcript, ${audioBytes} bytes)`)
        }
      }

      // Anonymous-caller promotion. Blocked-ID callers start is_junk=true at
      // intake (most are spam). But if this one left a SUBSTANTIVE voicemail
      // — real engagement, or they gave a name / address / email — it's a
      // genuine lead. Un-junk it so it surfaces in the leads list + Follow-Up
      // tab, and if they spoke an email, stamp a drip campaign so it enters
      // the drip system like any other lead. The row is already its own card
      // (groupLeads keys anonymous rows by id), so un-junking is all it takes.
      if (isAnonymousCaller(callerPhone) && analysis) {
        const hasSubstance =
          analysis.temperature !== "cold" ||
          !!analysis.name ||
          !!analysis.property_address ||
          !!analysis.email
        if (hasSubstance) {
          try {
            const sb = getLeadsClient()
            const promote: Record<string, unknown> = { is_junk: false }
            if (analysis.email) {
              promote.drip_campaign_type = "direct_mail_email"
              promote.drip_touch_number = 0
              promote.last_drip_sent_at = new Date().toISOString()
            }
            await sb.from("leads").update(promote).eq("id", leadId)
            console.log(`[anon-promote] Lead ${leadId} un-junked — substantive voicemail${analysis.email ? " + email drip stamped" : ""}`)
          } catch (e) {
            console.error("[anon-promote] Threw:", e)
          }
        }
      }
    }

    // Jackie: did she finish the intake, and what callback did she promise?
    // The promise is Ryan's to keep, so it becomes an Owed follow-up on the
    // date she gave (default: next business day). An incomplete intake is
    // what lets the drip engine still send the missed-call text — unless
    // the caller talked with her and isn't selling (not_selling, 11-05).
    // Every call is also graded (check + timing) and the card says what
    // went wrong, if anything (jackieCheckLine).
    let jackieLines: string[] = []
    // Kept for the verdict line on the alert (lib/jackie jackieOutcomeLine).
    let jackieReview: { outcome?: string | null; outcome_note?: string | null; opted_out?: boolean } | null = null
    // Asked Jackie to come off the list — also when there's no analysis to flag.
    let jackieOptedOut = false
    if (args.jackie && leadId && transcription) {
      try {
        const { jackieCheckLine, mergeJackieCall, nextBusinessDay, reviewJackieCall } = await import("@/lib/jackie")
        jackieReview = null
        const { OWED_PREFIX } = await import("@/lib/next-touch")
        const review = await reviewJackieCall(transcription)
        jackieReview = review
        jackieOptedOut = review?.opted_out === true
        const sb = getLeadsClient()
        await mergeJackieCall(sb, leadId, {
          ...(review
            ? { intake_complete: review.intake_complete, got_address: review.got_address ?? false, callback_when: review.callback_when, callback_date: review.callback_date, spanish: review.spanish, not_selling: review.not_selling ?? false, check: review.check ?? null, outcome: review.outcome ?? null, outcome_note: review.outcome_note ?? null, reviewed_at: new Date().toISOString() }
            : { review_failed: true }),
          ...(jackieTiming ? { timing: jackieTiming } : {}),
        })
        // The caller asked Jackie to take them off the list — DNC even when
        // the generic analyzer missed it (unlabeled two-voice transcript).
        if (review?.opted_out && !analysis?.is_dnc) {
          const { markContactDnc } = await import("@/lib/dnc")
          await markContactDnc(sb, leadId, { addedBy: "ai", heardAddress: review.opt_out_address ?? null })
          if (analysis) analysis.is_dnc = true
        }
        if (review && !analysis?.is_dnc && (review.callback_when || review.intake_complete)) {
          const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(new Date())
          const date = review.callback_date ?? nextBusinessDay(today)
          const { error } = await sb.from("leads").update({
            recommended_followup_date: date,
            followup_reason: `${OWED_PREFIX}Jackie told them Ryan would call — ${review.callback_when ?? "within one business day"}`,
            followup_generated_at: new Date().toISOString(),
          }).eq("id", leadId)
          if (error) console.error(`[jackie] follow-up write failed for ${leadId}: ${error.message}`)
        } else if (review && !analysis?.is_dnc && !review.intake_complete && !review.not_selling) {
          // Hung up on Jackie before saying why (Ryan 2026-11-05: a mailer
          // caller asking for him by name is a hand-raiser — call back the
          // same day, not the analyzer's "vague, 6-month" date).
          // The missed-call text still goes out; the engine exempts it from
          // the follow-up hold.
          const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(new Date())
          const { error } = await sb.from("leads").update({
            recommended_followup_date: today,
            followup_reason: "Called about your letter and got off the phone with Jackie before saying why — call them back today.",
            followup_generated_at: new Date().toISOString(),
          }).eq("id", leadId)
          if (error) console.error(`[jackie] hang-up follow-up write failed for ${leadId}: ${error.message}`)
        }
        if (review) {
          jackieLines = [
            review.callback_when ? `📅 Callback promised: ${review.callback_when}${review.callback_date ? ` (${review.callback_date})` : ""}` : "📅 No callback time set",
            review.opted_out || analysis?.is_dnc
              ? "🚫 Asked to come off the list — DNC'd, no missed-call text"
              : review.intake_complete ? "✅ Intake complete"
              : review.not_selling ? "👋 Talked with Jackie, not selling — no missed-call text"
              : "⚠️ Intake incomplete — the missed-call text will still go out",
          ]
          // Ryan calls without knowing which house (2026-11-20). The line
          // stays quiet when the address came some other way (the name the
          // letter went to, an earlier call).
          if (!review.got_address && !review.opted_out && !analysis?.is_dnc && (review.callback_when || review.intake_complete)) {
            let q = sb.from("leads").select("id").not("property_address", "is", null).limit(1)
            q = callerPhone && !isAnonymousCaller(callerPhone) ? q.or(`id.eq.${leadId},caller_phone.eq.${callerPhone}`) : q.eq("id", leadId)
            const { data: known } = await q
            if (!known?.length) jackieLines.push("📍 No property address — ask which house when you call")
          }
          if (review.spanish) jackieLines.push("🇲🇽 Spanish speaker — team callback")
        }
        const check = jackieCheckLine(review?.check, jackieTiming)
        if (check) jackieLines.push(check)
      } catch (e) {
        console.error(`[jackie] post-call review threw for ${leadId}:`, e)
      }
    }

    // Hidden caller ID, but they said a number to reach them at (2026-11-13):
    // the row takes it (lib/spokenNumber — the digits must be in what the
    // caller said), so the card and the alert's Call back can dial them.
    // Jackie calls and plain voicemails alike; never on an opt-out.
    let reachPhone = callerPhone
    let numberFromCall = false
    let spokenUnclear = false
    if (direction === "inbound" && isAnonymousCaller(callerPhone) && transcription && leadId && !analysis?.is_dnc && !jackieOptedOut) {
      try {
        const { adoptSpokenNumber } = await import("@/lib/spokenNumber")
        const spoken = spokenCallback ?? { number: null, unclear: false }
        if (spoken.number) {
          const adopted = await adoptSpokenNumber(getLeadsClient(), leadId, spoken.number, {
            ownNumbers: Array.from(OWNED_NUMBERS).concat(envOwnedLast10()),
            // They want a call back — not spam — unless intake junked it as a mobile home.
            unjunk: !isMobileHome(transcription),
          })
          if (adopted.ok) {
            reachPhone = adopted.phone
            numberFromCall = true
            console.log(`[spoken-number] Lead ${leadId} took the number given on the call${adopted.joinedExistingCard ? " — joined an existing card" : ""}${adopted.viaBestNumber ? " (their best number)" : ""}`)
          } else {
            console.warn(`[spoken-number] Lead ${leadId} kept its placeholder: ${adopted.reason}${adopted.detail ? ` (${adopted.detail})` : ""}`)
          }
        } else if (spoken.unclear) {
          spokenUnclear = true
        }
      } catch (e) {
        console.error(`[spoken-number] threw for ${leadId}:`, e)
      }
    }

    // Automatic status (2026-10-24): every transcript — voicemail, answered
    // call, Ryan's callback — is a chance for the person to become a lead or
    // go to Nurture. Best-effort; runAutoStatusForLead never throws.
    if (transcription && leadId) {
      const { runAutoStatusForLead } = await import("@/lib/leadStatus")
      await runAutoStatusForLead(leadId)
    }

    // Sales Coach rating (lib/coach/rate): every call Ryan went into — his
    // outbound calls (voicemail or conversation) and inbound calls he
    // answered — gets a score + critique on Telegram and coach_rating on
    // the row. Short calls and Jackie's are skipped inside. Never throws.
    if (kind === "call" && !args.jackie && transcription && leadId) {
      const { callFacts, rateLeadCall } = await import("@/lib/coach/rate")
      await rateLeadCall({
        leadId, callerPhone, direction, transcript: transcription, separated, talkRatio,
        durationSec: args.recordingDurationSec ?? null,
        facts: callFacts(callAnalysis),
      })
    }

    if (kind !== "voicemail") {
      console.log(`[recording-bg] ${direction} live-call recording for lead ${leadId} — transcript saved, no Telegram post`)
      return
    }

    const shownPhone = numberFromCall ? `${reachPhone} (hidden caller ID — number given on the call)` : callerPhone
    const header = args.jackie
      ? `🤖 Jackie took a call — <b>${source}</b> — ${shownPhone}`
      : `🎙️ New voicemail — <b>${source}</b> — ${shownPhone}`
    // Who and which house, right under the header (Ryan, 2026-11-25: he looks
    // the house up from the alert and calls back). Read now, after the
    // analysis and the mail match, so a street corrected from the mailing
    // list is the one shown; an earlier row of the same caller fills a gap.
    const whoLines: string[] = []
    try {
      const html = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      let q = getLeadsClient().from("leads").select("id, name, property_address, mail_record_id, jackie_call").order("created_at", { ascending: false }).limit(20)
      q = reachPhone && !isAnonymousCaller(reachPhone) ? q.or(`id.eq.${leadId},caller_phone.eq.${reachPhone}`) : q.eq("id", leadId)
      const { data: rows } = await q
      const known = (rows ?? []) as { id: string; name: string | null; property_address: string | null; mail_record_id: string | null; jackie_call: { ending?: string } | null }[]
      // How it went, first (Ryan 2026-11-25): the reviewer's read plus what
      // the live watcher saw when the line dropped.
      if (args.jackie) {
        const { jackieOutcomeLine } = await import("@/lib/jackie")
        const ending = known.find(r => r.id === leadId)?.jackie_call?.ending ?? null
        const verdict = jackieOutcomeLine(jackieReview as never, ending as never)
        if (verdict) whoLines.push(`<b>${html(verdict)}</b>`)
      }
      const name = known.find(r => r.name?.trim())?.name?.trim()
      const withAddress = known.find(r => r.property_address?.trim())
      if (name) whoLines.push(`👤 <b>${html(name)}</b>`)
      if (withAddress) {
        const address = withAddress.property_address!.trim()
        const onList = known.some(r => r.mail_record_id)
        whoLines.push(`🏠 <a href="https://www.google.com/search?q=${encodeURIComponent(address)}">${html(address)}</a>${onList ? "" : " (as heard, not matched to a letter)"}`)
      }
    } catch (e) {
      console.error(`[recording-bg] name/address lines failed for ${leadId}:`, e)
    }
    const captionLines = [header, ...whoLines, ...(jackieLines.length ? ["", ...jackieLines] : [])]
    if (spokenUnclear) captionLines.push("", "☎️ They gave a callback number, but it couldn't be read cleanly — check the recording.")
    // A Jackie call runs minutes, and Telegram cuts captions at 1,024
    // chars — so her summary goes first and the transcript last.
    const summaryLine = analysis
      ? `${TEMPERATURE_BADGE[analysis.temperature].emoji} <b>${TEMPERATURE_BADGE[analysis.temperature].label}</b> — ${analysis.summary}`
      : null
    if (args.jackie && summaryLine) captionLines.push("", summaryLine)
    if (transcription) {
      const shown = args.jackie
        ? transcription.replace(/^\[Call answered by Jackie[^\]]*\]\n/, "")
        : transcription
      captionLines.push("", `📝 ${shown}`)
    } else {
      captionLines.push("", `🔗 ${fullUrl}`)
    }
    if (!args.jackie && summaryLine) captionLines.push("", summaryLine)
    if (outboundSummary) {
      captionLines.push("", `🤖 Summary: ${outboundSummary}`)
    }
    const caption = captionLines.join("\n")

    // 📞 Call back — the same recorded relay as the card's Call button
    // (rings Ryan's cell, then dials the caller from the line they called;
    // DNC numbers are refused in startLeadCall).
    const { callButton } = await import("@/lib/websiteLead")
    const buttons = callButton(reachPhone, "📞 Call back")
    const about = { kind: "lead" as const, leadId, phone: reachPhone }
    if (audio) {
      await sendTelegramVoice(audio, caption, "voicemail.mp3", { buttons, about })
    } else {
      await sendTelegramAlert(caption, { buttons, about })
    }
    // Reply Planner: plan + draft as a second message (non-blocking). An
    // opt-out gets one too — the "you're off my list" confirmation (one reply
    // after an opt-out is allowed through the DNC gate, lib/dnc.ts).
    if (analysis) {
      const { triggerTelegramDraft } = await import("@/lib/reply/telegram")
      await triggerTelegramDraft(leadId)
    }
  } catch (e) {
    console.error("[recording-bg] Threw:", e)
  }
}

// Inbound text → the same analyzer as calls (2026-10-24). Before this a text
// only got a reply plan: nothing pulled "I'm John, 123 Main St" onto the
// card, so texters never linked to their mailed record. The prior thread
// rides along as cluster history so an address on text 3 still counts.
// Fill-if-empty (applyAnalyzeCallResult): never overwrites Ryan's edits.
// Then automatic status. Runs in waitUntil from the SMS webhook.
export async function processInboundTextBackground(leadId: string, callerPhone: string, body: string): Promise<void> {
  try {
    if (!body.trim()) return
    const sb = getLeadsClient()
    const clusterHistory = await fetchClusterHistory(sb, { callerPhone, excludeId: leadId })
    const analysis = await analyzeCallTranscript(body, { clusterHistory, channel: "text" })
    if (analysis) {
      await applyAnalyzeCallResult(leadId, analysis, { channel: "text" })
      console.log(`[analyze-text] Lead ${leadId} → ${analysis.temperature}: ${analysis.summary.slice(0, 100)}`)
    } else {
      console.error(`[analyze-text] Lead ${leadId} → analyzer returned nothing`)
      await sendTelegramAlert(`⚠️ Text analysis failed — lead ${leadId} (${callerPhone}): the text is saved but name / address / follow-up were not extracted. The card's re-analyze button retries.`).catch(() => {})
    }
    const { runAutoStatusForLead } = await import("@/lib/leadStatus")
    await runAutoStatusForLead(leadId)
  } catch (e) {
    console.error("[analyze-text] Threw:", e instanceof Error ? e.message : String(e))
  }
}

// Brief summary of an outbound call. The inbound flow uses the unified
// `analyzeCallTranscript` (which writes summary + temperature + name +
// property + follow-up); for outbound, Ryan made the call himself and
// already knows the context, so we just save a short "what was discussed /
// next steps" line to ai_notes for the timeline.
export async function summarizeOutboundCall(
  transcription: string
): Promise<string | null> {
  if (!hasLlmKey()) {
    console.warn("[summarize] ANTHROPIC_API_KEY not set; skipping outbound summary")
    return null
  }

  // Until 2026-09-09 this asked for "1-2 sentences" under a 120-token cap.
  // A voicemail fits; a 20-minute seller conversation does not — the notes
  // were cut mid-sentence and the specifics Ryan actually needed (price
  // history, rents, what was agreed) fell off the end. The length now
  // scales with the call and the budget is generous; a short call still
  // gets a short note because the prompt says so, not because the API
  // clipped it.
  const prompt = `You are summarizing a phone call between Ryan (a real estate investor) and a lead. Based on the transcript below, write the notes Ryan will read before his next call with this person. No labels, no markdown, no bullets, no quotes — plain prose.

Length scales with the call: a voicemail or a quick "call me back" is one or two sentences; a real conversation is one paragraph (up to ~6 sentences); a long one (15 minutes or more of real talk) may run to two paragraphs so nothing that matters to the deal is dropped. Never pad a short call.

Always capture, when present: who Ryan spoke with, what the property is, anything the seller said about price, condition, tenants/rents, timeline or motivation, any number Ryan offered and how the seller responded, and the agreed next step. Also, when they came up: who lives in the house and on what terms (family or tenant, paying or not, any lease, whether they are expected to leave willingly); what is owed on it (mortgage, liens) and any other debts the seller wants to clear; who else has a say in the decision; and anything either side promised to do. If a meeting was set, give the day, time, place and who will be there. Property specifics — bed/bath count, multi-unit mix (e.g. duplex: 1x 3bd/2ba + 1x 2bd/1ba), per-unit or total monthly rents, vacancy status — go in explicitly. They're load-bearing details for Ryan; don't drop them to save words. Anchor on how the call ENDED (agreed / declined / undecided), not on how friendly the middle was.

TRANSCRIPT:
"${transcription}"`

  try {
    const out = await completeText({ model: SONNET, prompt, maxTokens: 1200, thinking: false, tag: "[summarize]" })
    const content = out.text
    if (!content) return null
    // Strip surrounding quote marks if the model wrapped its response.
    return content.replace(/^["'`]+|["'`]+$/g, "").trim() || null
  } catch (e) {
    console.error("[summarize] Threw:", e)
    return null
  }
}


// Phase 7D — single Sonnet pass per call transcript. Replaces the older
// triage/analyze split. Extracts:
//   - temperature (hot/warm/cold) — drives the read-only badge in the UI
//   - summary — 2-6 sentence plain paragraph, rendered as the AI block on
//     the lead card (replaces the old verbose multi-bullet ai_summary)
//   - name + property_address — best-effort, written if AI confidence is
//     sufficient (Ryan can hand-correct via EditableInlineField)
//   - recommended_followup_date + followup_reason — drives the Follow-Up
//     sub-tab; defaulted to T+24h with a generic reason if AI didn't return
//     one (see applyAnalyzeCallResult)
//
// LIFECYCLE STATUS IS NEVER WRITTEN BY THE AI. Ryan owns the lifecycle
// dropdown; temperature is the AI's lane.
//
// Used by /api/leads/[id]/analyze-call (manual / Ryan-driven) and
// processRecordingBackground (auto on every inbound recording).

// A single property a seller owns. One contact (cluster) can own several —
// a duplex AND a single-family, etc. — so leads.property_details is an ARRAY
// of these. Every field is a free-form nullable string: real-world transcript
// language is messy ("2-3 units", "duplex + ADU", "approx 2,400 sqft") and we
// want to surface it verbatim, not force it through numeric parsing. `label`
// is the address (or a short tag) that distinguishes one property from another
// on the card and is the key the sticky merge matches on across calls.
export interface PropertyDetail {
  label: string | null            // address / short tag — distinguishes properties
  property_type: string | null    // "Duplex" | "Single-family" | "Triplex" | ...
  units: string | null            // "2", "4 units" — how many doors
  unit_mix: string | null         // "1× 3bd/2ba · 1× 2bd/1ba", or single "3bd/2ba"
  rents: string | null            // "$2,800 + $2,100/mo", "grossing ~$8k/mo"
  occupancy: string | null        // "both occupied, MTM", "1 vacant"
  square_footage: string | null   // "~2,400 sqft"
  lot_size: string | null         // "6,000 sqft lot", "0.25 ac"
  year_built: string | null       // "1978"
  notes: string | null            // anything else pertinent the others don't cover
}

const PROPERTY_DETAIL_FIELDS: (keyof PropertyDetail)[] = [
  "label", "property_type", "units", "unit_mix", "rents",
  "occupancy", "square_footage", "lot_size", "year_built", "notes",
]

// Coerce an arbitrary value (AI output, DB JSONB, or PATCH body) into a clean
// PropertyDetail[]. Drops non-object entries, keeps only known string fields,
// trims, and discards any property that ended up entirely empty. Returns []
// for anything unusable so callers never have to null-check the array shape.
export function parsePropertyDetails(raw: unknown): PropertyDetail[] {
  if (!Array.isArray(raw)) return []
  const out: PropertyDetail[] = []
  for (const item of raw) {
    if (!item || typeof item !== "object") continue
    const src = item as Record<string, unknown>
    const prop = {} as PropertyDetail
    let hasAny = false
    for (const f of PROPERTY_DETAIL_FIELDS) {
      const v = src[f]
      if (typeof v === "string" && v.trim()) {
        prop[f] = v.trim()
        hasAny = true
      } else if (typeof v === "number" && Number.isFinite(v)) {
        prop[f] = String(v)
        hasAny = true
      } else {
        prop[f] = null
      }
    }
    if (hasAny) out.push(prop)
  }
  return out
}

// Normalize a property label/address for fuzzy matching across calls: lowercase,
// strip everything but letters+digits. "2127 Los Gatos Rd." and "2127 los gatos
// road" won't be identical, but the leading street number + name overlap is
// enough for the substring test in mergePropertyDetails to tie them together.
function normPropLabel(label: string | null): string {
  return (label || "").toLowerCase().replace(/[^a-z0-9]/g, "")
}

// Sticky per-property merge. `existing` is what's already on the lead row;
// `incoming` is what the AI just extracted from the latest transcript. Rules:
//   • Match an incoming property to an existing one by label similarity
//     (normalized equality or substring either way). On a match, fill ONLY the
//     existing property's empty fields from the incoming one — a value Ryan (or
//     an earlier richer call) already captured is never overwritten by a later
//     vaguer mention.
//   • An incoming property with no existing match is appended.
//   • Existing properties the AI didn't mention this round are KEPT untouched —
//     a 20-second "call me back" voicemail must not wipe Steve's second property.
// This mirrors the fill-if-empty hands-off rule used for name/property_address.
//
// 2026-11-05 — two additions:
//   • Labels that open with the same house number are the same property
//     ("261 Mapel Drive" heard on a call vs "261 Maple Dr" on the card, or
//     "265 (seller's other house)"). Without this a seller's card grew three
//     entries for one house, one per spelling.
//   • `preferIncoming`: for a long live conversation the analyzer is shown
//     the card's current details and returns the updated set, so its values
//     replace the card's on a matched property (labels stay the card's).
//     Everything else keeps the fill-only rule.
function leadingHouseNumber(label: string | null): string | null {
  const m = /^\s*(\d{1,6})\b/.exec(label || "")
  return m ? m[1] : null
}

export function mergePropertyDetails(
  existing: unknown,
  incoming: unknown,
  opts?: { preferIncoming?: boolean }
): PropertyDetail[] {
  const base = parsePropertyDetails(existing)
  const fresh = parsePropertyDetails(incoming)
  for (const inc of fresh) {
    const incKey = normPropLabel(inc.label)
    const incNum = leadingHouseNumber(inc.label)
    const match =
      incKey.length >= 4
        ? base.find((b) => {
            const bKey = normPropLabel(b.label)
            return (
              bKey.length >= 4 &&
              (bKey === incKey || bKey.includes(incKey) || incKey.includes(bKey))
            )
          }) ?? (incNum ? base.find((b) => leadingHouseNumber(b.label) === incNum) : undefined)
        : // Unlabeled incoming property: only auto-merge when there's exactly
          // one existing property to merge into, otherwise we'd risk folding a
          // genuinely-new second property into the wrong one. Else append.
          base.length === 1
          ? base[0]
          : undefined
    if (match) {
      for (const f of PROPERTY_DETAIL_FIELDS) {
        if (!inc[f]) continue
        if (!match[f] || (opts?.preferIncoming && f !== "label")) match[f] = inc[f]
      }
    } else {
      base.push(inc)
    }
  }
  return base
}

// What the card shows for a person's properties, and the row it reads them
// from — the same rule as the Leads tab (groupLeads): the newest inbound
// row's details when it has any, else the newest row that has some.
// The analyzer's persisters merge into THIS set and write the result back to
// that row too. Before 2026-11-05 they merged into the fresh row alone, so
// everything a seller said on a call Ryan placed sat on the outbound call
// row while the card kept showing what her last text had produced.
export async function cardPropertyDetails(
  sb: SupabaseClient,
  row: { id: string; caller_phone?: string | null; email?: string | null; property_details?: unknown }
): Promise<{ details: PropertyDetail[]; anchorId: string | null }> {
  const own = parsePropertyDetails(row.property_details)
  let q = sb.from("leads").select("id, created_at, twilio_number, lead_type, property_details").order("created_at", { ascending: false }).limit(80)
  if (row.caller_phone && !isAnonymousCaller(row.caller_phone)) q = q.eq("caller_phone", row.caller_phone)
  else if (row.email) q = q.eq("email", row.email)
  else return { details: own, anchorId: null }
  const { data, error } = await q
  if (error || !data?.length) return { details: own, anchorId: null }
  const rows = data as Array<{ id: string; twilio_number: string | null; lead_type: string | null; property_details: unknown }>
  const anchor = rows.find((r) => !!r.twilio_number || r.lead_type === "form") ?? rows[0]
  const anchorDetails = parsePropertyDetails(anchor.property_details)
  const details = anchorDetails.length
    ? anchorDetails
    : rows.map((r) => parsePropertyDetails(r.property_details)).find((d) => d.length > 0) ?? own
  return { details, anchorId: anchor.id }
}

// The card's summary is cached against the newest row's created_at. A
// transcript lands minutes after its row is created, so a card opened in
// between keeps a "waiting on the call" paragraph forever. Clearing the
// stamp on every row of the person makes the next open regenerate it.
// Inbound analysis has done this since 2026-05-11; calls Ryan places did
// not until 2026-11-05.
async function invalidateClusterSummary(
  sb: SupabaseClient,
  leadId: string,
  who: { caller_phone?: string | null; email?: string | null } | null | undefined
): Promise<void> {
  try {
    let invQ = sb.from("leads").update({ ai_summary_generated_at: null })
    if (contactPhone(who?.caller_phone)) invQ = invQ.eq("caller_phone", who!.caller_phone!)
    else if (who?.email) invQ = invQ.eq("email", who.email)
    else return
    const { error: invErr } = await invQ
    if (invErr) console.error(`[analyze-call] cluster cache invalidate failed for ${leadId}:`, invErr.message)
  } catch (e) {
    console.error(`[analyze-call] cluster cache invalidate threw for ${leadId}:`, e)
  }
}

// When the analyzer names an address for a row that has none, the card's
// own spelling of that house wins over the transcript's ("261 Mapel Drive"
// heard vs "261 Maple Dr" from the mailing list). Same house number only —
// a different number is a different property and is kept as heard.
async function knownClusterAddress(
  sb: SupabaseClient,
  row: { id: string; caller_phone?: string | null; email?: string | null },
  heard: string
): Promise<string> {
  const num = leadingHouseNumber(heard)
  if (!num) return heard
  let q = sb.from("leads").select("property_address, mail_record_id").neq("id", row.id).order("created_at", { ascending: false }).limit(20)
  if (row.caller_phone && !isAnonymousCaller(row.caller_phone)) q = q.eq("caller_phone", row.caller_phone)
  else if (row.email) q = q.eq("email", row.email)
  else return heard
  const { data, error } = await q
  if (error) return heard
  // The mailed record's spelling beats any transcript's: a cluster whose
  // first row was misheard handed the mishearing to every later row
  // ("4411 Conchatel" for Concerto Dr, 2026-11-09).
  const recordId = (data ?? []).map((r) => r.mail_record_id as string | null).find(Boolean)
  if (recordId) {
    const { data: rec } = await sb.from("mail_records").select("site_address, site_city, site_zip").eq("id", recordId).maybeSingle()
    const line = rec ? mailRecordSiteLine(rec as { site_address: string | null; site_city: string | null; site_zip: string | null }) : null
    if (line && leadingHouseNumber(line) === num) return line
  }
  const known = (data ?? []).map((r) => ((r.property_address as string | null) ?? "").trim()).find((a) => a && leadingHouseNumber(a) === num)
  return known || heard
}

export interface AnalyzeCallResult {
  temperature: Temperature
  // Reply Planner (2026-09-24): first plan chip, see EmailTriageResult.moment.
  moment?: string | null
  summary: string
  name: string | null
  property_address: string | null
  // Who the letter was addressed to, when the caller says and it isn't them
  // ("you keep sending this to Krishna Singh and Family Trust", 2026-11-20).
  // Finds the mailed house when the caller's own surname can't
  // (autoLinkMailRecord letterName). Null when not said.
  letter_name?: string | null
  // Email the caller stated out loud — incl. spelled-out / "at gmail dot
  // com" forms, normalized. Lets a call-only lead get an email on the card
  // (and the send-email path) without Ryan typing it in. null if none said.
  email: string | null
  recommended_followup_date: string | null
  followup_reason: string | null
  // True when the seller explicitly opted out ("don't call me again," "take
  // me off your list," hostile opt-out). applyAnalyzeCallResult flips the
  // lead to is_dnc=true + status=dead and seeds a dnc_list row.
  is_dnc: boolean
  // Offer detection — Ryan's stated purchase price to the seller (NOT the
  // seller's asking price). Powers the Campaign Performance funnel
  // "Responded → Offer → Closed". Conservative: only fires when Ryan
  // verbalizes a specific dollar amount; soft/conditional offers still
  // count, but a seller-stated price alone does not.
  offer_amount: number | null
  offer_verbalized: boolean
  // Structured, scannable property specs the AI extracted this pass. One entry
  // per distinct property the seller owns. Merged stickily into the lead row's
  // existing property_details (see mergePropertyDetails) so facts accumulate
  // across calls. [] when nothing property-specific was discussed.
  property_details: PropertyDetail[]
  // An in-person meeting both sides agreed to, with a day and a time
  // (2026-11-05). The persisters book it: calendar event, Appointment
  // milestone on the card, Telegram card with Undo (lib/appointments).
  appointment?: AnalyzedAppointment | null
}

// Event text in an LLM history block. A whole call transcript fits — an
// 11-minute call is ~10k chars, a 25-minute one ~24k. The old 4000 cap fed
// the summarizer the first third of Maryam Norton's 11-04 call, so the card
// said the call "cuts off mid-conversation" and missed how it ended. A cut
// is marked so the model never reads it as the call ending.
const HISTORY_EVENT_MAX_CHARS = 24_000
// Whole block: newest events win, the oldest drop first (~20k tokens).
const HISTORY_TOTAL_MAX_CHARS = 80_000

export function clipHistoryText(text: string): string {
  return text.length > HISTORY_EVENT_MAX_CHARS
    ? `${text.slice(0, HISTORY_EVENT_MAX_CHARS)} […rest of this transcript not shown]`
    : text
}

/** Keep the newest lines (oldest-first input) that fit the history budget. */
export function fitHistoryBudget(lines: string[]): string[] {
  const out: string[] = []
  let total = 0
  for (let i = lines.length - 1; i >= 0; i--) {
    total += lines[i].length + 1
    if (total > HISTORY_TOTAL_MAX_CHARS && out.length > 0) break
    out.unshift(lines[i])
  }
  return out
}

// Build a short prose timeline of every prior event in the contact's cluster
// (same caller_phone OR same email). Used by analyzeCallTranscript so the
// model can extract name / property / temperature / follow-up from the FULL
// conversation history rather than just the freshest recording — needed for
// follow-up voicemails like "I'm busy, call me back" that don't restate the
// earlier context. Returns null when there's nothing usable.
//
// `excludeId` lets the caller drop the row holding the fresh transcript from
// the history block so the prompt isn't duplicating it.
export async function fetchClusterHistory(
  sb: SupabaseClient,
  opts: {
    callerPhone?: string | null
    email?: string | null
    excludeId?: string | null
  }
): Promise<string | null> {
  let q = sb
    .from("leads")
    .select("id, created_at, lead_type, twilio_number, message")
    .order("created_at", { ascending: true })
    .limit(40)
  if (contactPhone(opts.callerPhone)) {
    q = q.eq("caller_phone", opts.callerPhone!)
  } else if (opts.email) {
    q = q.eq("email", opts.email)
  } else {
    return null
  }
  const { data, error } = await q
  if (error || !data) return null
  const rows = data.filter(
    (r) =>
      (r.message || "").trim().length > 0 &&
      (!opts.excludeId || r.id !== opts.excludeId)
  )
  if (rows.length === 0) return null
  // Whole transcripts, newest first within the budget (clipHistoryText).
  return fitHistoryBudget(
    rows.slice(-20).map((r) => {
      const dir = r.twilio_number ? "lead" : "ryan"
      const kind = r.lead_type || "?"
      return `[${r.created_at}] ${kind} (${dir}): ${clipHistoryText(r.message || "")}`
    }),
  ).join("\n")
}

export async function analyzeCallTranscript(
  transcript: string,
  // channel "text" (2026-10-24): inbound texts run the same analyzer as
  // calls so name / address / follow-up / offer land on the card and the
  // mailed record links — a texter often gives the address on text 2 or 3,
  // which is why the cluster history (prior texts) rides along.
  // cardDetails (2026-11-05): what the card already holds for the person's
  // properties. Passed for a long live conversation so the model returns
  // the UPDATED set (see mergePropertyDetails preferIncoming).
  context?: { clusterHistory?: string | null; channel?: "call" | "text"; cardDetails?: PropertyDetail[] | null }
): Promise<AnalyzeCallResult | null> {
  if (!hasLlmKey()) {
    console.warn("[analyze-call] ANTHROPIC_API_KEY not set; skipping")
    return null
  }
  const today = pacificDate()
  const weekday = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", weekday: "long" }).format(new Date())
  const cardDetails = context?.cardDetails?.length ? context.cardDetails : null
  const cardDetailsBlock = cardDetails
    ? `

    THE CARD ALREADY HOLDS THESE PROPERTY DETAILS (from earlier calls, texts
    and Ryan's own edits):
    ${JSON.stringify(cardDetails)}
    Return the full UPDATED set. Reuse the card's label for a property it
    already has — never add a second entry for the same house under another
    spelling (a transcript's spelling of a street is less reliable than the
    card's). Keep every fact on the card that this conversation did not
    contradict, add what it revealed, and where it corrects something, write
    the corrected version.`
    : ""
  const history = context?.clusterHistory?.trim() || null
  // The history block is optional context, the fresh transcript is the
  // primary signal. We instruct the model accordingly so a brief follow-up
  // voicemail doesn't lose Cross-call info (name, property, prior promises).
  const historyBlock = history
    ? `\nPRIOR CONVERSATION (oldest → newest, context only — DO NOT treat as the current call):\n"""\n${history}\n"""\n`
    : ""
  const isText = context?.channel === "text"
  const intro = isText
    ? "You are analyzing a text-message conversation between Ryan (a cash home buyer) and a real estate seller lead who answered his direct mail. Everything below that talks about \"the call\" or \"the transcript\" applies to the text thread; a text has no voicemail greeting."
    : "You are analyzing a phone call transcript between Ryan (a cash home buyer) and a real estate seller lead."
  const freshLabel = isText
    ? "FRESH TEXT MESSAGE (the newest text from the seller; read it together with the prior texts above):"
    : "FRESH TRANSCRIPT (this is the current call):"
  const prompt = `${intro}

TODAY IS ${today} (${weekday}), Pacific time. All recommended_followup_date values must be on or after today.${historyBlock ? "\n\nExtract NAME, PROPERTY_ADDRESS and EMAIL from the full conversation (prior + fresh). Other fields (temperature, summary, follow-up) should reflect the FRESH transcript primarily, using prior context for continuity.\n" : ""}

Produce a JSON object with these fields:

- temperature: one of "hot" | "warm" | "cold".
${TEMPERATURE_RUBRIC}

- ${LEAD_MOMENT_RUBRIC}
  (For a call, judge the seller's side of the conversation. A voicemail
  asking for a callback is invitation_to_talk; a missed call with no
  message is silence_breaker.)

- summary: a plain prose paragraph, 2 to 6 sentences. No headers, no bullets,
    no bold. Cover who the caller is, what their inquiry is about, any
    obvious next-step or urgency cue. Emojis allowed where natural, not
    required.

    ANCHOR ON THE LATEST OUTCOME of the call. If Ryan made an offer, capture
    the dollar amount AND the seller's response (accepted / declined /
    countered / undecided). If the seller declined an offer, say "price gap"
    explicitly — don't soften the rejection to "motivated to sell." If the
    call ended with a stall or rejection, the summary should reflect that
    as the current state, not the conversational warmth that preceded it.

    Keep the summary itself NARRATIVE — who called, what they want, where it
    stands, urgency. Put the hard property SPECS in the structured
    property_details field below, not in long spec-laden sentences here. A one-
    line nod is fine ("owns a duplex he's open to selling"); the numbers live
    in property_details.

    Example: "Brian called about a duplex he owns at 2127 Los Gatos Almaden
    Rd and sounded open to exploring options — no timeline yet, wants a
    callback. Worth a quick follow-up tomorrow morning."

- name: the SELLER caller's stated name (best-effort, even if audio was
    unclear). Null only if no seller name is present.

    DO NOT extract Ryan's own name as the caller. Ryan is the RECIPIENT —
    he runs LRG Homes. Watch for these tells that the transcript is Ryan's
    own voice (his outgoing voicemail greeting, or his outbound voicemail
    TO a seller) — in any of these cases set name=null:
      • "This is Ryan with LRG Homes" / "This is Brian with LRG Homes"
        (Whisper sometimes hears Ryan as Brian)
      • "I'm not available right now, leave your name and number"
      • "mailbox is full" / "cannot accept any messages"
      • "Hi <NAME>, this is Ryan with LRG Homes calling you back / returning
        your call / got your message" — Ryan addressing the seller is not
        the seller naming themselves.
    Only fill name when the SELLER themselves states their name. If the
    transcript is entirely the voicemail greeting / Ryan's own message,
    name=null AND property_address=null AND the summary should describe
    the situation honestly ("Outbound callback reached voicemail" /
    "Voicemail greeting only — no seller message captured").

- property_address: any property address mentioned (best-effort, even
    partial — Ryan can clean it up). Null only if no address was mentioned.
    Cluster history counts — if a prior conversation tied this caller to a
    specific property, surface it here even when the fresh transcript is
    just a voicemail greeting.

- letter_name: the name the caller says the letter or mail was addressed
    to, when it isn't the caller's own name ("you keep sending this to
    Krishna Singh and Family Trust", "the letter was for my mother, Mary
    Lopez"), as said, including any trust words. Null if they didn't say
    one, or it's just their own name. Never a company name of ours (LRG
    Homes, Ryan).

- email: any email address the caller stated. Callers often spell it out or
    say it aloud ("john smith at gmail dot com", "j-s-m-i-t-h") — normalize
    those spoken forms to a standard address (johnsmith@gmail.com). Null only
    if no email was mentioned.

- property_details: an ARRAY of property objects — the concrete specs of the
    real estate being discussed. These are load-bearing facts Ryan revisits
    before every callback, so capture them precisely.

    ONE OBJECT PER DISTINCT PROPERTY. A seller may own more than one (e.g. "I've
    got a duplex on Oak and also a single-family on Elm") — emit one object for
    each. If only one property is discussed, the array has one object.

    Each object has these string fields (use null for anything not stated — do
    NOT guess or infer):
      • label: the property's address or a short distinguishing tag ("2127 Los
          Gatos Rd", "the Elm St single-family"). This is how the property is
          told apart from the seller's other properties — always set it when an
          address or clear identifier is given.
      • property_type: "Single-family" | "Duplex" | "Triplex" | "4-plex" |
          "Multifamily" | "Condo" | "Land" | etc.
      • units: how many doors, as stated ("2", "4 units").
      • unit_mix: per-unit bed/bath. Multi-unit → list each ("1x 3bd/2ba · 1x
          2bd/1ba", "two 2bd/1ba + two 1bd/1ba"). Single-family → just "4bd/2ba".
      • rents: per-unit or total monthly rent ("\$2,800 + \$2,100/mo",
          "grossing ~\$8k/mo").
      • occupancy: who's in it ("both occupied, month-to-month", "1 unit vacant",
          "owner-occupied", "problem tenant downstairs"). When the seller
          talked about the people living there, say who they are and how they
          are related to the seller, whether they pay, any lease (signed or
          not), and whether they are expected to leave willingly — this
          decides how Ryan can buy the house.
      • square_footage: e.g. "~2,400 sqft".
      • lot_size: e.g. "6,000 sqft lot", "0.25 acre".
      • year_built: e.g. "1978".
      • notes: any other pertinent physical detail (condition, recent reno,
          garage, ADU potential) that none of the above capture.

    Return an empty array [] when no property specifics were discussed (a pure
    voicemail greeting, a wrong number, an opt-out). Don't fabricate a property
    just to fill the field.${cardDetailsBlock}

- appointment: an IN-PERSON meeting, walkthrough or property visit that Ryan
    and the seller BOTH agreed to in this conversation, with a specific day
    AND a specific time. null otherwise. Object fields:
      • date: "YYYY-MM-DD", resolved against TODAY ("tomorrow", "Friday",
          "the 12th").
      • time: "HH:MM", 24-hour, Pacific. Transcripts garble a.m./p.m. ("5
          a.m. 5 p.m.") — use the one both sides settled on.
      • location: where they will meet, as stated — a street address when one
          was given ("265 Oak Dr"), else null.
      • with: who Ryan is meeting, by name ("Dana and her son Lee"), else null.
      • about: one short line on what the meeting is for.
    It still counts when the seller said they would text to confirm, as long
    as a day and a time were agreed.
    Set null when: no meeting came up; one side floated it and the other did
    not agree; the day or the time is still open ("sometime next week", "I'll
    let you know"); or it is a PHONE callback ("call me tomorrow at 9") —
    that belongs in the follow-up fields, not here.
    When appointment is set, recommended_followup_date is the appointment
    date and followup_reason starts with "Appointment:" and gives the day,
    time, place and who (this overrides the follow-up rules below).

- recommended_followup_date: ISO date YYYY-MM-DD ≥ today. Reason the follow-up
    timing from what was actually said — EVERY genuine seller lead gets a date.

    0. If RYAN committed to send or do something (a number, offer, price,
       comps, a text, an email, info, "I'll get back to you", "let me look
       and I'll text you"), recommended_followup_date = TOMORROW (today + 1),
       regardless of any timing he or the seller mentioned. ONE EXCEPTION:
       when Ryan said he would do it the SAME DAY ("this afternoon",
       "tonight", "later today", "in an hour", "as soon as we hang up",
       "by end of day"), recommended_followup_date = TODAY and
       followup_reason quotes his timing words and ends "due today". Ryan's promise
       wins over any seller timeline in the same conversation. The follow-up
       IS the deliverable: followup_reason names the deliverable first, then
       quotes Ryan. Never add days "to confirm receipt" / "to confirm the text
       was received". Weekends count — tomorrow is the next calendar day.

    1. If the seller stated an explicit timeline, map it:
         "now" / "ASAP" / "this week"            → 3-7 days
         "next week" / "a week or two"            → 7-14 days
         "couple weeks" / "next few weeks"        → 14-30 days
         "next month" / "a month or so"           → 30-45 days
         "1-2 months" / "couple months"           → 45-75 days
         "3-6 months"                             → 90-180 days
         "later this year" / "before year end"    → near Dec 1 of this year
         "next year" / "a year from now"          → ~365 days
         "year or two" / "couple years"           → 365-730 days
         "few years out" / "3+ years"             → 730+ days

    2. If NO explicit timeline, reason an interval from the substance of the
       conversation:
         - Price gap / valuation mismatch that stalled (seller wants more than
           Ryan offered, no movement)          → ~180 days. Sellers often
                                                  soften over time; revisit then.
         - Actively engaged but no timeline (asked for an offer, routed you to
           their agent, wants more info)        → 14-30 days while it's warm.
         - Vague / brief / near-empty voicemail from a real person, no detail
                                                → ~180 days routine nurture check-in.
         - Any other real seller with no other signal
                                                → ~180 days nurture check-in.

    3. Return null ONLY when this clearly isn't a workable seller lead: an
       explicit "never contact me again" / hostile opt-out, an obvious wrong
       number, spam, or a non-seller inquiry.

- followup_reason: ONE short sentence that does BOTH:
    (1) Cites the basis — quote the seller's EXACT phrase in double quotes if
        they gave one, otherwise name the situation (price gap, vague
        voicemail, etc.).
    (2) States the resulting follow-up timing in plain words.
    Examples:
      "Text Herb a ballpark offer on 409 Center St — Ryan said 'in the next
        couple of days I can text you an offer' — due tomorrow."
      "Send the comps Ryan promised — 'I'll pull the comps and email them
        over' — due tomorrow."
      "Seller said 'maybe in a year or two' — follow up ~1 year out."
      "Caller asked Ryan to 'call me back next week' — follow up in 7 days."
      "Wants 1.9M, Ryan offered 1.5M — price gap, revisit in ~6 months."
      "Brief voicemail with no detail — routine 6-month nurture check-in."
      "Said 'take me off your list' — opt-out, no follow-up."

- is_dnc: boolean. Set true ONLY when the seller has unambiguously asked to
    not be contacted. Triggering language (examples, not exhaustive):
      • "don't call me again" / "stop calling" / "take me off your list"
      • "remove me from your mailing list" / "I'm on the do-not-call list"
      • "I have no intention of selling — don't contact me again"
      • "lose my number" / hostile opt-out
    DO NOT set true for soft passes — "not interested right now," "maybe
    someday," "wrong number," vague voicemails, polite no-thanks without an
    opt-out request. Those stay cold with a regular nurture follow-up.
    When is_dnc is true, also return recommended_followup_date=null and put
    the opt-out quote in followup_reason. The system halts all outreach
    (drip + manual) on DNC, so be conservative — false negatives are fine,
    false positives lose real leads.

OFFER DETECTION
Ryan (the buyer/investor) sometimes states a specific purchase price to
the seller. When he does, capture it.

- offer_amount: dollar amount Ryan stated as a purchase price to the seller.
    Number only (e.g., 800000 for "$800K"). Null if no offer.
- offer_verbalized: true if Ryan stated a specific price to the seller;
    false otherwise.

CRITICAL: this is RYAN'S price to the seller — NOT the seller's asking
price. False positives lose real campaign-performance signal, so be
conservative.

- If ONLY the seller mentions a price ("I want $850K", "I'm asking $1.2M",
  "I'd take $900K"), set both to null. The seller stating a number is not
  Ryan offering a number.
- If Ryan says "I can offer you $800K" / "I was thinking $750K" / "what
  about $900K for the property" / "we'd be at around $650K" → set
  offer_amount to the number and offer_verbalized: true.
- Soft / conditional offers still count: "maybe around $700K if it checks
  out" → 700000.
- Ranges → take the midpoint, rounded to the nearest 1k: "$700-750K" →
  725000.
- Direct mail letter / "blind" offers in Ryan's mailer don't count — the
  letter is a marketing piece, not a verbalized offer in this conversation.

Examples:
  • Seller: "I'd take $900K." Ryan: "Let me think about it." →
      offer_amount: null, offer_verbalized: false
  • Ryan: "I can do $850,000 cash, close in 14 days." →
      offer_amount: 850000, offer_verbalized: true
  • Ryan: "We're typically in the $600-700K range for properties like this." →
      offer_amount: 650000, offer_verbalized: true
  • Ryan (in email): "Based on what you described, I could offer $1.1M." →
      offer_amount: 1100000, offer_verbalized: true
  • Seller: "Comps are $1.2M." Ryan: "Okay, what's your timeline?" →
      offer_amount: null, offer_verbalized: false (Ryan didn't state a price)

Respond with ONLY the JSON object — no markdown fences, no explanation.

{
  "temperature": "...",
  "moment": "...",
  "summary": "...",
  "name": "..." | null,
  "property_address": "..." | null,
  "letter_name": "..." | null,
  "email": "..." | null,
  "recommended_followup_date": "YYYY-MM-DD" | null,
  "followup_reason": "..." | null,
  "is_dnc": true | false,
  "offer_amount": number | null,
  "offer_verbalized": true | false,
  "appointment": { "date": "YYYY-MM-DD", "time": "HH:MM", "location": "..." | null, "with": "..." | null, "about": "..." | null } | null,
  "property_details": [
    {
      "label": "..." | null,
      "property_type": "..." | null,
      "units": "..." | null,
      "unit_mix": "..." | null,
      "rents": "..." | null,
      "occupancy": "..." | null,
      "square_footage": "..." | null,
      "lot_size": "..." | null,
      "year_built": "..." | null,
      "notes": "..." | null
    }
  ]
}

${historyBlock}${freshLabel}
"${transcript}"`

  try {
    // 400 → 700 → 2500 (2026-09-09) → 4096 (2026-10-21, Sonnet 5: adaptive
    // thinking shares the budget, so it stays on and the ceiling goes up).
    // The JSON carries a 2-6 sentence summary plus a property_details array;
    // a long seller call overran 700 and the truncated object failed the
    // parse, so the analysis was dropped and the lead kept stale notes.
    // completeText retries once at 3x on max_tokens.
    const out = await completeText({ model: SONNET, prompt, maxTokens: 4096, tag: "[analyze-call]" })
    const content = out.text
    if (!content) {
      console.error("[analyze-call] empty model response")
      return null
    }
    if (out.truncated) {
      // A clipped object never parses; the caller alerts Telegram on null.
      console.error("[analyze-call] response truncated even after retry; dropping. raw:", content.slice(0, 500))
      return null
    }
    const parsed = JSON.parse(extractJsonObject(content)) as Partial<AnalyzeCallResult>
    if (!parsed || typeof parsed !== "object") {
      console.error("[analyze-call] no JSON object in response:", content.slice(0, 500))
      return null
    }
    // Validator (2026-10-21, same rule as triageEmailLead): an off-list
    // temperature or a missing summary no longer drops the whole analysis —
    // name / property_address / follow-up / property_details survive, the
    // bad field is defaulted, and the raw text is logged. Null now only
    // means the call threw or no JSON object came back.
    const defaulted: string[] = []
    let temperature: Temperature = "cold"
    if (
      typeof parsed.temperature === "string" &&
      (VALID_TEMPERATURES as readonly string[]).includes(parsed.temperature)
    ) {
      temperature = parsed.temperature as Temperature
    } else {
      defaulted.push(`temperature=${JSON.stringify(parsed.temperature ?? null)} → "cold"`)
    }
    let summary = transcript.trim().slice(0, 160)
    if (typeof parsed.summary === "string" && parsed.summary.trim()) {
      summary = parsed.summary.trim()
    } else {
      defaulted.push("summary missing → first 160 chars of transcript")
    }
    if (defaulted.length) {
      console.warn(`[analyze-call] field defaulted: ${defaulted.join("; ")}`, content.slice(0, 500))
    }
    // Follow-up guards run here, where `today` (the string the prompt saw)
    // is in scope: long-horizon first, then the owed-deliverable clamp
    // (2026-10-14). The apply* persisters re-run the long-horizon guard on
    // this result — a no-op after this, kept so they stay safe on their own.
    const rawDate =
      typeof parsed.recommended_followup_date === "string" &&
      /^\d{4}-\d{2}-\d{2}$/.test(parsed.recommended_followup_date)
        ? parsed.recommended_followup_date
        : null
    const rawReason =
      typeof parsed.followup_reason === "string" && parsed.followup_reason.trim()
        ? parsed.followup_reason.trim()
        : null
    const guarded = validateFollowupAgainstReason(rawDate, rawReason)
    const owed = clampOwedFollowup(guarded.date, guarded.reason, today)
    const clamped = clampOfferRequestedFollowup(
      isLeadMoment(parsed.moment) ? parsed.moment : null,
      parsed.offer_verbalized === true,
      owed.date,
      owed.reason,
      today
    )
    // An agreed meeting is the follow-up: its date stands, whatever the
    // owed-deliverable and offer clamps would have made of the wording.
    const rawAppt = parseAnalyzedAppointment(parsed.appointment)
    const appointment = rawAppt && rawAppt.date >= today ? rawAppt : null
    const followupDate = appointment ? appointment.date : clamped.date
    const followupReason = appointment
      ? (rawReason && /^appointment:/i.test(rawReason)
          ? rawReason
          : `Appointment: ${[appointment.with ? `meet ${appointment.with}` : "meeting", appointment.location ? `at ${appointment.location}` : null, `on ${appointment.date} at ${appointment.time}`].filter(Boolean).join(" ")}.`)
      : clamped.reason
    return {
      temperature,
      moment: isLeadMoment(parsed.moment) ? parsed.moment : null,
      summary,
      name:
        typeof parsed.name === "string" && parsed.name.trim()
          ? parsed.name.trim()
          : null,
      property_address:
        typeof parsed.property_address === "string" && parsed.property_address.trim()
          ? parsed.property_address.trim()
          : null,
      letter_name:
        typeof parsed.letter_name === "string" && parsed.letter_name.trim()
          ? parsed.letter_name.trim().slice(0, 120)
          : null,
      email:
        typeof parsed.email === "string" && /\S+@\S+\.\S+/.test(parsed.email.trim())
          ? parsed.email.trim().toLowerCase()
          : null,
      recommended_followup_date: followupDate,
      followup_reason: followupReason,
      is_dnc: parsed.is_dnc === true,
      offer_amount:
        typeof parsed.offer_amount === "number" && Number.isFinite(parsed.offer_amount) && parsed.offer_amount > 0
          ? parsed.offer_amount
          : null,
      offer_verbalized: parsed.offer_verbalized === true,
      property_details: parsePropertyDetails(parsed.property_details),
      appointment,
    }
  } catch (e) {
    // The recording pipeline alerts Telegram when this returns null on a
    // real transcript (processRecordingBackground), so no second alert here.
    console.error("[analyze-call] threw:", e instanceof Error ? e.message : String(e))
    return null
  }
}

// Validation guard for AI-returned follow-up dates. When the AI's stated
// reason cites a long-horizon phrase ("year(s)", "long-term") but the date
// is within ~6 months, the AI hallucinated the date — clear it rather than
// surface a misleading near-term to-do. The prompt's explicit
// timeline-to-date mapping should make this rare, but the guard catches
// the obvious failures before they reach Ryan's Follow-Up tab.
function validateFollowupAgainstReason(
  date: string | null,
  reason: string | null
): { date: string | null; reason: string | null } {
  if (!date || !reason) return { date, reason }
  const r = reason.toLowerCase()
  const daysOut = Math.round(
    (new Date(date + "T00:00:00Z").getTime() - Date.now()) / 86_400_000
  )
  // "year(s)" / "long-term" in reason but date < 180 days → clear.
  const mentionsLongHorizon = /\byears?\b|\blong[- ]term\b|\bcouple years?\b/.test(r)
  if (mentionsLongHorizon && daysOut < 180) {
    console.warn(
      `[analyze-call] guard: reason mentions long horizon but date is ${daysOut}d out — clearing date+reason. reason="${reason}", date=${date}`
    )
    return { date: null, reason: null }
  }
  return { date, reason }
}

// Owed-deliverable clamp (BRIEF_OWED_FOLLOWUP_NEXT_DAY_2026-10-14). Ryan's
// rule: "when I promise to give someone a number, the system should set the
// follow-up for the next day." The Herb Bivens call (2026-10-12) is the real
// case — Ryan said "in the next couple of days I can text you an offer", the
// analyzer mapped that through the seller-timeline table and padded it "to
// confirm the text was received", and the task came due AFTER the promise
// was supposed to be kept.
//
// The prompts now carry rule 0 (Ryan's promise → tomorrow); this is the hard
// guard behind them. If the reason contains first-person commitment language
// (Ryan quoted: "I'll text you", "I can send", "I'll get back to you") or a
// third-person report of it ("Ryan committed to texting an offer", "Ryan
// said he'd email comps") and the date is later than today + 1, the date
// becomes today + 1 and the reason is prefixed "Owed: " so the worklist can
// badge it. Tomorrow = next CALENDAR day — weekends are fine, Ryan's call.
//
// `today` is the same YYYY-MM-DD string the prompt was given, so the result
// is deterministic (no Date.now() in here) and the three paths — call,
// email, card notes — agree. Runs AFTER validateFollowupAgainstReason.
//
// First-person matches inside a quote attributed to the SELLER ("Seller said
// 'I'll get back to you next week'") are skipped: the analyzer's reasons
// quote the seller's exact phrase, and that is a seller timeline, not Ryan's
// promise. Attribution to Ryan ("Ryan said 'I'll text you'") still counts.
const OWED_DELIVERABLE =
  "(?:send(?:ing|s)?|sent|text(?:ing|s|ed)?|e-?mail(?:ing|s|ed)?|get(?:ting|s)? back|put(?:ting|s)? together|" +
  "look(?:ing|s|ed)? (?:at|into|over)|run(?:ning|s)?|pull(?:ing|s|ed)?|giv(?:e|es|ing) (?:you|him|her|them)|" +
  "shoot(?:ing|s)? (?:you|him|her|them)|follow(?:ing|s)? up with|call(?:ing|s)? (?:you|him|her|them) back)"
const OWED_FIRST_PERSON = new RegExp(
  `\\bI(?:'ll| will| can| am going to|'m going to| could| was going to|'d)\\b.{0,40}?\\b${OWED_DELIVERABLE}\\b`,
  "gi"
)
const OWED_RYAN_REPORTED = new RegExp(
  `\\bRyan\\b (?:(?:has |had )?(?:committed|promised|agreed|offered|owes|needs? to)|said (?:(?:that )?he(?:'d| would| will| is going to| was going to|'s going to))|` +
  `told (?:him|her|them) (?:that )?he(?:'d| would| will)|will|would|is going to|was going to)\\b.{0,40}?\\b${OWED_DELIVERABLE}\\b`,
  "i"
)
// Text just before a first-person match that attributes the quote to the
// seller: "Seller said '", "Herb mentioned he", "Caller asked Ryan to '".
const OWED_SELLER_ATTRIBUTION =
  /\b(seller|caller|owner|he|she|they|[A-Z][a-z]+)\s+(?:[a-z]+ly\s+)?(?:said|says|asked|mentioned|told|wrote|texted|emailed|wants|replied|stated)\b[^.;—]*$/

export function mentionsOwedCommitment(reason: string): boolean {
  const text = reason.replace(/[‘’]/g, "'")
  if (OWED_RYAN_REPORTED.test(text)) return true
  OWED_FIRST_PERSON.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = OWED_FIRST_PERSON.exec(text)) !== null) {
    // Inside a double-quoted span ("let me think about it... I'll call you back")
    // the speaker is whoever the text before the OPENING quote names, so judge
    // the attribution there; the "..." inside the quote must not hide it
    // (Lashley 2026-12-08: a seller's "I'll call you back" pulled a 6-month
    // follow-up to the next day).
    const upTo = text.slice(0, m.index)
    const quoteAt = (upTo.match(/"/g) || []).length % 2 === 1 ? upTo.lastIndexOf('"') : -1
    const end = quoteAt >= 0 ? quoteAt : m.index
    const before = text.slice(Math.max(0, end - 80), end)
    const attributed = OWED_SELLER_ATTRIBUTION.exec(before)
    if (!attributed || attributed[1] === "Ryan") {
      OWED_FIRST_PERSON.lastIndex = 0
      return true
    }
  }
  return false
}

function addDaysIso(isoDate: string, days: number): string {
  const d = new Date(isoDate + "T00:00:00Z")
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

// Ryan's own same-day timing words, as quoted in the reason. "due tomorrow"
// style endings never match; a bare "today" does.
const SAME_DAY_PROMISE =
  /\b(?:this (?:afternoon|evening|morning)|tonight|later today|today|(?:by |before )?(?:the )?end of (?:the )?day|in (?:an?|a few|a couple(?: of)?|\d+) (?:hours?|minutes?)|right (?:now|away)|as soon as (?:I|we) (?:hang up|get off))\b/i

export function clampOwedFollowup(
  date: string | null,
  reason: string | null,
  today: string
): { date: string | null; reason: string | null } {
  if (!date || !reason) return { date, reason }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(today)) return { date, reason }
  // Same-day promise (Ryan 2026-11-30: promised an email "this afternoon",
  // the task was filed for tomorrow and missed today's due-only list). When
  // the reason carries Ryan's commitment AND same-day wording, it is due
  // TODAY, whatever date the model picked.
  if (date > today && mentionsOwedCommitment(reason) && SAME_DAY_PROMISE.test(reason)) {
    const prefixed = reason.startsWith(OWED_PREFIX) ? reason : OWED_PREFIX + reason
    console.warn(`[followup] owed clamp: same-day promise but date was ${date} — set to ${today}. reason="${reason}"`)
    return { date: today, reason: prefixed }
  }
  const tomorrow = addDaysIso(today, 1)
  // ISO dates compare lexically. Already tomorrow (or today) → untouched, no
  // prefix: the model followed rule 0 and there is nothing to correct.
  if (date <= tomorrow) return { date, reason }
  if (!mentionsOwedCommitment(reason)) return { date, reason }
  const prefixed = reason.startsWith(OWED_PREFIX) ? reason : OWED_PREFIX + reason
  console.warn(
    `[followup] owed clamp: Ryan promised a deliverable but date was ${date} — set to ${tomorrow}. reason="${reason}"`
  )
  return { date: tomorrow, reason: prefixed }
}

// Seller asked for a number (Ryan 2026-10-24): "someone asking for a number
// should be followed up within the next day." When the moment is
// offer_requested and Ryan hasn't stated a price yet, the follow-up is due
// TOMORROW no matter what timeline the seller gave ("next couple of months"
// had put a hot texter 60 days out). Pure; runs after the owed clamp.
export const OFFER_ASK_PREFIX = "Send a number — "
export function clampOfferRequestedFollowup(
  moment: string | null | undefined,
  offerVerbalized: boolean,
  date: string | null,
  reason: string | null,
  today: string
): { date: string | null; reason: string | null } {
  if (moment !== "offer_requested" || offerVerbalized) return { date, reason }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(today)) return { date, reason }
  const tomorrow = addDaysIso(today, 1)
  // Already due by tomorrow under the owed rule (or this one) — leave it.
  if (date && date <= tomorrow && (reason?.startsWith(OFFER_ASK_PREFIX) || reason?.startsWith(OWED_PREFIX))) return { date, reason }
  const base = reason || "seller asked what Ryan would offer"
  return { date: date && date <= tomorrow ? date : tomorrow, reason: base.startsWith(OFFER_ASK_PREFIX) ? base : OFFER_ASK_PREFIX + base }
}

// Outbound variant: persist follow-up fields + opportunistically fill
// name/property_address from the transcript when missing. Ryan made the
// call himself — he already knows the lifecycle status, the temperature,
// and the conversation tone, so we deliberately don't write status /
// temperature / ai_summary here (those would clobber his judgment). But
// name and property_address are factual identity info that the analyzer
// can extract from the same transcript Ryan just heard. Auto-filling them
// matches the inbound path and saves the "click into the inline field and
// type her name" step. EditableInlineField in the UI lets Ryan correct a
// mishearing whenever the model gets one wrong.
//
// 2026-05-11: the hands-off rule mirrors applyAnalyzeCallResult — only
// write when the SAME ROW's value is null/empty. Cluster-wide preexisting
// names (e.g. from an earlier inbound row Ryan hand-corrected) are still
// preferred by the UI's groupLeads "first non-null wins" derivation, so
// the worst case is the outbound row carries a slightly off model guess
// while the lead card still shows the correct name from the older row.
export async function applyFollowupOnlyResult(
  leadId: string,
  result: AnalyzeCallResult,
  // liveCall: the analyzer was shown the card's property details and returned
  // the updated set (a real conversation, not a voicemail).
  opts?: { liveCall?: boolean }
): Promise<void> {
  const sb = getLeadsClient()
  // Respect the AI's null — if no timeline was extracted from the transcript,
  // don't invent one. The Follow-Up tab will skip rows with null dates, which
  // is the desired behavior: Ryan only sees follow-ups the AI could justify.
  const { date: followupDate, reason: followupReason } = validateFollowupAgainstReason(
    result.recommended_followup_date ?? null,
    result.followup_reason ?? null
  )

  const { data: existing } = await sb
    .from("leads")
    .select("name, property_address, caller_phone, email, offer_amount, offer_verbalized_at, created_at, property_details")
    .eq("id", leadId)
    .maybeSingle()

  const update: Record<string, unknown> = {
    recommended_followup_date: followupDate,
    followup_reason: followupReason,
    followup_generated_at: new Date().toISOString(),
  }
  if (result.name && isPlaceholderName(existing?.name)) {
    update.name = (await knownClusterName(sb, { id: leadId, caller_phone: existing?.caller_phone, email: existing?.email })) ?? result.name
  }
  if (result.property_address && !existing?.property_address) {
    update.property_address = await knownClusterAddress(sb, { id: leadId, caller_phone: existing?.caller_phone, email: existing?.email }, result.property_address)
  }
  if (result.email && !existing?.email) update.email = result.email

  // Property details — same sticky merge as the inbound path. Ryan's own
  // outbound calls are where a lot of spec-gathering actually happens, so this
  // path must accumulate property facts too (factual, like name/address).
  // The merge starts from what the CARD shows and is written back to the row
  // the card reads (cardPropertyDetails) — an outbound row is never that row.
  const card = await cardPropertyDetails(sb, { id: leadId, caller_phone: existing?.caller_phone, email: existing?.email, property_details: existing?.property_details })
  const mergedDetails = mergePropertyDetails(card.details, result.property_details, { preferIncoming: opts?.liveCall === true })
  if (mergedDetails.length > 0) update.property_details = mergedDetails

  // Offer detection — same hands-off rule as applyAnalyzeCallResult.
  // Outbound calls are the canonical "Ryan stated a number" path, so
  // this branch is the typical write site for offer events.
  if (result.offer_verbalized && typeof result.offer_amount === "number" && result.offer_amount > 0) {
    if (existing?.offer_amount == null) update.offer_amount = result.offer_amount
    if (existing?.offer_verbalized_at == null) {
      update.offer_verbalized_at = existing?.created_at ?? new Date().toISOString()
    }
  }

  // Auto-DNC also honored on outbound-call analysis. The seller's opt-out is
  // valid regardless of who initiated the call — if Ryan rings them back and
  // they say "lose my number," we flag DNC here too.
  // DNC itself is written by markContactDnc below (whole cluster + dnc_list
  // + mailed-record address), so a DNC failure can't sink these notes.
  if (result.is_dnc) update.recommended_followup_date = null

  const { error } = await sb.from("leads").update(update).eq("id", leadId)
  if (!error && mergedDetails.length > 0 && card.anchorId && card.anchorId !== leadId) {
    const { error: anchorErr } = await sb.from("leads").update({ property_details: mergedDetails }).eq("id", card.anchorId)
    if (anchorErr) console.error(`[analyze-call] card property details write failed for ${card.anchorId}:`, anchorErr.message)
  }
  // Mailed-record auto-link once triage has a name / address to match on
  // (direct-mail tracking, 2026-10-08). Best-effort, never fails the write.
  // Runs whenever the analysis carried a name or address (2026-10-21), not
  // only when this write changed one: a caller who says their address on a
  // voicemail must get the link even if the row already held the address
  // from an earlier pass. autoLinkMailRecord returns at once when the row
  // is already linked, so the re-run is cheap.
  // Runs even when this analysis carried neither (2026-11-09): the step also
  // credits the person to their mailing (lib/mailCredit), and a link made on
  // another row of theirs must reach this row too.
  if (!error) {
    try {
      // An opt-out's miss is held: markContactDnc below runs a looser match
      // first and announces the miss only if that fails too.
      await autoLinkMailRecord(sb, leadId, { letterName: result.letter_name ?? null, alert: !result.is_dnc })
    } catch (e) {
      console.warn("[mail-match] auto-link failed:", e instanceof Error ? e.message : String(e))
    }
  }
  if (error) {
    console.error(`[followup-only] update failed for ${leadId}:`, error.message)
    // Silent-failure rule: a lost analyzer write must reach Telegram
    // (10-08 → 11-03 these failed unseen).
    await sendTelegramAlert(
      `⚠️ AI notes not saved — lead ${leadId} (${(existing?.caller_phone as string | null) ?? "no phone"}): ${error.message}`
    ).catch(() => {})
  }

  if (result.is_dnc) {
    // Explicit opt-out → DNC on every row of the contact, one dnc_list row
    // carrying the mailed record's address, outreach halted (lib/dnc.ts).
    const { markContactDnc } = await import("@/lib/dnc")
    const out = await markContactDnc(sb, leadId, {
      addedBy: "ai",
      heardAddress: (existing?.property_address as string | null) || result.property_address || null,
    })
    console.log(`[followup-only] auto-DNC lead ${leadId}: ${out.ok ? "saved" : out.error} — ${result.followup_reason || "no reason text"}`)
  }

  // A meeting agreed on the call → calendar, card milestone, Telegram card.
  if (result.appointment && !result.is_dnc) {
    const { bookAppointmentFromAnalysis } = await import("@/lib/appointments")
    await bookAppointmentFromAnalysis(leadId, result.appointment, "call")
  }

  // The card's summary predates this transcript — make the next open rebuild it.
  await invalidateClusterSummary(sb, leadId, existing)
}

// Phase 7D — persist the unified analyzer result. Writes:
//   - temperature           (AI-controlled badge)
//   - ai_summary            (short paragraph, replaces the verbose cached one)
//   - ai_summary_generated_at
//   - name + property_address (best-effort; only fills if the AI returned
//     a value AND the column is currently empty — never overwrites a
//     hand-corrected value)
//   - recommended_followup_date + followup_reason (null when the AI couldn't
//     justify a date from the transcript — Follow-Up tab filters rows with
//     null dates out, so Ryan only sees follow-ups with explicit reasoning)
//   - followup_generated_at
//
// Status (lifecycle) is NEVER touched by this function — Ryan owns it.
// suggested_status / suggested_status_reason are cleared so the old training-
// wheels banner doesn't linger after re-analyze.
export async function applyAnalyzeCallResult(
  leadId: string,
  result: AnalyzeCallResult,
  opts?: { liveCall?: boolean; channel?: "call" | "text" }
): Promise<void> {
  const sb = getLeadsClient()

  // Look up existing name/property so we never clobber a hand-corrected
  // value with a worse AI guess. EditableInlineField in the UI lets Ryan
  // fix mis-parses; once he has, the AI re-runs shouldn't overwrite.
  // Also pull caller_phone + email so we can invalidate the summary cache
  // across the full contact cluster (Fix 1 below).
  const { data: existing } = await sb
    .from("leads")
    .select("name, property_address, caller_phone, email, offer_amount, offer_verbalized_at, created_at, property_details")
    .eq("id", leadId)
    .maybeSingle()

  // Respect the AI's null (no clear timeline in transcript → no auto-followup)
  // and run the guard against "reason mentions year but date is near-term."
  const { date: followupDate, reason: followupReason } = validateFollowupAgainstReason(
    result.recommended_followup_date ?? null,
    result.followup_reason ?? null
  )

  const update: Record<string, unknown> = {
    temperature: result.temperature,
    ...(result.moment ? { moment: result.moment, moment_at: new Date().toISOString() } : {}),
    ai_summary: result.summary,
    ai_summary_generated_at: new Date().toISOString(),
    recommended_followup_date: followupDate,
    followup_reason: followupReason,
    followup_generated_at: new Date().toISOString(),
    suggested_status: null,
    suggested_status_reason: null,
  }
  if (result.name && isPlaceholderName(existing?.name)) {
    update.name = (await knownClusterName(sb, { id: leadId, caller_phone: existing?.caller_phone, email: existing?.email })) ?? result.name
  }
  if (result.property_address && !existing?.property_address) {
    update.property_address = await knownClusterAddress(sb, { id: leadId, caller_phone: existing?.caller_phone, email: existing?.email }, result.property_address)
  }
  // Email the caller stated aloud — fill only when the row has none, so a
  // hand-corrected address is never clobbered. This is what makes the
  // send-email path light up for a call-only lead (e.g. Mike Cummings).
  if (result.email && !existing?.email) update.email = result.email

  // Property details — sticky per-property merge. Fills empty fields on
  // already-captured properties, appends genuinely new ones, never drops a
  // property the AI didn't mention this pass. Only write when the merge
  // actually produced something, so a property-less call doesn't clobber a
  // row that already has details (e.g. Ryan hand-entered them).
  // The merge starts from what the CARD shows (cardPropertyDetails), so a
  // fresh inbound row — which becomes the row the card reads — carries the
  // whole set forward instead of only what this one message mentioned.
  const card = await cardPropertyDetails(sb, { id: leadId, caller_phone: existing?.caller_phone, email: existing?.email, property_details: existing?.property_details })
  const mergedDetails = mergePropertyDetails(card.details, result.property_details, { preferIncoming: opts?.liveCall === true })
  if (mergedDetails.length > 0) update.property_details = mergedDetails

  // Offer detection — hands-off rule. Only write the amount + timestamp
  // when the row's current values are null, so Ryan's manual pencil edits
  // on the lead card always win over a later re-analysis. offer_verbalized
  // is a transient signal from the analyzer (not a column on leads); the
  // persisted state is (offer_amount, offer_verbalized_at).
  if (result.offer_verbalized && typeof result.offer_amount === "number" && result.offer_amount > 0) {
    if (existing?.offer_amount == null) update.offer_amount = result.offer_amount
    if (existing?.offer_verbalized_at == null) {
      // Use the lead row's created_at as the offer-event timestamp — that's
      // when this conversation actually happened. Falls back to now() if
      // somehow missing. Backfills (re-running analyze on an old row) will
      // therefore stamp the historical date, not today's.
      update.offer_verbalized_at = existing?.created_at ?? new Date().toISOString()
    }
  }

  // Auto-DNC: when the seller explicitly opts out, mirror the manual DNC
  // path (POST /api/leads/[id]/dnc) — flag is_dnc=true, drop lifecycle to
  // dead, clear the recommended follow-up date. This halts the drip engine
  // (its WHERE clause filters is_dnc=true) and removes the row from the
  // active queue. Prompt is conservative on this flag; false positives lose
  // real leads, so we trust the model here.
  // DNC itself is written by markContactDnc below (whole cluster + dnc_list
  // + mailed-record address), so a DNC failure can't sink these notes.
  if (result.is_dnc) update.recommended_followup_date = null

  const { error } = await sb.from("leads").update(update).eq("id", leadId)
  if (!error && mergedDetails.length > 0 && card.anchorId && card.anchorId !== leadId) {
    const { error: anchorErr } = await sb.from("leads").update({ property_details: mergedDetails }).eq("id", card.anchorId)
    if (anchorErr) console.error(`[analyze-call] card property details write failed for ${card.anchorId}:`, anchorErr.message)
  }
  // Mailed-record auto-link once triage has a name / address to match on
  // (direct-mail tracking, 2026-10-08). Best-effort, never fails the write.
  // Runs whenever the analysis carried a name or address (2026-10-21), not
  // only when this write changed one: a caller who says their address on a
  // voicemail must get the link even if the row already held the address
  // from an earlier pass. autoLinkMailRecord returns at once when the row
  // is already linked, so the re-run is cheap.
  // Runs even when this analysis carried neither (2026-11-09): the step also
  // credits the person to their mailing (lib/mailCredit), and a link made on
  // another row of theirs must reach this row too.
  if (!error) {
    try {
      // An opt-out's miss is held: markContactDnc below runs a looser match
      // first and announces the miss only if that fails too.
      await autoLinkMailRecord(sb, leadId, { letterName: result.letter_name ?? null, alert: !result.is_dnc })
    } catch (e) {
      console.warn("[mail-match] auto-link failed:", e instanceof Error ? e.message : String(e))
    }
  }
  if (error) {
    console.error(`[analyze-call] update failed for ${leadId}:`, error.message)
    // Silent-failure rule: a lost analyzer write must reach Telegram
    // (10-08 → 11-03 these failed unseen).
    await sendTelegramAlert(
      `⚠️ AI notes not saved — lead ${leadId} (${(existing?.caller_phone as string | null) ?? "no phone"}): ${error.message}`
    ).catch(() => {})
  }

  if (result.is_dnc) {
    // Explicit opt-out → DNC on every row of the contact, one dnc_list row
    // carrying the mailed record's address, outreach halted (lib/dnc.ts).
    const { markContactDnc } = await import("@/lib/dnc")
    const out = await markContactDnc(sb, leadId, {
      addedBy: "ai",
      heardAddress: (existing?.property_address as string | null) || result.property_address || null,
    })
    console.log(`[analyze-call] auto-DNC lead ${leadId}: ${out.ok ? "saved" : out.error} — ${result.followup_reason || "no reason text"}`)
  }

  // Option B — relationships self-heal (Sheet→Supabase migration, 2026-05-22).
  // If this caller was promoted to the Book of Business while the call was
  // still transcribing, their relationship row froze with a bare "Promoted
  // from Leads." stub. Now that the transcript landed and we have a real
  // ai_summary, fill that stub in. Match on source_lead_id (the precise FK)
  // OR caller_phone (covers contacts promoted before the FK existed). Only
  // the stub is healed — hand-written notes are never clobbered. Best-effort.
  try {
    const summary = (result.summary || "").replace(/\s+/g, " ").trim()
    if (summary) {
      const orParts = [`source_lead_id.eq.${leadId}`]
      if (existing?.caller_phone) orParts.push(`phone.eq.${existing.caller_phone}`)
      const { data: rels } = await sb
        .from("relationships")
        .select("id, notes")
        .or(orParts.join(","))
      const isStub = (n: string | null) =>
        !n || !n.trim() || n.trim() === "Promoted from Leads."
      const healIds = (rels ?? [])
        .filter((r) => isStub(r.notes as string | null))
        .map((r) => r.id as string)
      if (healIds.length > 0) {
        const { error: relErr } = await sb
          .from("relationships")
          .update({
            notes: `Promoted from Leads. ${summary}`.slice(0, 1000),
            enriched_at: new Date().toISOString(),
          })
          .in("id", healIds)
        if (relErr) {
          console.error(`[analyze-call] relationship self-heal failed for ${leadId}:`, relErr.message)
        }
      }
    }
  } catch (e) {
    console.error(`[analyze-call] relationship self-heal threw for ${leadId}:`, e)
  }

  // A meeting agreed in the conversation → calendar, card milestone,
  // Telegram card (lib/appointments). Skips itself when already booked.
  if (result.appointment && !result.is_dnc) {
    const { bookAppointmentFromAnalysis } = await import("@/lib/appointments")
    await bookAppointmentFromAnalysis(leadId, result.appointment, opts?.channel === "text" ? "text" : "call")
  }

  // 2026-05-11 Fix 1 — cluster-wide cache invalidation. The summary endpoint
  // builds its paragraph from the FULL conversation cluster while this
  // analyzer only sees the fresh recording. If a card was expanded BEFORE
  // the recording landed, the summary endpoint already wrote
  // ai_summary_generated_at=<recent> onto an anchor row whose own
  // created_at never updates when the transcript arrives — so the cache
  // check (cachedTs > latestEventTs) keeps serving the stale "no recorded
  // contact events" paragraph forever. Nulling ai_summary_generated_at on
  // every row in this contact's cluster forces the next /summary call to
  // miss cache and regenerate against the full transcript.
  //
  // Done as the LAST step so it can't race against the analysis write
  // above.
  await invalidateClusterSummary(sb, leadId, existing)
}

// Cold no-signal default. Used when an inbound call produced no transcript
// (caller hung up without leaving a message, or Whisper failed) or the
// analyzer couldn't produce a result. The lead is still real — it just gave
// us nothing to grade — so rather than leave a blank temperature badge and
// no follow-up forever, we stamp it `cold` with a 6-month nurture follow-up
// so it stays on the drip and resurfaces. Only fills fields that are
// currently empty, so a later real transcript (or a hand edit) wins.
export async function applyColdNoSignalDefault(leadId: string): Promise<void> {
  const sb = getLeadsClient()
  const { data: existing } = await sb
    .from("leads")
    .select("temperature, recommended_followup_date, ai_summary, notes")
    .eq("id", leadId)
    .maybeSingle()
  if (!existing) return
  // Ryan's own notes beat the stock "left no message" line (2026-11-05: a
  // May re-run stamped 39 people "no message" whose notes said he'd talked
  // price with them).
  const { ryanNotes } = await import("@/lib/lead-notes")
  const mine = ryanNotes(existing.notes)?.split("\n")[0]?.trim() || null

  const update: Record<string, unknown> = {}
  if (!existing.temperature) update.temperature = "cold"
  if (!existing.recommended_followup_date) {
    update.recommended_followup_date = pacificDatePlusDays(180)
    update.followup_reason =
      "Called but left no message — cold, routine 6-month nurture check-in."
    update.followup_generated_at = new Date().toISOString()
  }
  if (!existing.ai_summary) {
    update.ai_summary = mine
      ? `From your notes: ${mine.slice(0, 300)}`
      : "Caller reached voicemail but didn't leave a message — no details to go on yet. Kept on the nurture drip with a 6-month check-in."
    update.ai_summary_generated_at = new Date().toISOString()
  }
  if (Object.keys(update).length === 0) return

  const { error } = await sb.from("leads").update(update).eq("id", leadId)
  // Mailed-record auto-link once triage has a name / address to match on
  // (direct-mail tracking, 2026-10-08). Best-effort, never fails the write.
  if (!error) {
    try {
      await autoLinkMailRecord(sb, leadId)
    } catch (e) {
      console.warn("[mail-match] auto-link failed:", e instanceof Error ? e.message : String(e))
    }
  }
  if (error) console.error(`[cold-default] update failed for ${leadId}:`, error.message)
}

// Email-lead triage — same Sonnet model as the call/voicemail path, but the
// prompt is tuned for written replies and also asks the model to draft a
// short text-message-style reply that Ryan can edit and send from the
// lead card. Returns null on any failure (non-fatal).
//
// Phase 7D: outputs temperature (hot/warm/cold) instead of a status — the
// lifecycle dropdown is Ryan's, AI only sets temperature. `is_dead` is a
// separate boolean for spam/unsubscribe so the caller can still flip
// lifecycle status to "dead" without conflating it with temperature.
export interface EmailTriageResult {
  temperature: Temperature
  is_dead: boolean
  /** The sender explicitly asked to be removed / not contacted (Ryan's DNC rule). */
  is_dnc?: boolean
  summary: string
  suggestedReply: string
  // Offer detection — same rules as analyzeCallTranscript. Captures the
  // case where Ryan has emailed the seller a specific number (typical
  // direct-mail back-and-forth ending in "Based on what you described,
  // I could offer $X").
  offer_amount: number | null
  offer_verbalized: boolean
  // Follow-up extraction (2026-09-02). Without these an inbound email could
  // not create a task at all: /api/follow-ups selects on
  // `drip_campaign_type NOT NULL OR recommended_followup_date NOT NULL`, so a
  // seller writing "give me a call tomorrow" produced nothing (Chris
  // Shoemaker, 2026-09-02). The call path has always set these via
  // analyzeCallTranscript; email now matches it. Null unless the seller's own
  // words justify a date.
  recommended_followup_date: string | null
  followup_reason: string | null
  // Reply Planner (2026-09-24): the first plan chip. Stamped on leads.moment
  // so the card, worklists and the drip engine know what kind of moment the
  // latest message created. Null when the model didn't return a valid one.
  moment: string | null
  // Mailed-record matching (2026-10-13). The call path has always extracted
  // the property address; email never did, so an owner who wrote "got your
  // letter about 4032 Ross Park Ct" stayed Unmatched in Campaign Performance
  // (autoLinkMailRecord keys on leads.property_address). Best-effort, even
  // partial — Ryan can clean it up. Null when no address was mentioned.
  property_address: string | null
}

// Validator (2026-10-21): keeps every valid field and defaults the rest.
// Before, one off-list value (`suggestedReply: null` on a "please ignore"
// probe, an unknown temperature) returned null and the card lost the
// summary, the property_address and the moment — silently. Now null only
// means the model call threw or no JSON object came back, and both of
// those log the raw text and alert Telegram (`context.sender` names the
// lead in the alert).
export async function triageEmailLead(
  subject: string,
  body: string,
  context?: { sender?: string | null }
): Promise<EmailTriageResult | null> {
  if (!hasLlmKey()) {
    console.warn("[triage-email] ANTHROPIC_API_KEY not set; skipping triage")
    return null
  }
  const sender = context?.sender?.trim() || "unknown sender"
  const failAlert = (why: string) =>
    sendTelegramAlert(
      `⚠️ Email triage failed — lead from ${sender} inserted without AI notes (${why}). ` +
        `Subject: ${subject.slice(0, 80)}. The card has the message; summary / temperature / address were not extracted.`
    ).catch(() => {})

  const today = pacificDate()
  const prompt = `You are triaging an email response to a real estate direct mail campaign. The sender received a mailer about selling their home.

TODAY IS ${today}.

Subject: ${subject}
Body: ${body}

Respond in JSON only:
{
  "temperature": "hot" | "warm" | "cold",
  "is_dead": true | false,
  "is_dnc": true | false,
  "summary": "one sentence summary",
  "suggestedReply": "a short, natural text-message-style reply Ryan can send. Warm, direct, no fluff. 1-2 sentences max.",
  "offer_amount": number | null,
  "offer_verbalized": true | false,
  "recommended_followup_date": "YYYY-MM-DD" | null,
  "followup_reason": "short phrase quoting the sender" | null,
  "moment": "soft_no" | "hard_no_optout" | "question" | "invitation_to_talk" | "price_pushback" | "offer_requested" | "info_provided" | "junk_wrong_person",
  "property_address": "street address of the property the sender is writing about" | null
}

temperature:
${TEMPERATURE_RUBRIC}

${LEAD_MOMENT_RUBRIC}

is_dead: true ONLY for spam / wrong number / explicit unsubscribe / hostile.
  Default false. Use this flag, not temperature, to mark a lead as dead.

is_dnc: true ONLY when the sender explicitly asks to be removed or not
  contacted again ("take me off your list", "remove me", "unsubscribe", "stop
  sending me letters", "don't contact me again"). "Not interested" / "not
  selling" / "already sold" alone is FALSE — a no today is a future seller.

OFFER DETECTION
- offer_amount: dollar amount Ryan stated as a purchase price to the seller
    in THIS email thread. Number only (e.g., 800000 for "$800K"). Null if
    no offer.
- offer_verbalized: true if Ryan stated a specific price; false otherwise.
- CRITICAL: this is RYAN'S price to the seller — NOT the seller's asking
    price. If only the seller mentions a price ("I'm asking $1.2M"), both
    fields stay null. Soft offers count: "I could offer around $700K" →
    700000. Ranges → midpoint rounded.
- The body field may contain the seller's reply only or a full email
    thread. Identify which lines are Ryan's (look for "From: Ryan" or his
    sign-off "— Ryan" / "Ryan LaRocca"). If you can't tell who said the
    number, default to null.

FOLLOW-UP DATE
- recommended_followup_date: the date Ryan should next reach out, as
    YYYY-MM-DD, derived from what the SENDER actually wrote. Resolve relative
    wording against TODAY ("tomorrow", "next week", "after the first of the
    month", "in the spring").
- Rule 0 — Ryan's promise wins. If the thread shows RYAN committed to send
    or do something ("I'll get you a number this week", "I'll pull comps and
    email them", "let me look and I'll get back to you"), then
    recommended_followup_date = TOMORROW (today + 1), regardless of any
    timing he or the sender mentioned. ONE EXCEPTION: when Ryan said he
    would do it the SAME DAY ("this afternoon", "tonight", "later today",
    "by end of day"), recommended_followup_date = TODAY and followup_reason
    quotes his timing words. followup_reason names the deliverable
    first, then quotes Ryan ("Email the number Ryan promised — 'I'll get you
    a number this week'"). Never add days "to confirm receipt". Tomorrow is
    the next calendar day, weekends included.
- Set a date whenever the sender invites contact or names a timeframe, even
    loosely. These all warrant one:
      • an explicit invitation — "give me a call", "call me at 408-...",
        "let me know", "please contact me", "what's your offer?"
      • a stated timeline — "not until spring", "check back in 60 days",
        "after we close on the other place"
      • an open question aimed at Ryan that he still owes an answer to.
    A bare invitation with no timing → tomorrow.
- followup_reason: a short phrase in the sender's own words explaining the
    date, e.g. "said 'give me a call to discuss timing and pricing'". This is
    what Ryan reads in the worklist, so make it specific and quote them.
- Both null when the sender declined, opted out, or gave nothing to act on.
    Never invent a date to look useful — null is the correct answer for a
    hard no. If you set one field you must set the other.

PROPERTY ADDRESS
- property_address: the address of the property the sender is writing
    about — the house the mailer was about, or one they want to sell. Copy
    it as written, street number + street first, then city/zip if given
    ("4032 Ross Park Ct, San Jose"). Partial is fine ("the Ross Park house"
    → "Ross Park"). Null only if no property address or street is mentioned.
    Never use Ryan's own address, a return address, or an address in a
    signature block.`

  let rawText = ""
  try {
    // 200 was already tight for summary + suggestedReply; the two follow-up
    // fields pushed it to 700, and a truncated object reads as "triage
    // returned null" rather than an error. 1500 + the 3x retry in
    // completeText closes that hole. Thinking is off: short JSON, and the
    // budget would otherwise go to reasoning instead of the object.
    const out = await completeText({ model: SONNET, prompt, maxTokens: 1500, thinking: false, tag: "[triage-email]" })
    rawText = out.text
    if (!rawText) {
      console.error("[triage-email] empty model response")
      await failAlert("empty model response")
      return null
    }

    const parsed = JSON.parse(extractJsonObject(rawText)) as {
      temperature?: unknown
      is_dead?: unknown
      is_dnc?: unknown
      summary?: unknown
      suggestedReply?: unknown
      offer_amount?: unknown
      offer_verbalized?: unknown
      recommended_followup_date?: unknown
      followup_reason?: unknown
      moment?: unknown
      property_address?: unknown
    }
    if (!parsed || typeof parsed !== "object") {
      console.error("[triage-email] no JSON object in response:", rawText.slice(0, 500))
      await failAlert("no JSON object in the response")
      return null
    }

    const defaulted: string[] = []
    let temperature: Temperature = "cold"
    if (
      typeof parsed.temperature === "string" &&
      (VALID_TEMPERATURES as readonly string[]).includes(parsed.temperature)
    ) {
      temperature = parsed.temperature as Temperature
    } else {
      defaulted.push(`temperature=${JSON.stringify(parsed.temperature ?? null)} → "cold"`)
    }
    let summary = body.trim().slice(0, 160)
    if (typeof parsed.summary === "string" && parsed.summary.trim()) {
      summary = parsed.summary.trim()
    } else {
      defaulted.push("summary missing → first 160 chars of body")
    }
    // The drafter runs separately (Reply Planner), so an empty reply is
    // fine here; the email route stores "" as null and triggerTelegramDraft
    // never reads this field.
    let suggestedReply = ""
    if (typeof parsed.suggestedReply === "string" && parsed.suggestedReply.trim()) {
      suggestedReply = parsed.suggestedReply.trim()
    } else {
      defaulted.push('suggestedReply missing → ""')
    }
    const moment = isLeadMoment(parsed.moment) ? parsed.moment : null
    if (!moment && parsed.moment != null) defaulted.push(`moment=${JSON.stringify(parsed.moment)} → null`)
    if (defaulted.length) {
      console.warn(`[triage-email] field defaulted: ${defaulted.join("; ")}`, rawText.slice(0, 500))
    }

    // Same shape + guard the call path uses: a date only counts with a
    // reason beside it, and the long-horizon check clears "call back in a
    // couple years" paired with a next-week date.
    const rawDate =
      typeof parsed.recommended_followup_date === "string" &&
      /^\d{4}-\d{2}-\d{2}$/.test(parsed.recommended_followup_date.trim())
        ? parsed.recommended_followup_date.trim()
        : null
    const rawReason =
      typeof parsed.followup_reason === "string" && parsed.followup_reason.trim()
        ? parsed.followup_reason.trim()
        : null
    const guarded = validateFollowupAgainstReason(
      rawDate && rawReason ? rawDate : null,
      rawDate && rawReason ? rawReason : null
    )
    // Owed clamp after the long-horizon guard — Ryan's "I'll get you a
    // number this week" comes due tomorrow, not at the end of the week.
    const owed = clampOwedFollowup(guarded.date, guarded.reason, today)
    const { date: followupDate, reason: followupReason } = clampOfferRequestedFollowup(
      moment,
      parsed.offer_verbalized === true,
      owed.date,
      owed.reason,
      today
    )

    return {
      temperature,
      is_dead: parsed.is_dead === true,
      is_dnc: parsed.is_dnc === true,
      summary,
      suggestedReply,
      offer_amount:
        typeof parsed.offer_amount === "number" && Number.isFinite(parsed.offer_amount) && parsed.offer_amount > 0
          ? parsed.offer_amount
          : null,
      offer_verbalized: parsed.offer_verbalized === true,
      recommended_followup_date: followupDate,
      followup_reason: followupReason,
      moment,
      // Always carried through when it is a non-empty string — this is the
      // key autoLinkMailRecord matches the mailed record on.
      property_address:
        typeof parsed.property_address === "string" && parsed.property_address.trim()
          ? parsed.property_address.trim().slice(0, 200)
          : null,
    }
  } catch (e) {
    // Model call threw, or JSON.parse found no object. Both are the
    // "card inserted without AI notes" case Ryan has to hear about.
    console.error("[triage-email] Threw:", e instanceof Error ? e.message : String(e), "raw:", rawText.slice(0, 500))
    await failAlert(e instanceof Error ? e.message.slice(0, 120) : "model call threw")
    return null
  }
}
