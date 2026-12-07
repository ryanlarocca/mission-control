#!/usr/bin/env node
/* eslint-disable */
/**
 * Phase 7B Lead Drip Engine.
 *
 * Run hourly via launchd (infrastructure/launchd/com.lrghomes.drip-engine.plist).
 * One pass = (1) drain any approved drip_queue rows from previous runs,
 * (2) scan eligible leads, (3) for each lead due a touch, check for active
 * conversation, generate content via Haiku, and either auto-send (if
 * DRIP_AUTO_SEND=true) or queue + Telegram approval gate.
 *
 * Campaign cadences live in lib/drip-cadences.json (shared with
 * lib/drip-campaigns.ts). The engine stays plain CJS because the launchd job
 * runs `node scripts/drip-engine.js` with no TS toolchain.
 *
 * Usage:
 *   node scripts/drip-engine.js                # full pass
 *   node scripts/drip-engine.js --dry-run      # generate but don't queue/send
 *   node scripts/drip-engine.js --lead <uuid>  # process a single lead by id
 */

"use strict"

const fs = require("node:fs")
const path = require("node:path")
const { google } = require("googleapis")
const { createClient } = require("@supabase/supabase-js")
const { anthropicClient: makeAnthropicClient } = require("./llm-usage.cjs")
const { buildEmailMime } = require("./email-mime.js")
const { runAutopilot } = require("./autopilot.js")
const { dropScanOnly } = require("./scan-only.js")

// ─── env loader (matches scripts/run-migration.mjs) ─────────────────────────

const REPO_ROOT = path.resolve(__dirname, "..")
const ENV_PATH = path.join(REPO_ROOT, ".env.local")

function loadEnvLocal() {
  if (!fs.existsSync(ENV_PATH)) return
  for (const line of fs.readFileSync(ENV_PATH, "utf-8").split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith("#")) continue
    const eq = trimmed.indexOf("=")
    if (eq < 0) continue
    const key = trimmed.slice(0, eq).trim()
    let val = trimmed.slice(eq + 1).trim()
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1)
    }
    if (process.env[key] === undefined) process.env[key] = val
  }
}
loadEnvLocal()

const args = process.argv.slice(2)
const DRY_RUN = args.includes("--dry-run")
const LEAD_FILTER_ID = (() => {
  const i = args.indexOf("--lead")
  return i >= 0 ? args[i + 1] : null
})()
// --now (only with --lead): manual trigger from the Prepare button. Bypasses
// the deferrals that exist for the unattended hourly pass (cadence not-due,
// upcoming call follow-up, active-conversation hold + its clock reset) but
// keeps the hard safety checks — DNC/stop status, pending row, hard stop.
// The draft is still approval-gated.
const MANUAL_NOW = args.includes("--now") && LEAD_FILTER_ID !== null
const AUTO_SEND = (process.env.DRIP_AUTO_SEND || "false").toLowerCase() === "true"
const SIDECAR_URL = process.env.SIDECAR_URL || "http://localhost:5799"
const APPLE_EPOCH_OFFSET_MS = 978307200000

// ─── campaign cadence ───────────────────────────────────────────────────────
//
// One copy, shared with lib/drip-campaigns.ts (2026-11-05). The two used to
// be hand-mirrored and drifted (direct_mail_sms ran one schedule here and
// forecast another on the card).
const DRIP_CAMPAIGNS = require("../lib/drip-cadences.json").campaigns
const WEBSITE_FOLLOWUP_TYPES = new Set(["website_followup", "website_followup_email"])

// Phase 7C: lifecycle-only stop list. Dead = terminal. Active was removed
// 2026-10-24 (Ryan): status moves automatically now and must not pause or
// resume drips — keep in lockstep with lib/drip-campaigns.ts. The DNC and Junk *flags* (is_dnc / is_junk) are checked
// separately in fetchEligibleLeads so a lead can be `dead` without being
// DNC, and `is_dnc` halts everything regardless of status.
const DRIP_STOP_STATUSES = new Set(["dead"])

// When an email-only campaign acquires a phone, alternate channels by
// touch parity (odd → iMessage, even → email). Mirrors google_ads_form's
// pattern. Returns the original channel when phone is absent / N/A.
function effectiveChannel(campaign, touchNumber, hasPhone) {
  const defined = campaign.touches.find((t) => t.touchNumber === touchNumber)
  if ((campaign.type === "direct_mail_email" || campaign.type === "google_ads_email_only") && hasPhone) {
    return touchNumber % 2 === 1 ? "imessage" : "email"
  }
  // Long-term nurture downgrades its iMessage touches to email when the
  // lead has no phone — otherwise they silently no-op.
  if (campaign.type === "long_term_nurture" && !hasPhone) {
    return "email"
  }
  return defined ? defined.channel : "imessage"
}

function getNextTouch(campaign, currentTouchNumber) {
  const cur = currentTouchNumber == null ? -1 : currentTouchNumber
  return campaign.touches.find((t) => t.touchNumber > cur) || null
}

// ─── supabase ───────────────────────────────────────────────────────────────

function getSupabase() {
  const url = process.env.LRG_SUPABASE_URL
  const key = process.env.LRG_SUPABASE_SERVICE_KEY
  if (!url || !key) {
    throw new Error("LRG_SUPABASE_URL and LRG_SUPABASE_SERVICE_KEY must be set")
  }
  return createClient(url, key, { auth: { persistSession: false } })
}

// ─── activity check via sidecar ─────────────────────────────────────────────

async function fetchIMessageHistory(phone) {
  if (!phone) return []
  try {
    const res = await fetch(`${SIDECAR_URL}/sync-imessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phone }),
    })
    if (!res.ok) {
      console.warn(`[drip] sync-imessage HTTP ${res.status} for ${phone}`)
      return []
    }
    const data = await res.json()
    return Array.isArray(data.messages) ? data.messages : []
  } catch (e) {
    console.warn(`[drip] sync-imessage error for ${phone}:`, e.message)
    return []
  }
}

// "Active conversation" means any message (inbound from lead OR outbound from
// Ryan that wasn't a drip) since last_drip_sent_at. The brief calls this the
// HOLD condition: drip pauses, clock resets to give the human conversation
// space. last_drip_sent_at is ISO; sidecar timestamps are Apple-epoch ms.
async function hasActiveConversation(lead, sb) {
  const sinceUnixMs = lead.last_drip_sent_at
    ? new Date(lead.last_drip_sent_at).getTime()
    : new Date(lead.created_at).getTime()
  const sinceAppleMs = sinceUnixMs - APPLE_EPOCH_OFFSET_MS

  // chat.db check (only meaningful when we have a phone)
  if (lead.caller_phone) {
    const messages = await fetchIMessageHistory(lead.caller_phone)
    const recent = messages.filter((m) => Number(m.timestamp) > sinceAppleMs)
    if (recent.length > 0) {
      console.log(`[drip] HOLD lead ${lead.id}: ${recent.length} chat.db msg(s) since last touch`)
      return { hold: true, reason: "chatdb_recent" }
    }
  }

  // Supabase rows: any non-drip activity since last_drip_sent_at means the
  // human is engaged. Drip-sent rows have lead_type prefixed with "drip_".
  // Match by phone if we have one, else by email. PostgREST `.or()` would
  // mishandle the "+" in E.164 phones; an .eq() chain is safer.
  const sinceIso = new Date(sinceUnixMs).toISOString()
  const baseQuery = sb
    .from("leads")
    .select("id, lead_type, twilio_number, message, created_at")
    .gt("created_at", sinceIso)
  const { data: events, error } = lead.caller_phone
    ? await baseQuery.eq("caller_phone", lead.caller_phone)
    : lead.email
    ? await baseQuery.eq("email", lead.email)
    : { data: [], error: null }
  if (error) {
    console.warn(`[drip] activity query failed for ${lead.id}:`, error.message)
    return { hold: false, reason: "query_error" }
  }
  for (const ev of events || []) {
    if (!ev.lead_type) continue
    if (ev.lead_type.startsWith("drip_")) continue
    // Any non-drip event (inbound or Ryan's manual outbound) is a HOLD.
    return { hold: true, reason: `db_${ev.lead_type}` }
  }
  return { hold: false }
}

// ─── conversation history (for prompt context) ─────────────────────────────

async function buildConversationHistory(lead, sb) {
  const lines = []
  // Pull all leads-table rows that share a contact key, oldest → newest.
  let q = sb
    .from("leads")
    .select("created_at, lead_type, twilio_number, message")
    .order("created_at", { ascending: true })
    .limit(50)
  if (lead.caller_phone) {
    q = q.eq("caller_phone", lead.caller_phone)
  } else if (lead.email) {
    q = q.eq("email", lead.email)
  } else {
    q = q.eq("id", lead.id)
  }
  const { data, error } = await q
  if (error) {
    console.warn(`[drip] history query failed for ${lead.id}:`, error.message)
    return ""
  }
  for (const row of data || []) {
    const isOut = !row.twilio_number
    const dir = isOut
      ? (row.lead_type && row.lead_type.startsWith("drip_") ? "ryan(drip)" : "ryan")
      : "lead"
    const txt = (row.message || "").trim().slice(0, 600)
    if (!txt) continue
    lines.push(`[${row.created_at}] ${dir}: ${txt}`)
  }

  // chat.db tail — adds messages we haven't logged into Supabase yet.
  if (lead.caller_phone) {
    const msgs = await fetchIMessageHistory(lead.caller_phone)
    for (const m of msgs.slice(-20)) {
      const dir = m.is_from_me ? "ryan" : "lead"
      const ts = new Date(Number(m.timestamp) + APPLE_EPOCH_OFFSET_MS).toISOString()
      const txt = (m.text || "").trim().slice(0, 600)
      if (!txt) continue
      lines.push(`[${ts}] ${dir}(imsg): ${txt}`)
    }
  }
  return lines.join("\n")
}

// ─── responsiveness signal extraction ───────────────────────────────────────
//
// Look at the cluster's recent activity and answer one question: has the lead
// actually responded to anything Ryan has sent? The raw transcript blob in
// `history` *contains* the answer but Haiku has to infer it, which goes
// wrong (e.g. drafting "Got your missed call yesterday" to a lead Ryan has
// been chasing). This extractor surfaces the pattern as structured signal
// so the prompt can pick a different phase guidance variant deterministically.
//
// State definitions:
//   engaged      — lead has replied since Ryan's most recent outbound, within 7d
//   gone_quiet   — lead responded earlier but has stopped (no inbound in 7d+
//                  AND Ryan has reached out since their last inbound)
//   never_responded — Ryan has made >=1 outbound; the lead has never replied
//                  to outreach (inbounds BEFORE Ryan's first outbound — like a
//                  Google-Ads form submission — don't count as a "response")
//   first_contact — no outbound has gone out yet; treat as standard phase
//
// Counts cover the last 30d so the prompt can quote real numbers.

const RESPONSIVENESS_WINDOW_DAYS = 30
const GONE_QUIET_DAYS = 7

function isOutboundRow(row) {
  // leads-table heuristic: rows that came through Twilio have a non-null
  // twilio_number (inbound from the lead's perspective — they dialed in or
  // texted Ryan's Twilio line). Outbound rows from Ryan have a null
  // twilio_number. Drip-sent rows are also outbound and start with "drip_".
  if (row.lead_type && String(row.lead_type).startsWith("drip_")) return true
  return !row.twilio_number
}

function classifyOutbound(leadType) {
  const t = String(leadType || "")
  if (t === "call" || t === "voicemail" || t === "outbound_call") return "call"
  if (t.startsWith("drip_imessage") || t === "imessage_outbound" || t === "sms_outbound") return "imessage"
  if (t.startsWith("drip_email") || t === "email_outbound") return "email"
  return "other"
}

function classifyInbound(leadType) {
  const t = String(leadType || "")
  if (t === "call" || t === "voicemail") return "call"
  if (t === "sms" || t === "imessage" || t === "imessage_inbound") return "sms"
  if (t === "email" || t === "email_inbound") return "email"
  // form_submission / google_ads_form etc. are inbound but not a "reply".
  if (t.includes("form")) return "form"
  return "other"
}

// "Brief inbound" patterns. Strip punctuation/whitespace, lowercase, then
// match. If the lead's most-recent inbound matches one of these AND is
// short, we treat it as substance-free — useful for direct_mail_call leads
// where someone called back, left a "thank you" voicemail, and never said
// what they wanted. The drip then needs to ASK what they were reaching out
// about, not pretend it knows.
const BRIEF_INBOUND_PATTERNS = [
  /^$/,                                          // empty (failed transcription)
  /^(thanks?|thank you|ty|appreciate it|cool|ok+|okay|sure|yes|yep|no|nope|hi|hello|hey)\.?$/,
  /^(got it|sounds good|will do|talk soon|bye|goodbye)\.?$/,
]
const BRIEF_INBOUND_MAX_CHARS = 60

function isBriefInbound(messageText) {
  const txt = (messageText || "").trim().toLowerCase().replace(/[.,!?]+$/, "")
  if (txt.length === 0) return true
  if (txt.length > BRIEF_INBOUND_MAX_CHARS) return false
  return BRIEF_INBOUND_PATTERNS.some((re) => re.test(txt))
}

async function extractResponsivenessSignals(lead, sb) {
  const since = new Date(Date.now() - RESPONSIVENESS_WINDOW_DAYS * 86400000).toISOString()
  let q = sb
    .from("leads")
    .select("created_at, lead_type, twilio_number, message")
    .order("created_at", { ascending: true })
    .gte("created_at", since)
    .limit(200)
  if (lead.caller_phone) q = q.eq("caller_phone", lead.caller_phone)
  else if (lead.email) q = q.eq("email", lead.email)
  else q = q.eq("id", lead.id)
  const { data, error } = await q
  if (error) {
    console.warn(`[drip] responsiveness query failed for ${lead.id}:`, error.message)
    return null
  }

  const events = []
  for (const row of data || []) {
    const isOut = isOutboundRow(row)
    events.push({ ts: row.created_at, isOut, kind: isOut ? classifyOutbound(row.lead_type) : classifyInbound(row.lead_type), text: row.message || "" })
  }

  // Add chat.db tail (best-effort — sidecar may be down). Only counts the
  // most recent 50 messages within our window.
  if (lead.caller_phone) {
    try {
      const msgs = await fetchIMessageHistory(lead.caller_phone)
      for (const m of msgs.slice(-50)) {
        const ts = new Date(Number(m.timestamp) + APPLE_EPOCH_OFFSET_MS).toISOString()
        if (ts < since) continue
        events.push({ ts, isOut: !!m.is_from_me, kind: m.is_from_me ? "imessage" : "sms" })
      }
    } catch (_) { /* ignore */ }
  }
  events.sort((a, b) => a.ts.localeCompare(b.ts))

  const outbound = { call: 0, imessage: 0, email: 0 }
  const inbound = { call: 0, sms: 0, email: 0 }
  let firstOutboundTs = null
  let lastOutboundTs = null
  let lastInboundTs = null
  let lastInboundKind = null    // 'call' | 'voicemail-like' | 'sms' | 'email'
  let lastInboundText = ""      // raw transcript / message body for the most recent inbound
  let responsesSinceFirstOutbound = 0
  let lastResponseTs = null

  for (const e of events) {
    if (e.isOut) {
      if (e.kind === "call") outbound.call += 1
      else if (e.kind === "imessage") outbound.imessage += 1
      else if (e.kind === "email") outbound.email += 1
      if (!firstOutboundTs) firstOutboundTs = e.ts
      lastOutboundTs = e.ts
    } else {
      // Form submissions don't count as a "response" to outreach — they're
      // the original lead source.
      if (e.kind === "form") continue
      if (e.kind === "call") inbound.call += 1
      else if (e.kind === "sms") inbound.sms += 1
      else if (e.kind === "email") inbound.email += 1
      lastInboundTs = e.ts
      lastInboundKind = e.kind
      lastInboundText = e.text || ""
      if (firstOutboundTs && e.ts > firstOutboundTs) {
        responsesSinceFirstOutbound += 1
        lastResponseTs = e.ts
      }
    }
  }

  // "Brief inbound" classification — only relevant when there IS a recent
  // inbound to characterize. Used by the prompt to switch touch #1 from
  // "follow up on the letter" → "I see you called/voicemailed me, were
  // you reaching out about a letter I sent?".
  const briefInbound = lastInboundTs != null && isBriefInbound(lastInboundText)

  const outboundTotal = outbound.call + outbound.imessage + outbound.email
  const inboundTotal = inbound.call + inbound.sms + inbound.email
  const daysSinceLastInbound = lastInboundTs
    ? Math.floor((Date.now() - new Date(lastInboundTs).getTime()) / 86400000)
    : null
  const daysSinceLastResponse = lastResponseTs
    ? Math.floor((Date.now() - new Date(lastResponseTs).getTime()) / 86400000)
    : null

  let state
  if (outboundTotal === 0) {
    state = "first_contact"
  } else if (responsesSinceFirstOutbound === 0) {
    state = "never_responded"
  } else if (daysSinceLastResponse !== null && daysSinceLastResponse >= GONE_QUIET_DAYS) {
    state = "gone_quiet"
  } else {
    state = "engaged"
  }

  return {
    state,
    outbound,
    inbound,
    outboundTotal,
    inboundTotal,
    daysSinceLastInbound,
    daysSinceLastResponse,
    responsesSinceFirstOutbound,
    briefInbound,
    lastInboundKind,
  }
}

// ─── junk filter (Part 8) ───────────────────────────────────────────────────

// Explicit remove requests only (Ryan's DNC rule, 2026-10-28 / 11-03):
// "not interested" / "not selling" / "wrong number" are NOT DNC — a no today
// is a future seller. Bare "don't call" is out too: historic voicemails say
// "…if it's verifiable then call me. Otherwise don't call" (Craig, 331
// Waverley) and "if you're not interested, I'll tear up your flyer" (Nancy
// Collins) — both warm, both wrongly DNC'd every hour 11-01 → 11-03.
// Patterns only run against the SELLER's lines, never Ryan's.
const HARD_STOP_PATTERNS = [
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

// history lines look like "[ts] lead: …", "[ts] lead(imsg): …", "[ts] ryan: …"
function detectHardStop(history) {
  // Split on entry starts, not newlines — a message can span lines.
  const sellerLines = history
    .split(/\n(?=\[)/)
    .filter((l) => /^\[[^\]]*\] lead(?:\([a-z]+\))?: /.test(l))
    .map((l) => l.replace(/^\[[^\]]*\] lead(?:\([a-z]+\))?: /, ""))
  for (const line of sellerLines) {
    // The bare-keyword pattern is anchored, so test each physical line too.
    for (const part of [line, ...line.split("\n")]) {
      for (const re of HARD_STOP_PATTERNS) {
        const m = re.exec(part)
        if (m) return m[0]
      }
    }
  }
  return null
}

// Soft signals — flag for clarifying-question tone but don't stop.
const BAY_AREA_HINT = /\b(bay area|san jose|oakland|fremont|santa clara|sunnyvale|cupertino|palo alto|mountain view|hayward|san mateo|redwood city|san francisco|sf|peninsula|silicon valley)\b/i
const SOFT_MISMATCH_PATTERNS = [
  /\bmobile home\b/i,
  /\btrailer\b/i,
  /\bmanufactured home\b/i,
  /\brenting\b/i,
  /\bmy landlord\b/i,
  /\bi\s+rent\b/i,
]

function detectSoftSignals(lead, history) {
  const reasons = []
  for (const re of SOFT_MISMATCH_PATTERNS) {
    if (re.test(history)) {
      reasons.push(`pattern:${re.source}`)
      break
    }
  }
  // Property mismatch — only when we actually have an address that names a
  // city/state outside the Bay Area. We avoid false positives by checking if
  // the address mentions a clearly non-CA state abbreviation.
  if (lead.property_address) {
    const addr = lead.property_address
    const looksOutOfArea = /\b(NY|TX|FL|WA|OR|AZ|NV|IL|MA|CO|GA|NC|VA|OH|MI|PA)\b/.test(addr)
    if (looksOutOfArea && !BAY_AREA_HINT.test(addr)) {
      reasons.push("address:out_of_area")
    }
  }
  return reasons
}

// ─── content generation (Sonnet 5 via the Anthropic SDK) ────────────────────
// Moved off OpenRouter 2026-09-09 — it was the last recurring charge on that
// account. Haiku → Sonnet 5 on 2026-10-21 (Ryan: Sonnet everywhere); thinking is
// disabled on the 400-token generation call so the budget goes to the text.

const DRIP_MODEL = "claude-sonnet-5"

function buildResponsivenessBlock(sig) {
  if (!sig) return ""
  // first_contact w/o brief_inbound has nothing useful to add over standard
  // phase guidance — skip the block to keep the prompt tight.
  if (sig.state === "first_contact" && !sig.briefInbound) return ""
  const obParts = []
  if (sig.outbound.call) obParts.push(`${sig.outbound.call} call/voicemail`)
  if (sig.outbound.imessage) obParts.push(`${sig.outbound.imessage} text`)
  if (sig.outbound.email) obParts.push(`${sig.outbound.email} email`)
  const inboundDesc = sig.responsesSinceFirstOutbound > 0
    ? `${sig.responsesSinceFirstOutbound} reply (${sig.daysSinceLastResponse}d ago)`
    : sig.inboundTotal > 0
    ? `${sig.inboundTotal} initial inbound${sig.briefInbound ? " (brief)" : ""}, no reply since`
    : "no reply"
  return `
RESPONSIVENESS (last 30 days):
- Ryan's outreach: ${obParts.join(", ") || "none"}
- Lead's response: ${inboundDesc}
- State: ${sig.state}${sig.briefInbound ? " (brief inbound)" : ""}
`
}

// Substance rotation for a lead who is not replying.
//
// Until 2026-09-03 both unresponsive branches below returned ONE fixed string
// regardless of touch number, so the touch-number ladder at the bottom of
// phaseGuidanceFor (early → value prop → long-tail) was unreachable for any
// silent lead. Combined with the separate "never repeat an opener" rule, the
// model was told to vary the SURFACE and keep the SUBSTANCE identical — which
// is exactly what came out. Grace Chang got six near-identical "just checking
// in, no pressure" emails; the only concrete reason to reply (cash, 2-3 week
// close, no repairs/commissions) did not appear until the sixth, by which
// point she had tuned out. Four of the six also apologized for the previous
// ones, because the old string interpolated the raw outbound count and the
// model escalated: "a few times" → "been persistent" → "reached out quite a
// bit". The stock example phrases leaked verbatim too ("just wanted to check
// in", "I'll leave you be").
//
// Responsiveness now sets the TONE; the touch number sets the SUBSTANCE.
function unresponsiveAngle(touchNumber) {
  if (touchNumber <= 1) {
    return "ANGLE — opening: short, warm, low-pressure. Say you'd like to help with the property and make it easy to reply. No terms yet."
  }
  if (touchNumber === 2) {
    return "ANGLE — terms: lead with the concrete offer, because this is the only real reason for them to reply. Cash, close in 2-3 weeks, no repairs, no commissions, no showings. State it plainly as what you can do, not as a pitch. This is the most important touch in the sequence — do not waste it on another availability check."
  }
  if (touchNumber === 3) {
    return "ANGLE — one specific question: ask a single concrete, low-effort question they can answer in a few words (e.g. whether it is tenant-occupied, roughly what they had in mind, whether they've already listed it). One question only — this is the one touch that may ask anything."
  }
  if (touchNumber === 4) {
    return "ANGLE — close the loop: say plainly that you will stop reaching out unless they want to keep talking, and mean it. No guilt, no tally of past messages, no 'I've tried a few times'. Warm and final."
  }
  return "ANGLE — dormant: one line, months apart, no ask. A brief market or seasonal note that leaves the door open. Assume they are not selling right now."
}

// Rules shared by every unresponsive touch. These exist because the old
// guidance produced escalating self-deprecation and boilerplate.
const UNRESPONSIVE_RULES = [
  "Do NOT apologize for previous messages and do NOT count them. Banned: \"I've reached out a few times\", \"I know I've been persistent\", \"I've reached out quite a bit\", \"sorry to keep bothering you\".",
  "Acknowledge the silence at most ONCE, and only on touches 1-2. After that just deliver the angle.",
  "Banned stock phrases (they became boilerplate): \"just wanted to check in\", \"I'll leave you be\", \"no worries if the timing's off\".",
  "Every message must carry something the previous ones did not. If the angle is already covered, say less rather than repeating.",
  "Do NOT imply the lead reached out to you.",
].join("\n  - ")

function phaseGuidanceFor(touchNumber, sig) {
  // Responsiveness sets the tone; the touch number sets the substance. The
  // tone rules stop the model inventing a reply that never happened; the
  // angle stops six touches from being the same message.
  if (sig && sig.state === "never_responded" && sig.outboundTotal >= 1) {
    return `UNRESPONSIVE — the lead has not replied. Ryan is the one reaching out; keep it warm and low-pressure, and never push.
  ${unresponsiveAngle(touchNumber)}
  - ${UNRESPONSIVE_RULES}`
  }
  if (sig && sig.state === "gone_quiet") {
    return `GONE QUIET — they responded earlier but the conversation died ${sig.daysSinceLastResponse}d ago. You MAY reference that you spoke before. No recap, no re-asking an old question.
  ${unresponsiveAngle(touchNumber)}
  - ${UNRESPONSIVE_RULES}`
  }
  // Brief initial inbound — lead reached out (call/voicemail/text) but the
  // content was too thin to interpret intent. Standard touch #1 ("just
  // following up on the letter") doesn't fit because it assumes we know
  // what they want. Drift to an acknowledge-and-ask pattern.
  if (sig && sig.briefInbound && touchNumber === 1) {
    const inboundDesc = sig.lastInboundKind === "call"
      ? "missed call and voicemail"
      : sig.lastInboundKind === "sms"
      ? "text"
      : sig.lastInboundKind === "email"
      ? "email"
      : "voicemail"
    return `AMBIGUOUS INITIAL CONTACT — the lead reached out via ${inboundDesc} but their message was too brief to know what they want (e.g. just "thank you" or an empty voicemail). Acknowledge that you saw the ${inboundDesc} from this number, then ASK if they were reaching out about a letter you sent. Example tone: "Hi — got a missed call and voicemail from this number. Were you reaching out about a letter I sent you?". Keep it warm, no assumptions about intent.`
  }
  return touchNumber <= 3
    ? "early — low pressure, availability check, no aggressive close"
    : touchNumber <= 6
    ? "mid — value prop: cash, fast close (2-3 wks), no repairs, no commissions, no showings"
    : "long-tail — staying on radar, seasonal market angle, simple check-in"
}

function buildSystemPrompt(args) {
  const { lead, campaign, touchNumber, channel, history, clarify, daysSinceCreated, responsiveness } = args
  const isGoogleAds = campaign.type.startsWith("google_ads") || WEBSITE_FOLLOWUP_TYPES.has(campaign.type)
  const isLongTermNurture = campaign.type === "long_term_nurture"
  const phaseGuidance = phaseGuidanceFor(touchNumber, responsiveness)
  const responsivenessBlock = buildResponsivenessBlock(responsiveness)
  const isUnresponsive = responsiveness && (responsiveness.state === "never_responded" || responsiveness.state === "gone_quiet")

  const channelLine = channel === "email"
    ? "Format: email. 2-5 sentences. Sign off only with — Ryan. No subject in body. No emojis."
    : "Format: text message (iMessage). 1-3 sentences. No sign-off. No emojis. Sound like a real person texted this."

  // Suppress the clarify-question turn when the lead has gone unresponsive —
  // pestering them with another question is the wrong move.
  const clarifyClause = clarify && !isUnresponsive
    ? "\nQUALIFYING TURN: instead of a standard follow-up, ask ONE natural clarifying question (e.g. property location, ownership, timing). Keep it conversational, not interrogative."
    : ""

  // Anti-hallucination rule. Haiku reads the PRIOR CONVERSATION transcripts
  // and confidently writes "Got your voicemail" / "Got your missed call"
  // even when those transcripts are Ryan's OUTBOUND voicemails (the
  // recording captured the lead's outgoing greeting at the start). When the
  // lead is silent, we forbid the whole class of "you reached out" phrasing.
  const directionRule = isUnresponsive
    ? `\n- DIRECTION: Ryan is the active party reaching out. The lead is silent — do NOT reference any past message, call, or voicemail from the lead, even if the conversation history mentions a voicemail (those are Ryan's outbound voicemails to the lead — the lead's greeting was captured in the recording). Forbidden phrases: "Got your missed call", "Got your voicemail", "Saw you reached out", "Thanks for getting back to me", "Returning your call", "Following up on your message". Frame everything as Ryan's effort to connect with them.`
    : ""

  // Long-term nurture — for leads who explicitly said "not now, maybe in a
  // year or two". The whole point is patience: a soft seasonal check-in, no
  // sales push, no question about timing (they already told us). Tone is
  // closer to "thinking of you" than "follow up on the letter". Never
  // mention the original mailer or treat them like a fresh lead — they're
  // someone Ryan has already had a real conversation with.
  if (isLongTermNurture) {
    return `You are writing a ${channel === "email" ? "soft check-in email" : "soft check-in text"} from Ryan, a cash home buyer in the Bay Area, to a lead Ryan already spoke with who said they're not ready to sell yet (typically a 1-2 year horizon).

RULES:
- Sound like a real person ${channel === "email" ? "wrote this" : "texted this"}. Warm, brief, no sales push.
- This is NOT a first contact. Do NOT reference a letter or treat them like a new lead.
- Do NOT ask about timing or readiness — they already told you they're not ready. Asking again is the wrong move.
- Goal is to stay in their orbit so they think of you when the time IS right. No clarifying questions, no value-prop pitch.
- ${channelLine}${directionRule}

PHASE GUIDANCE: long-term nurture touch #${touchNumber}. ${touchNumber === 1
      ? "First soft check-in, ~60 days after you last spoke. Brief 'how's the year going' or seasonal angle. No ask."
      : touchNumber <= 4
      ? "Quarterly seasonal check-in. Reference the season or a generic life event (new year, holidays, spring) where natural. Keep it short."
      : touchNumber === 5
      ? "Anniversary check-in (~1 year). 'It's been about a year since we talked' is fine. Still no ask."
      : "1.5+ year check-in. Light touch, possibly mention you're still around if the timing ever becomes right."}
${responsivenessBlock}${momentBlock(lead)}
LEAD CONTEXT:
- Name: ${lead.name || "(unknown)"}
- Property: ${lead.property_address || "(unknown)"}
- Touch number: ${touchNumber}
- Days since first contact: ${daysSinceCreated}

PRIOR CONVERSATION (oldest → newest):
${history || "(no prior conversation)"}

Output ONLY the message body — no preamble, no quotes, no labels.`
  }

  if (isGoogleAds) {
    return `You are writing a ${channel === "email" ? "follow-up email" : "follow-up text message"} from Ryan, a cash home buyer in the Bay Area, to a lead who filled out a form online about selling their property.

RULES:
- Sound like a real person ${channel === "email" ? "wrote this email" : "texted this"}. Short, casual, no filler.
- Never use "newsletter" tone or templated subject-verb-object patterns.
- Never repeat an opener from prior touches (conversation history is below).
- ${channelLine}${directionRule}

PHASE GUIDANCE: ${phaseGuidance}
${clarifyClause}
${responsivenessBlock}${momentBlock(lead)}
LEAD CONTEXT:
- Name: ${lead.name || "(unknown)"}
- Property: ${lead.property_address || "(unknown)"}
- Form submitted: ${lead.created_at}
- Touch number: ${touchNumber}
- Days since first contact: ${daysSinceCreated}

PRIOR CONVERSATION (oldest → newest, may be empty):
${history || "(no prior conversation)"}

Output ONLY the message body — no preamble, no quotes, no labels.`
  }

  // Direct mail
  return `You are writing a ${channel === "email" ? "follow-up email" : "follow-up text message"} from Ryan, a cash home buyer in the Bay Area, to a lead who received a physical letter and reached out (call/voicemail/sms/email).

RULES:
- Sound like a real person ${channel === "email" ? "wrote this email" : "texted this"}. Short, casual, no filler.
- Reference the letter they received where natural.
- Goal is to get them on a phone call — not to close digitally.
- Never repeat an opener from prior touches (conversation history below).
- ${channelLine}${directionRule}

PHASE GUIDANCE: ${phaseGuidance}
${clarifyClause}
${responsivenessBlock}${momentBlock(lead)}
LEAD CONTEXT:
- Name: ${lead.name || "(unknown)"}
- Property: ${lead.property_address || "(unknown — ask naturally if relevant)"}
- Entry method: ${lead.lead_type || "(unknown)"}
- Touch number: ${touchNumber}
- Days since first contact: ${daysSinceCreated}

PRIOR CONVERSATION (oldest → newest, may be empty):
${history || "(no prior conversation)"}

Output ONLY the message body — no preamble, no quotes, no labels.`
}

// ─── Reply Planner hooks (2026-09-24) ────────────────────────────────────────
// A drip touch inherits the moment of the lead's last inbound message
// (leads.moment, stamped at intake / by the card). The playbook's principles
// for that moment are appended to every touch prompt, a critic pass runs
// before the touch is queued, and every generated touch lands in
// reply_drafts (surface="drip") so edits and sends are recorded.
const PLAYBOOK_PATH = path.join(REPO_ROOT, "briefs", "REPLY_PLAYBOOK.md")
const DRIP_PROMPT_VERSION = "drip-engine-v1-2026-09-24"
const SONNET_MODEL = "claude-sonnet-5"
let playbookCache = null
function loadPlaybook() {
  try {
    const st = fs.statSync(PLAYBOOK_PATH)
    if (playbookCache && playbookCache.mtimeMs === st.mtimeMs) return playbookCache
    const raw = fs.readFileSync(PLAYBOOK_PATH, "utf8")
    const version = (raw.match(/^version:\s*(\S+)/m) || [])[1] || "unversioned"
    const principles = {}
    const re = /^###\s+([a-z_ /]+)\s*$/gm
    const heads = []
    let m
    while ((m = re.exec(raw))) heads.push({ name: m[1].trim(), start: m.index, end: m.index + m[0].length })
    heads.forEach((h, i) => {
      const body = raw.slice(h.end, i + 1 < heads.length ? heads[i + 1].start : raw.length)
      const pm = body.match(/Principles:\s*([\s\S]*?)(?:\n\s*\n(?:Observations|Pending whys)|\n##|$)/)
      const text = ((pm && pm[1]) || "").trim()
      for (const name of h.name.split("/").map((x) => x.trim()).filter(Boolean)) principles[name] = text
    })
    playbookCache = { mtimeMs: st.mtimeMs, version, principles }
  } catch (e) {
    playbookCache = playbookCache || { mtimeMs: 0, version: "missing", principles: {} }
  }
  return playbookCache
}
function momentPrinciples(moment) {
  if (!moment) return null
  const p = loadPlaybook().principles[moment]
  if (!p || /^\(to be written/i.test(p)) return null
  return p
}
function momentBlock(lead) {
  const p = momentPrinciples(lead && lead.moment)
  if (!p) return ""
  return `
THE LAST MESSAGE FROM THIS LEAD WAS A "${lead.moment}". Ryan's principles for anything sent after that moment (they override the phase guidance where they conflict):
${p}
`
}

// Critic — the same questions the card's drafter uses (lib/reply/critic.ts).
// Only runs on the fallback path; the Opus writer route runs its own.
async function critiqueTouch({ lead, message, channel, touchNumber, history }) {
  if (!process.env.ANTHROPIC_API_KEY) return { verdict: { ok: true, issues: ["critic skipped"], rewritten: false }, message }
  const principles = momentPrinciples(lead.moment)
  const prompt = `You are checking an automated follow-up (drip touch #${touchNumber}, ${channel}) from Ryan, a cash home buyer in the Bay Area, before it is queued. Most drafts should pass.

${lead.moment ? `The lead's last message was a "${lead.moment}".` : "The lead has not replied recently."}
PRINCIPLES for this moment:
${principles || "(none written — judge on the questions only)"}

CONVERSATION (oldest → newest)
${history || "(none)"}

THE DRAFT
${message}

QUESTIONS (fail only on a clear yes)
1. If the lead declined or asked for space, does the draft re-pitch, ask whether they are ready to sell, or offer a valuation they did not ask for?
2. Does it reference a message, call, or voicemail from the lead that is not actually theirs in the conversation?
3. Does it contradict something already said, or re-ask a question they answered?
4. Does it assert a figure, date, or personal fact that appears nowhere in the conversation? (A bracketed placeholder is fine.)
5. Does it clearly break a principle above?

Respond in JSON only: { "ok": true | false, "issues": ["short phrase per failed question"] }
Default to ok:true. Do not rewrite the draft.`
  try {
    const res = await getAnthropic().messages.create({
      __tag: "[drip/critic]",
      model: SONNET_MODEL,
      max_tokens: 2048,
      thinking: { type: "disabled" },
      messages: [{ role: "user", content: prompt }],
    })
    const text = res.content.filter((b) => b.type === "text").map((b) => b.text).join("").trim()
    const cleaned = text.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "")
    const start = cleaned.indexOf("{"), end = cleaned.lastIndexOf("}")
    const parsed = JSON.parse(cleaned.slice(start, end + 1))
    const issues = Array.isArray(parsed.issues) ? parsed.issues.filter((x) => typeof x === "string") : []
    // Flags only (2026-11-03) — the rewrite never saw Ryan's notes.
    if (parsed.ok !== false || !issues.length) return { verdict: { ok: true, issues: [], rewritten: false }, message }
    return { verdict: { ok: false, issues, rewritten: false }, message }
  } catch (e) {
    console.warn("[drip] critic failed (draft passed through):", e.message)
    return { verdict: { ok: true, issues: ["critic unavailable"], rewritten: false }, message }
  }
}

// reply_drafts row for a generated / regenerated touch. parentId links an
// edit or regeneration to the row it replaced. Never throws.
async function recordDripDraft(sb, { lead, queueId, channel, message, subject, critic, parentId, model, whyText, writer }) {
  try {
    const { data, error } = await sb.from("reply_drafts").insert({
      surface: "drip",
      lead_id: lead.id,
      drip_queue_id: queueId || null,
      channel: channel === "imessage" ? "sms" : channel,
      moment: lead.moment || null,
      temperature: lead.temperature || null,
      next_action: "drip",
      plan_json: (writer && writer.plan) || { moment: lead.moment || null, campaign: lead.drip_campaign_type || null },
      draft_subject: subject || null,
      draft_body: message,
      model: (writer && writer.model) || model || DRIP_MODEL,
      prompt_version: (writer && writer.promptVersion) || DRIP_PROMPT_VERSION,
      playbook_version: (writer && writer.playbookVersion) || loadPlaybook().version,
      read_text: (writer && writer.read) || null,
      critic_json: critic || null,
      parent_draft_id: parentId || null,
      why_text: whyText || null,
    }).select("id").single()
    if (error) { console.warn("[drip] reply_drafts insert failed:", error.message); return null }
    return data && data.id
  } catch (e) {
    console.warn("[drip] reply_drafts insert threw:", e.message)
    return null
  }
}

// After a real send: stamp the latest reply_drafts row for the queue row as
// sent, was_edited = differs from the last generated draft.
async function markDripDraftSent(sb, queueId, message, subject) {
  if (!queueId) return
  try {
    const { data: rows } = await sb.from("reply_drafts").select("id, draft_body, parent_draft_id, created_at, model")
      .eq("drip_queue_id", queueId).order("created_at", { ascending: true })
    if (!rows || !rows.length) return
    // was_edited = differs from the last draft Ryan was shown (the newest
    // generated row, not his own edit rows), so a rewritten or redrafted
    // touch sent as written counts as untouched.
    const generated = rows.filter((r) => r.model !== "ryan-edit")
    const root = generated.length ? generated[generated.length - 1] : rows[0]
    const latest = rows[rows.length - 1]
    const norm = (t) => (t || "").replace(/\s+/g, " ").trim()
    await sb.from("reply_drafts").update({
      sent_body: message, sent_subject: subject || null, sent_at: new Date().toISOString(),
      was_edited: norm(root.draft_body) !== norm(message),
    }).eq("id", latest.id)
  } catch (e) {
    console.warn("[drip] reply_drafts markSent failed:", e.message)
  }
}

// ─── Opus writer (2026-11-03) ────────────────────────────────────────────────
// Every queued touch is written by Mission Control's coach writer (Opus with
// thinking, the full record, Ryan's playbook) — the same one the card uses —
// via /api/reply/drip-draft. Ryan sent 2 of 73 drafts from the old in-engine
// writer. This engine's per-touch rules (buildSystemPrompt: angle by touch
// number, responsiveness, banned phrases) go along as the touch brief. If the
// route can't be reached, the old writer below is the fallback and the
// reply_drafts row says so (model "<sonnet>:fallback").
const MC_BASE_URL = (process.env.MC_BASE_URL || "https://mission-control-three-chi.vercel.app").trim().replace(/\/$/, "")
// The Prepare button waits 90s on the whole engine run (sidecar execFile).
const OPUS_WRITER_TIMEOUT_MS = 70000

/** Why this touch can't go out on this channel, or null when it can. Runs
 *  before any model call — see the channel guards in processLead. */
function cannotSendOn(channel, lead) {
  // e.g. an email touch but the address was never captured or was cleared.
  if (channel === "email" && !lead.email) return "channel_email_no_address"
  if (channel === "imessage" && !lead.caller_phone) return "channel_imessage_no_phone"
  return null
}

function touchBriefFor(args) {
  return buildSystemPrompt({ ...args, history: "(the full conversation is given separately in this prompt)" })
    .replace(/\n*Output ONLY the message body[^\n]*\s*$/, "")
    // The writer's voice rules are plain ASCII with "Ryan" on its own line.
    .replace("Sign off only with — Ryan.", "Sign off with \"Ryan\" alone on the last line.")
    .trim()
}

async function writeTouchWithOpus(args) {
  const secret = (process.env.REPLY_INTERNAL_SECRET || process.env.MC_PASSWORD || "").trim()
  if (!secret) return { error: "no shared secret in env" }
  try {
    const res = await fetch(`${MC_BASE_URL}/api/reply/drip-draft`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-reply-secret": secret },
      body: JSON.stringify({
        leadId: args.lead.id,
        touchNumber: args.touchNumber,
        campaignType: args.campaign.type,
        channel: args.channel,
        touchBrief: touchBriefFor(args),
      }),
      signal: AbortSignal.timeout(OPUS_WRITER_TIMEOUT_MS),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok || typeof data.body !== "string" || !data.body.trim()) return { error: data.error || `HTTP ${res.status}` }
    return { draft: { ...data, body: data.body.trim() } }
  } catch (e) {
    return { error: e.message }
  }
}

let anthropicClient = null
function getAnthropic() {
  // Background-lane key + one llm_usage row per call (scripts/llm-usage.cjs).
  if (!anthropicClient) anthropicClient = makeAnthropicClient({ tag: "[drip]" })
  return anthropicClient
}

async function generateMessage(args) {
  if (!process.env.ANTHROPIC_API_KEY) {
    console.warn("[drip] ANTHROPIC_API_KEY not set — skipping generation")
    return null
  }
  const systemPrompt = buildSystemPrompt(args)
  try {
    const res = await getAnthropic().messages.create({
      __tag: "[drip/fallback]",
      model: DRIP_MODEL,
      max_tokens: 400,
      thinking: { type: "disabled" },
      system: systemPrompt,
      messages: [{ role: "user", content: `Generate touch #${args.touchNumber} for this lead.` }],
    })
    if (res.stop_reason === "refusal") {
      console.error("[drip] model declined to generate")
      return null
    }
    const text = res.content.filter((b) => b.type === "text").map((b) => b.text).join("").trim()
    if (!text) return null
    return text.replace(/^["'`]+|["'`]+$/g, "").trim()
  } catch (e) {
    console.error("[drip] generation threw:", e.message)
    return null
  }
}

// Special touch 0 for missed calls — fixed copy, no Haiku call.
function missedCallTouch0Body() {
  return "Hey, this is Ryan — I had a missed call from this number. Can I help you?"
}

// ─── senders ────────────────────────────────────────────────────────────────

// Drip texts go out via the Twilio Messaging API through the verified A2P
// 10DLC messaging service, FROM the line the lead contacted (2026-09-22:
// a lead who texted the mailer number on their postcard must not get the
// reply from a different number — mirrors lib/leads.ts sendTwilioSms). If
// that line isn't in the service's sender pool the carriers drop the text
// AFTER Twilio accepts it (error 30034), so membership is checked up front
// (read-only, cached per run) and we fall back to TWILIO_NUMBER.
// Migrated off the Mac-mini sidecar (iMessage) on 2026-05-21. The
// "imessage" channel label is kept everywhere else in this engine (campaign
// cadence defs, the drip_imessage lead_type, the UI timeline) — it now just
// means "the texting channel". Throwing here marks the drip_queue row
// `failed`, which surfaces in the Drips tab's Failed bucket with a Retry.
const A2P_MESSAGING_SERVICE_SID = "MG70a9310fb28d0aa7926e87a5e3941c2b"
let senderPoolCache = null // Set of E.164 numbers registered under the campaign, per run
async function getSenderPool() {
  if (senderPoolCache) return senderPoolCache
  const sid = process.env.TWILIO_ACCOUNT_SID
  const token = process.env.TWILIO_AUTH_TOKEN
  const service = (process.env.TWILIO_MESSAGING_SERVICE_SID || "").trim() || A2P_MESSAGING_SERVICE_SID
  try {
    const res = await fetch(`https://messaging.twilio.com/v1/Services/${service}/PhoneNumbers?PageSize=100`, {
      headers: { Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString("base64")}` },
    })
    if (!res.ok) { console.warn(`[drip] sender-pool lookup HTTP ${res.status}`); return null }
    const json = await res.json()
    senderPoolCache = new Set((json.phone_numbers || []).map(p => p.phone_number).filter(Boolean))
    return senderPoolCache
  } catch (e) {
    console.warn("[drip] sender-pool lookup threw:", e.message)
    return null
  }
}

// Most recent line this lead called/texted (inbound rows carry it in
// twilio_number; "email:<mailbox>" markers are skipped). Null → default line.
async function resolveReplyLine(sb, phone) {
  if (!phone) return null
  const { data } = await sb
    .from("leads")
    .select("twilio_number")
    .eq("caller_phone", phone)
    .not("twilio_number", "is", null)
    .order("created_at", { ascending: false })
    .limit(10)
  for (const row of data || []) {
    const n = String(row.twilio_number || "").trim()
    if (n.startsWith("+")) return n
  }
  return null
}
function normalizeE164(raw) {
  const trimmed = String(raw || "").trim()
  if (trimmed.startsWith("+") && /^\+\d{10,15}$/.test(trimmed)) return trimmed
  const digits = trimmed.replace(/\D/g, "")
  if (digits.length === 10) return `+1${digits}`
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`
  return null
}

// Delivery status of a sent text (Twilio Messages/<sid>). Null on any error.
async function messageStatus(sid) {
  if (!sid) return null
  try {
    const sidAcct = process.env.TWILIO_ACCOUNT_SID
    const auth = Buffer.from(`${sidAcct}:${process.env.TWILIO_AUTH_TOKEN}`).toString("base64")
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sidAcct}/Messages/${sid}.json`, { headers: { Authorization: `Basic ${auth}` } })
    if (!res.ok) return null
    const j = await res.json()
    return { status: j.status, errorCode: j.error_code || null }
  } catch (_) { return null }
}

async function sendSms(phone, message, preferredFrom) {
  const sid = process.env.TWILIO_ACCOUNT_SID
  const token = process.env.TWILIO_AUTH_TOKEN
  const defaultFrom = (process.env.TWILIO_NUMBER || "").trim()
  if (!sid || !token || !defaultFrom) {
    throw new Error("TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_NUMBER must be set")
  }
  const to = normalizeE164(phone)
  if (!to) throw new Error(`invalid phone: ${phone}`)
  const service = (process.env.TWILIO_MESSAGING_SERVICE_SID || "").trim() || A2P_MESSAGING_SERVICE_SID
  const auth = Buffer.from(`${sid}:${token}`).toString("base64")

  const attempt = async (from) => {
    const form = new URLSearchParams({ To: to, Body: message, MessagingServiceSid: service, From: from })
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
      method: "POST",
      headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    })
    const json = await res.json().catch(() => ({}))
    return { ok: res.ok, status: res.status, json }
  }

  let preferred = preferredFrom && preferredFrom !== defaultFrom ? preferredFrom : null
  if (preferred) {
    const pool = await getSenderPool()
    if (!pool || !pool.has(preferred)) {
      console.warn(`[drip] ${preferred} is not in the A2P sender pool${pool ? "" : " (pool unreadable)"} — sending from ${defaultFrom}`)
      preferred = null
    }
  }
  if (preferred) {
    const r = await attempt(preferred)
    if (r.ok) return { sid: r.json.sid || null, status: r.json.status || null, from: preferred }
    const rejectedLine = r.json.code === 21712 || r.json.code === 21606
    if (!rejectedLine) throw new Error(`twilio send ${r.status}: ${(r.json && r.json.message) || "unknown error"}`)
    console.warn(`[drip] ${preferred} rejected (${r.json.code}); sending from ${defaultFrom}`)
  }
  const r = await attempt(defaultFrom)
  if (!r.ok) throw new Error(`twilio send ${r.status}: ${(r.json && r.json.message) || "unknown error"}`)
  return { sid: r.json.sid || null, status: r.json.status || null, from: defaultFrom }
}

function getGmailClient(userEmail) {
  const key = process.env.GOOGLE_SERVICE_ACCOUNT_KEY
  if (!key) throw new Error("GOOGLE_SERVICE_ACCOUNT_KEY not set")
  const credentials = JSON.parse(key)
  const auth = new google.auth.JWT({
    email: credentials.client_email,
    key: credentials.private_key,
    scopes: ["https://www.googleapis.com/auth/gmail.modify"],
    subject: userEmail,
  })
  return google.gmail({ version: "v1", auth })
}

function buildRawEmail({ to, from, subject, body, inReplyTo, references }) {
  // multipart/alternative (plain + HTML) — Gmail hard-wraps plain-only
  // bodies at ~70 chars on delivery (2026-08-21). Same builder as the
  // campaign engine: scripts/email-mime.mjs.
  const extraHeaders = []
  if (inReplyTo) extraHeaders.push(`In-Reply-To: ${inReplyTo}`)
  if (references && references.length > 0) extraHeaders.push(`References: ${references.join(" ")}`)
  else if (inReplyTo) extraHeaders.push(`References: ${inReplyTo}`)
  return Buffer.from(buildEmailMime({ from, to, subject, body, extraHeaders })).toString("base64url")
}

async function sendDripEmail({ lead, body, subject }) {
  if (!lead.email) throw new Error("lead has no email address")
  // Send-from rule:
  //   1. If the lead came in via email (twilio_number = "email:<mailbox>"),
  //      reply from the same mailbox so the Gmail thread stays consistent.
  //   2. Else if source_type === "google_ads", send from info@lrghomes.com —
  //      that's the same address lrghomes-landing/api/submit-lead.js uses
  //      for the touch-0 confirmation email, so the form lead sees one
  //      continuous thread instead of two senders.
  //   3. Else (direct mail without an inbox, e.g. call/sms upgrades), fall
  //      back to DRIP_DEFAULT_MAILBOX or ryan@lrghomes.com.
  const fromMailbox = (() => {
    if (lead.twilio_number && String(lead.twilio_number).startsWith("email:")) {
      return String(lead.twilio_number).slice("email:".length)
    }
    if (lead.source_type === "google_ads" || lead.source_type === "website") {
      return "info@lrghomes.com"
    }
    return process.env.DRIP_DEFAULT_MAILBOX || "ryan@lrghomes.com"
  })()
  const gmail = getGmailClient(fromMailbox)

  let inReplyTo = null
  let referencesChain = []
  if (lead.gmail_thread_id) {
    try {
      const { data: thread } = await gmail.users.threads.get({
        userId: "me",
        id: lead.gmail_thread_id,
        format: "metadata",
        metadataHeaders: ["Message-Id"],
      })
      const msgIds = []
      for (const m of thread.messages || []) {
        const headers = m.payload?.headers || []
        const idHdr = headers.find((h) => (h.name || "").toLowerCase() === "message-id")
        if (idHdr?.value) msgIds.push(idHdr.value.trim())
      }
      if (msgIds.length > 0) {
        inReplyTo = msgIds[msgIds.length - 1]
        referencesChain = msgIds
      }
    } catch (e) {
      console.warn("[drip] thread metadata fetch failed:", e.message)
    }
  }

  const raw = buildRawEmail({
    to: lead.email,
    from: fromMailbox,
    subject,
    body,
    inReplyTo,
    references: referencesChain,
  })
  const requestBody = { raw }
  if (lead.gmail_thread_id) requestBody.threadId = lead.gmail_thread_id
  const { data } = await gmail.users.messages.send({ userId: "me", requestBody })
  return { mailbox: fromMailbox, messageId: data.id || null }
}

// Autopilot emails (people with no phone, Ryan 2026-11-23): a NEW email each
// time — no thread, no In-Reply-To — from the mailbox they first wrote to.
async function sendAutopilotEmail({ to, from, subject, body }) {
  if (!to) throw new Error("no email address")
  const gmail = getGmailClient(from)
  const raw = buildRawEmail({ to, from, subject, body })
  const { data } = await gmail.users.messages.send({ userId: "me", requestBody: { raw } })
  return { mailbox: from, messageId: data.id || null }
}

// ─── telegram ───────────────────────────────────────────────────────────────
//
// The drip engine no longer sends ANY Telegram messages (queue approvals, DNC
// auto-stops, send failures). Per Ryan's request the Telegram channel is
// reserved for live lead activity (new leads / inbound texts / calls) — drip
// status is visible in Mission Control → /leads instead. Drip outcomes are
// still logged to stdout (captured by launchd) for debugging.

// Two exceptions Ryan approved 2026-11-05: autopilot FYIs (a pilot person
// said they sold / aren't interested) and the daily self-check, which only
// speaks up when it finds slop it can't fix by itself.
async function telegram(text) {
  const token = process.env.CAMPAIGN_BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN
  const chat = process.env.TELEGRAM_CHAT_ID
  if (!token || !chat || DRY_RUN) return
  await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chat, text }),
  }).catch((e) => console.warn("[drip] telegram failed:", e.message))
}

// ─── cluster helpers ────────────────────────────────────────────────────────

const CLUSTER_COLS = "id, created_at, lead_type, twilio_number, status, is_dnc, is_junk, recommended_followup_date, followup_reason, drip_campaign_type, caller_phone, email, pending_at, deal_closed_at"

async function fetchCluster(sb, lead) {
  let q = sb.from("leads").select(CLUSTER_COLS).order("created_at", { ascending: true }).limit(500)
  if (lead.caller_phone && lead.caller_phone !== "Anonymous") q = q.eq("caller_phone", lead.caller_phone)
  else if (lead.email) q = q.eq("email", lead.email)
  else q = q.eq("id", lead.id)
  const { data, error } = await q
  if (error) throw new Error(`cluster read failed: ${error.message}`)
  return data || []
}

// Ryan 2026-05-22 + 2026-11-05: dead / DNC / junk on ANY row of a person
// takes the whole person out of outreach — not just the row the engine picked.
// 2026-11-09: so does a signed contract (Pending) or a closed deal — nobody
// gets a "still thinking about selling?" text after they sold to Ryan.
function clusterIsDead(rows) {
  return rows.some((r) => r.is_dnc || r.is_junk || r.pending_at || r.deal_closed_at || DRIP_STOP_STATUSES.has(String(r.status || "").toLowerCase()))
}

function isReplyRow(row) {
  if (isOutboundRow(row)) return false
  const k = classifyInbound(row.lead_type)
  return k === "call" || k === "sms" || k === "email"
}

// ─── waiting-draft sweep (2026-11-05) ───────────────────────────────────────
//
// A drafted drip waits for Ryan's tap. Drafts used to wait forever — the
// oldest was 174 days old, 32 of 55 belonged to dead people, and a reply
// didn't clear the canned text sitting on the card. Each pass now drops a
// waiting draft when:
//   cluster_dead        the person is dead / DNC / junk on any row
//   superseded_by_reply they wrote or called back after it was drafted
//   held_for_followup   a follow-up date is set (that date is the clock)
//   expired_7d          nobody sent it within a week
// The clock restarts from now for the last three, so the next touch is a full
// interval out instead of instantly due.
const DRAFT_MAX_AGE_MS = 7 * 86400000
async function sweepWaitingDrafts(sb) {
  const { data: drafts, error } = await sb
    .from("drip_queue")
    .select("id, lead_id, status, created_at")
    .in("status", ["pending", "approved"])
    .order("created_at", { ascending: true })
    .limit(500)
  if (error) { console.error("[drip] draft sweep query failed:", error.message); return {} }
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(new Date())
  const counts = {}
  for (const d of drafts || []) {
    const { data: lead } = await sb.from("leads").select("id, caller_phone, email").eq("id", d.lead_id).maybeSingle()
    if (!lead) continue
    let rows
    try { rows = await fetchCluster(sb, lead) } catch (e) { console.warn(`[drip] ${e.message}`); continue }
    let reason = null
    if (clusterIsDead(rows)) reason = "cluster_dead"
    else if (rows.some((r) => isReplyRow(r) && r.created_at > d.created_at)) reason = "superseded_by_reply"
    else if (d.status === "pending" && rows.some((r) => r.recommended_followup_date && r.recommended_followup_date >= today && !AUTO_DEFAULT_FOLLOWUP.test(r.followup_reason || ""))) reason = "held_for_followup"
    else if (d.status === "pending" && Date.now() - new Date(d.created_at).getTime() > DRAFT_MAX_AGE_MS) reason = "expired_7d"
    if (!reason) continue
    counts[reason] = (counts[reason] || 0) + 1
    if (DRY_RUN) { console.log(`[drip] DRY-RUN would drop draft ${d.id} (${reason})`); continue }
    await sb.from("drip_queue").update({ status: "skipped", error: reason }).eq("id", d.id)
    if (reason !== "cluster_dead") {
      await sb.from("leads").update({ last_drip_sent_at: new Date().toISOString() }).eq("id", d.lead_id)
    }
  }
  if (Object.keys(counts).length) console.log("[drip] waiting drafts dropped:", counts)
  return counts
}

// ─── daily self-check (2026-11-05) ──────────────────────────────────────────
//
// Once per Pacific day. Fixes the slop it can on its own and Telegrams Ryan
// only about what it can't:
//   fixed   dead people still carrying a drip stamp or a future follow-up date
//   alert   a lead row on one of our own numbers or a Personal relationship
//           (should never happen now that intake skips them), autopilot errors,
//           people who came off autopilot and are on no list (2026-11-13)
const SELFCHECK_STAMP = path.join(require("node:os").homedir(), ".lrg-followups-selfcheck")

// Every row a query matches, 1000 at a time in id order (PostgREST caps a response at 1000).
async function selectAll(build) {
  const out = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await build().order("id").range(from, from + 999)
    if (error) throw new Error(error.message)
    out.push(...(data || []))
    if (!data || data.length < 1000) return out
  }
}

// Names (or phones) of people who were ever on autopilot and are now on no
// list: not dead / DNC / junk, no drip campaign, no follow-up date, not
// tagged done, not under contract or closed.
async function offAutopilotOnNoList(sb) {
  const ever = [
    ...(await selectAll(() => sb.from("leads").select("caller_phone").not("autopilot_since", "is", null))),
    ...(await selectAll(() => sb.from("leads").select("caller_phone").ilike("notes", "%[autopilot #%"))),
  ]
  const phones = [...new Set(ever.map((r) => r.caller_phone).filter((p) => p && /^\+\d{8,}$/.test(p)))]
  const orphans = []
  for (let i = 0; i < phones.length; i += 40) {
    const rows = await selectAll(() => sb.from("leads")
      .select("id, caller_phone, created_at, name, status, is_dnc, is_junk, drip_campaign_type, recommended_followup_date, autopilot_done_at, pending_at, deal_closed_at")
      .in("caller_phone", phones.slice(i, i + 40)))
    const byPhone = new Map()
    for (const r of rows) {
      if (!byPhone.has(r.caller_phone)) byPhone.set(r.caller_phone, [])
      byPhone.get(r.caller_phone).push(r)
    }
    for (const [phone, cluster] of byPhone) {
      if (cluster.some((r) => r.is_dnc || r.is_junk || String(r.status || "").toLowerCase() === "dead")) continue
      if (cluster.some((r) => r.drip_campaign_type || r.recommended_followup_date || r.autopilot_done_at || r.pending_at || r.deal_closed_at)) continue
      const named = cluster.filter((r) => r.name).sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))[0]
      orphans.push(named ? named.name : phone)
    }
  }
  return orphans
}
async function dailySelfCheck(sb, autopilotStats) {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(new Date())
  try { if (fs.readFileSync(SELFCHECK_STAMP, "utf8").trim() === today) return } catch (_) {}
  const problems = []
  let fixed = 0

  // Dead people still on a drip / holding a follow-up date.
  const { data: dead } = await sb.from("leads").select("caller_phone, email").or("status.eq.dead,is_dnc.eq.true,is_junk.eq.true").limit(5000)
  const deadPhones = new Set((dead || []).map((r) => r.caller_phone).filter((p) => p && p !== "Anonymous"))
  const { data: live } = await sb
    .from("leads")
    .select("id, caller_phone")
    .or(`drip_campaign_type.not.is.null,recommended_followup_date.gte.${today}`)
    .limit(5000)
  // Same rule as the 11-05 cleanup: only when nothing happened after the dead
  // mark. Someone who was marked dead and then came back is Ryan's call.
  const candidates = (live || []).filter((r) => r.caller_phone && deadPhones.has(r.caller_phone))
  const deadLive = []
  const verdict = new Map()
  for (const r of candidates) {
    if (!verdict.has(r.caller_phone)) {
      const { data: rows } = await sb.from("leads").select("created_at, lead_type, status, status_set_at, is_dnc, is_junk").eq("caller_phone", r.caller_phone)
      const deadRows = (rows || []).filter((x) => x.is_dnc || x.is_junk || String(x.status || "").toLowerCase() === "dead")
      const deadAt = Math.max(...deadRows.map((x) => new Date(x.status_set_at || x.created_at).getTime()))
      const after = (rows || []).some((x) => new Date(x.created_at).getTime() > deadAt && !String(x.lead_type || "").startsWith("drip_"))
      verdict.set(r.caller_phone, !after)
    }
    if (verdict.get(r.caller_phone)) deadLive.push(r)
  }
  if (deadLive.length && !DRY_RUN) {
    const { error } = await sb.from("leads")
      .update({ drip_campaign_type: null, recommended_followup_date: null, followup_reason: null })
      .in("id", deadLive.map((r) => r.id))
    if (error) problems.push(`couldn't clear ${deadLive.length} dead row(s): ${error.message}`)
    else fixed += deadLive.length
  }

  // Lead rows on numbers that should never be leads.
  // Ryan's old personal Google Voice line (mirrors lib/leads.ts RYAN_PERSONAL_NUMBERS) + extras.
  const own = ["+16506918079", ...(process.env.NEVER_A_LEAD_NUMBERS || "").split(",").map((s) => s.trim()).filter(Boolean)]
  const { data: personal } = await sb.from("relationships").select("phone, name").eq("category", "Personal").not("phone", "is", null).limit(2000)
  const never = new Map([...own.map((p) => [p, "our own number"]), ...(personal || []).map((r) => [r.phone, `${r.name} (Personal)`])])
  const since = new Date(Date.now() - 2 * 86400000).toISOString()
  const { data: fresh } = await sb.from("leads").select("caller_phone").gte("created_at", since).not("caller_phone", "is", null).limit(2000)
  const bad = [...new Set((fresh || []).map((r) => r.caller_phone).filter((p) => never.has(p)))]
  if (bad.length) problems.push(`lead rows created for numbers that aren't leads: ${bad.map((p) => never.get(p)).join(", ")}`)

  // Nobody lands nowhere (2026-11-13): someone who was ever on autopilot and
  // is now on no drip, no follow-up date, not tagged done and not dead / in a
  // deal has fallen off every list. Read-only — Ryan decides where they go.
  try {
    const orphans = await offAutopilotOnNoList(sb)
    if (orphans.length) problems.push(`${orphans.length} ${orphans.length === 1 ? "person came" : "people came"} off autopilot and ${orphans.length === 1 ? "is" : "are"} on no list: ${orphans.slice(0, 10).join(", ")}${orphans.length > 10 ? ", …" : ""}`)
  } catch (e) {
    problems.push(`couldn't check who came off autopilot: ${e.message}`)
  }

  if (autopilotStats && autopilotStats.error) problems.push(`autopilot hit ${autopilotStats.error} error(s) — see /tmp/lrg-drip-engine-err.log`)

  console.log(`[selfcheck] fixed ${fixed} dead row(s); ${problems.length} problem(s)`)
  if (problems.length) await telegram(`Follow Ups self-check found something it couldn't fix:\n• ${problems.join("\n• ")}`)
  if (!DRY_RUN) fs.writeFileSync(SELFCHECK_STAMP, today)
}

// ─── main passes ────────────────────────────────────────────────────────────

async function drainApprovedQueue(sb) {
  const nowIso = new Date().toISOString()
  const { data: approved, error } = await sb
    .from("drip_queue")
    .select("*")
    .eq("status", "approved")
    // Respect a snooze on an approved row. Without this, snoozing an
    // already-approved drip hid it from the UI but the engine still sent
    // it on the next pass — Snooze looked like a no-op.
    .or(`snoozed_until.is.null,snoozed_until.lte.${nowIso}`)
    .order("created_at", { ascending: true })
    .limit(50)
  if (error) {
    console.error("[drip] drain query failed:", error.message)
    return
  }
  if (!approved || approved.length === 0) return
  console.log(`[drip] draining ${approved.length} approved queue row(s)`)
  for (const q of approved) {
    if (DRY_RUN) {
      console.log(`[drip] DRY-RUN would send queue ${q.id} → lead ${q.lead_id} (${q.channel})`)
      continue
    }
    const { data: lead, error: leadErr } = await sb
      .from("leads")
      .select("*")
      .eq("id", q.lead_id)
      .maybeSingle()
    if (leadErr || !lead) {
      console.warn(`[drip] queue ${q.id}: lead fetch failed`)
      await sb.from("drip_queue").update({ status: "failed", error: "lead_not_found" }).eq("id", q.id)
      continue
    }
    // Re-check the lead's flags at SEND time — a row approved hours ago may
    // since have been DNC'd, junked, or marked dead. haltOutreachForCluster
    // sweeps pending/approved rows when a flag flips, but that sweep is
    // best-effort; this is the durable backstop so an approved drip never
    // fires to a lead who opted out after approval.
    const contactDnc = !lead.is_dnc && (await contactIsDnc(sb, lead, q.channel === "email" ? "email" : "sms"))
    if (lead.is_dnc || contactDnc || lead.is_junk || DRIP_STOP_STATUSES.has(lead.status)) {
      const reason = lead.is_dnc || contactDnc ? "lead_dnc" : lead.is_junk ? "lead_junk" : `lead_${lead.status}`
      console.log(`[drip] queue ${q.id}: lead now ${reason} — skipping send`)
      await sb.from("drip_queue").update({ status: "skipped", error: `superseded:${reason}` }).eq("id", q.id)
      continue
    }
    try {
      await sendDripTouch({ lead, channel: q.channel, message: q.message, subject: q.subject, sb, queueRow: q })
      const sentAt = new Date().toISOString()
      await sb.from("drip_queue").update({ status: "sent", sent_at: sentAt }).eq("id", q.id)
      await markDripDraftSent(sb, q.id, q.message, q.subject)
      // Cadence clock: bump `last_drip_sent_at` to the ACTUAL send timestamp.
      // This is what guards the next-touch delay — without this update the
      // engine would still be using the stale queue-time stamp (or worse,
      // nothing at all, leading to "touch N+1 due immediately" loops).
      await sb.from("leads").update({ last_drip_sent_at: sentAt }).eq("id", q.lead_id)
      console.log(`[drip] sent queue ${q.id} → ${q.channel} → ${lead.id}`)
    } catch (e) {
      console.error(`[drip] queue ${q.id} send failed:`, e.message)
      await sb.from("drip_queue").update({ status: "failed", error: e.message }).eq("id", q.id)
    }
  }
}

// Send + log a drip touch. Used both by drainApprovedQueue (after Ryan
// approves) and by directSend (auto-send mode bypassing the queue).
async function sendDripTouch({ lead, channel, message, subject, sb, queueRow }) {
  // Never send a bracketed blank ([FIRST NAME], [OFFER PRICE]) — same
  // pattern as lib/reply-client PLACEHOLDER_RE. The row fails with the reason.
  const blank = `${subject || ""} ${message || ""}`.match(/\[[A-Z][A-Z ]+\]/)
  if (blank) throw new Error(`draft still has ${blank[0]} — edit it before sending`)
  if (channel === "imessage") {
    if (!lead.caller_phone) throw new Error("no phone")
    const preferredFrom = await resolveReplyLine(sb, lead.caller_phone).catch(() => null)
    const sent = await sendSms(lead.caller_phone, message, preferredFrom)
    console.log(`[drip] text → ${lead.caller_phone} from ${sent.from}`)
  } else if (channel === "email") {
    const subj = subject || dripEmailSubject(lead)
    await sendDripEmail({ lead, body: message, subject: subj })
  } else {
    throw new Error(`unknown channel ${channel}`)
  }

  // Log a row in the leads table marked as a drip-sent event.
  const dripLeadType = channel === "imessage" ? "drip_imessage" : "drip_email"
  const { error: insErr } = await sb.from("leads").insert({
    source: lead.source,
    source_type: lead.source_type,
    twilio_number: null, // outbound
    caller_phone: lead.caller_phone,
    lead_type: dripLeadType,
    message,
    status: lead.status, // do NOT change status from a drip
    name: lead.name,
    email: lead.email,
    property_address: lead.property_address,
    gmail_thread_id: channel === "email" ? lead.gmail_thread_id : null,
  })
  if (insErr) console.warn(`[drip] event row insert failed for lead ${lead.id}:`, insErr.message)
}

function dripEmailSubject(lead) {
  // Reply path: stay on the existing thread's subject if we know it.
  const original = (lead.message || "").split(/\r?\n/, 1)[0].trim()
  if (original) {
    return /^re:\s/i.test(original) ? original : `Re: ${original}`
  }
  if (lead.property_address) return `Quick follow-up about ${lead.property_address}`
  return "Quick follow-up"
}

// Fetch all leads currently eligible for drip processing.
async function fetchEligibleLeads(sb) {
  let q = sb
    .from("leads")
    .select("*")
    .not("drip_campaign_type", "is", null)
    // Autopilot people run on their own fixed-text pass (scripts/autopilot.js).
    .neq("drip_campaign_type", "autopilot")
    .not("status", "in", `(${[...DRIP_STOP_STATUSES].join(",")})`)
    // Phase 7C flag gates. `eq("is_dnc", false)` also includes NULL rows in
    // PostgREST (NULL ≠ false → filtered out), so the migration's DEFAULT
    // false on these columns is what keeps legacy rows in scope.
    .eq("is_dnc", false)
    .eq("is_junk", false)
    // Personal-cell leads are handled manually from Ryan's phone — the engine
    // never auto-sends to them (same NULL-vs-false semantics as is_dnc above).
    .eq("use_personal_cell", false)
    .order("last_drip_sent_at", { ascending: true })
    .limit(500)
  if (LEAD_FILTER_ID) q = q.eq("id", LEAD_FILTER_ID)
  const { data, error } = await q
  if (error) {
    console.error("[drip] eligible-lead query failed:", error.message)
    return []
  }
  // Cluster dedupe: when a cluster (same phone OR email OR gmail thread)
  // has multiple stamped rows, the engine MUST pick exactly one driver or
  // it'll queue parallel touches per row (the Brian Bernasconi pattern).
  // Mirror lib/leads.ts `dedupeClusterStamps` winner-selection rules:
  // engine-touched > highest touch_number > most-recent last_drip_sent_at >
  // most-recent created_at. Losers are skipped (not un-stamped — the
  // backfill script does the durable cleanup; this is just defense in
  // depth so a transient race or future regression can't put us back into
  // the duplicate-queue hole).
  // A letter-scan card with no call / text / form from them never gets a
  // drip touch, whatever stamp it carries (scripts/scan-only.js).
  return dedupeByCluster(await dropScanOnly(sb, data || [], "[drip]"))
}

// MIRROR OF lib/leads.ts `clusterKeyOrId` — keep in sync. Engine runs as
// plain node (no TS toolchain on Mac mini) so it can't import. If the
// rule changes, update BOTH places.
function clusterKey(lead) {
  if (lead.caller_phone && lead.caller_phone !== "Anonymous") return `phone:${lead.caller_phone}`
  if (lead.gmail_thread_id) return `thread:${lead.gmail_thread_id}`
  if (lead.email) return `email:${(lead.email || "").toLowerCase()}`
  return `id:${lead.id}`
}

// Mirrors pickClusterWinner in lib/leads.ts — keep in sync. Two-stage
// pick so a user-applied campaign change wins over a sibling row with
// higher touch progress on the old campaign.
function pickClusterWinner(rows) {
  if (rows.length === 1) return rows[0]
  const byCampaign = new Map()
  for (const r of rows) {
    const k = r.drip_campaign_type || "__null__"
    if (!byCampaign.has(k)) byCampaign.set(k, [])
    byCampaign.get(k).push(r)
  }
  let winningCampaign = null
  let bestActionTs = -Infinity
  byCampaign.forEach((crows, campaign) => {
    const maxTs = Math.max(...crows.map(r =>
      r.last_drip_sent_at ? new Date(r.last_drip_sent_at).getTime() : new Date(r.created_at).getTime()
    ))
    if (maxTs > bestActionTs) { bestActionTs = maxTs; winningCampaign = campaign }
  })
  const pool = byCampaign.get(winningCampaign)
  return pool.slice().sort((a, b) => {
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

function dedupeByCluster(leads) {
  const byCluster = new Map()
  for (const lead of leads) {
    const key = clusterKey(lead)
    if (!byCluster.has(key)) byCluster.set(key, [])
    byCluster.get(key).push(lead)
  }
  const winners = []
  let dropped = 0
  byCluster.forEach((rows) => {
    const w = pickClusterWinner(rows)
    winners.push(w)
    dropped += rows.length - 1
  })
  if (dropped > 0) console.log(`[drip] cluster dedupe dropped ${dropped} duplicate-stamp row(s) — see scripts/backfill-dedupe-cluster-stamps for the durable fix`)
  return winners
}

// Future recommended_followup_date anywhere in the lead's cluster.
// Returns YYYY-MM-DD or null. Ryan 2026-11-05: once the AI (or Ryan) has set
// a follow-up date, that date is the only clock — no drip fires before it.
// (Was a 14-day window: a call that ended in "check back in 6 months" still
// got a drip text 3 days later, and a seller who said "shelf it till
// January" had a nurture text due Nov 29.) The date may live on any cluster sibling.
// System-stamped dates (cold no-signal default, Long-term nurture button)
// don't hold — mirrors lib/next-touch.ts AUTO_DEFAULT_FOLLOWUP.
const AUTO_DEFAULT_FOLLOWUP = /^(Called but left no message|Long-term nurture — re-engage)/
async function getClusterUpcomingFollowup(sb, lead) {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(new Date())
  let q = sb
    .from("leads")
    .select("recommended_followup_date, followup_reason")
    .gte("recommended_followup_date", today)
    .order("recommended_followup_date", { ascending: true })
    .limit(20)
  if (lead.caller_phone && lead.caller_phone !== "Anonymous") {
    q = q.eq("caller_phone", lead.caller_phone)
  } else if (lead.gmail_thread_id) {
    q = q.eq("gmail_thread_id", lead.gmail_thread_id)
  } else if (lead.email) {
    q = q.eq("email", lead.email)
  } else {
    return lead.recommended_followup_date && lead.recommended_followup_date >= today && !AUTO_DEFAULT_FOLLOWUP.test(lead.followup_reason || "")
      ? lead.recommended_followup_date
      : null
  }
  const { data, error } = await q
  if (error) {
    console.warn(`[drip] follow-up lookup failed for ${lead.id}:`, error.message)
    return null
  }
  const real = (data || []).find((r) => !AUTO_DEFAULT_FOLLOWUP.test(r.followup_reason || ""))
  return real?.recommended_followup_date ?? null
}

// An appointment today or later, on any row of the person (2026-11-05).
// A "just checking in" text the day before Ryan sits down with a seller is
// worse than awkward. appointment_at is a date at noon UTC.
async function getClusterUpcomingAppointment(sb, lead) {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(new Date())
  let q = sb
    .from("leads")
    .select("appointment_at")
    .gte("appointment_at", `${today}T00:00:00Z`)
    .order("appointment_at", { ascending: true })
    .limit(1)
  if (lead.caller_phone && lead.caller_phone !== "Anonymous") {
    q = q.eq("caller_phone", lead.caller_phone)
  } else if (lead.gmail_thread_id) {
    q = q.eq("gmail_thread_id", lead.gmail_thread_id)
  } else if (lead.email) {
    q = q.eq("email", lead.email)
  } else {
    return lead.appointment_at && lead.appointment_at.slice(0, 10) >= today ? lead.appointment_at.slice(0, 10) : null
  }
  const { data, error } = await q
  if (error) {
    console.warn(`[drip] appointment lookup failed for ${lead.id}:`, error.message)
    return null
  }
  return data?.[0]?.appointment_at ? String(data[0].appointment_at).slice(0, 10) : null
}

// Has this lead got a queued (pending) drip already? If yes we don't queue
// another touch — the previous one is awaiting Ryan's approval.
async function hasPendingQueueRow(sb, leadId) {
  const { data, error } = await sb
    .from("drip_queue")
    .select("id")
    .eq("lead_id", leadId)
    .in("status", ["pending", "approved"])
    .limit(1)
  if (error) return false
  return (data || []).length > 0
}

// Returns true if this lead has had any real (non-drip) interaction.
// Drip rows have lead_type prefixed with "drip_". Anything else means
// we've already engaged — "I missed your call" is the wrong opener.
async function hasPriorNonDripEvent(sb, lead) {
  let q = sb.from("leads").select("id, lead_type").limit(50)
  if (lead.caller_phone)    q = q.eq("caller_phone", lead.caller_phone)
  else if (lead.email)      q = q.eq("email", lead.email)
  else                      q = q.eq("id", lead.id)
  const { data, error } = await q
  if (error) {
    console.warn(`[drip] prior-contact query failed for ${lead.id}:`, error.message)
    return false
  }
  for (const row of data || []) {
    // The lead's own intake row is not "prior" contact — it IS the missed
    // call. Without this skip, every direct_mail_call lead's own "call"
    // intake row counted as prior activity and suppressed touch #0.
    if (row.id === lead.id) continue
    if (!row.lead_type) continue
    if (row.lead_type.startsWith("drip_")) continue
    // Seed row for a true missed call is fine — let that through.
    if (row.lead_type === "missed_call") continue
    return true
  }
  return false
}

// Apply the campaign-upgrade rule: when a phone arrives on an email-only
// lead, switch its drip_campaign_type so the next touch can use iMessage.
async function maybeUpgradeCampaign(sb, lead) {
  if (!lead.caller_phone) return lead
  if (lead.drip_campaign_type === "google_ads_email_only") {
    await sb.from("leads").update({ drip_campaign_type: "google_ads_form" }).eq("id", lead.id)
    return { ...lead, drip_campaign_type: "google_ads_form" }
  }
  // direct_mail_email stays as direct_mail_email but channel parity flips
  // when phone is present (handled by effectiveChannel). No DB update.
  return lead
}

// Do-not-contact across the whole contact, not just this row: any lead row
// with the phone/email flagged DNC, or the phone/email on the master
// suppression list (2026-11-03 opt-out audit — a STOP on a sibling row used
// to leave the drip-driving row eligible). Fails safe: a lookup error = DNC.
async function contactIsDnc(sb, lead, channel) {
  try {
    const ten = String(lead.caller_phone || "").replace(/\D/g, "").slice(-10)
    const email = String(lead.email || "").trim().toLowerCase()
    const ors = []
    if (ten.length === 10) ors.push(`caller_phone.eq.+1${ten}`, `caller_phone.eq.${ten}`)
    if (email.includes("@")) ors.push(`email.ilike.${email}`)
    if (ors.length) {
      const { data, error } = await sb.from("leads").select("id").or(ors.join(",")).eq("is_dnc", true).limit(1)
      if (error) throw new Error(error.message)
      if (data && data.length) return true
    }
    const sOrs = []
    if (ten.length === 10) sOrs.push(`phone.eq.${ten}`)
    if (email.includes("@")) sOrs.push(`email.eq.${email}`)
    if (!sOrs.length) return false
    const chans = channel === "email" ? ["email", "all"] : ["sms", "all"]
    const { data: sup, error: supErr } = await sb.from("suppression").select("id").or(sOrs.join(",")).in("channel", chans).limit(1)
    if (supErr) throw new Error(supErr.message)
    return !!(sup && sup.length)
  } catch (e) {
    console.warn(`[drip] DNC lookup failed for ${lead.id} — treating as DNC:`, e instanceof Error ? e.message : String(e))
    return true
  }
}

async function processLead(sb, lead) {
  // Stop conditions baked into the SQL filter, but re-check defensively.
  if (DRIP_STOP_STATUSES.has(lead.status)) return { skipped: "stop_status" }
  if (clusterIsDead(await fetchCluster(sb, lead))) return { skipped: "cluster_dead" }
  if (await contactIsDnc(sb, lead, "any")) return { skipped: "contact_dnc" }
  if (await hasPendingQueueRow(sb, lead.id)) return { skipped: "pending_queued" }

  lead = await maybeUpgradeCampaign(sb, lead)
  const campaign = DRIP_CAMPAIGNS[lead.drip_campaign_type]
  if (!campaign) return { skipped: "unknown_campaign" }

  // Direct mail call: special touch 0 (15-min missed-call message) only when
  // recording_url is null AND drip_touch_number is NULL (truly fresh).
  // NULL check is critical: once touch #0 fires we write drip_touch_number=0,
  // and 0 must NOT be treated as "fresh" on the next pass — that was the loop bug.
  // A Jackie call has a recording but counts as missed when she didn't get
  // the intake (lib/jackie.ts reviewJackieCall → jackie_call.intake_complete;
  // Ryan 2026-10-25: missed-call text only if she didn't finish). Until the
  // review lands, intake_complete is undefined → not missed yet; the next
  // pass decides. An owner who talked with her and said they aren't selling
  // (jackie_call.not_selling, 2026-11-05) wasn't missed either.
  const jackieIncomplete = !!lead.jackie_call
    && lead.jackie_call.intake_complete === false
    && lead.jackie_call.not_selling !== true
  let isMissedCall = campaign.type === "direct_mail_call"
    && lead.drip_touch_number == null
    && (!lead.recording_url || jackieIncomplete)

  // If we'd send touch #0, confirm there's no prior real contact first.
  if (isMissedCall) {
    const hasPriorContact = await hasPriorNonDripEvent(sb, lead)
    if (hasPriorContact) {
      console.log(`[drip] lead ${lead.id} has prior non-drip activity — skipping touch #0`)
      isMissedCall = false
    }
  }

  let nextTouch
  if (isMissedCall) {
    const ageMs = Date.now() - new Date(lead.created_at).getTime()
    if (ageMs < 15 * 60 * 1000) return { skipped: "missed_call_buffer" }
    nextTouch = campaign.touches.find((t) => t.touchNumber === 0)
  } else {
    const startedFrom = lead.drip_touch_number ?? -1
    const baseTouch = startedFrom < 0 ? 0 : startedFrom
    nextTouch = campaign.touches.find((t) => t.touchNumber > baseTouch)
  }

  if (!nextTouch) {
    // Website follow-up ran its four touches → the slow long-term nurture
    // (60d / 120d / …), clock starting now. Same stamp as the card's
    // long-term-nurture action, minus its 6-month call reminder.
    if (WEBSITE_FOLLOWUP_TYPES.has(campaign.type) && !DRY_RUN) {
      const { error } = await sb
        .from("leads")
        .update({ drip_campaign_type: "long_term_nurture", drip_touch_number: 0, last_drip_sent_at: new Date().toISOString() })
        .eq("id", lead.id)
      if (error) console.error(`[drip] nurture hand-off failed for ${lead.id}:`, error.message)
      else console.log(`[drip] lead ${lead.id} finished website_followup → long_term_nurture`)
      return { skipped: "handed_off_to_nurture" }
    }
    return { skipped: "no_more_touches" }
  }

  // Enforce the entry delay for the very first touch.
  const sinceLast = lead.last_drip_sent_at
    ? Date.now() - new Date(lead.last_drip_sent_at).getTime()
    : Infinity
  const requiredMs = nextTouch.delayHours * 3600 * 1000
  // Voicemail leads need entryDelayHours before touch 1 fires.
  const entryHoldMs = (lead.drip_touch_number == null || (lead.drip_touch_number ?? 0) === 0)
    && !isMissedCall
    && nextTouch.touchNumber === 1
    ? Math.max(requiredMs, campaign.entryDelayHours * 3600 * 1000)
    : requiredMs

  // 14-day floor for leads who've genuinely replied (engaged / gone_quiet).
  // Cold cadence is too aggressive once a real conversation has started.
  // never_responded + first_contact stay on the cold schedule; LTN already
  // uses 60-180d intervals so the floor doesn't apply.
  const responsiveness = await extractResponsivenessSignals(lead, sb)
  const ENGAGED_MIN_DELAY_MS = 14 * 24 * 3600 * 1000
  const effectiveHoldMs = (
    lead.drip_campaign_type !== "long_term_nurture" &&
    (responsiveness.state === "engaged" || responsiveness.state === "gone_quiet")
  )
    ? Math.max(entryHoldMs, ENGAGED_MIN_DELAY_MS)
    : entryHoldMs
  if (sinceLast < effectiveHoldMs && !MANUAL_NOW) {
    return { skipped: `not_due (need ${(effectiveHoldMs - sinceLast) / 3600000 | 0}h more)` }
  }

  // HOLD if Ryan has a scheduled call follow-up coming up — firing a drip
  // text right before the call is awkward. The follow-up date may live on
  // any cluster sibling, not necessarily this row. A manual Prepare click
  // overrides this: Ryan is the one with the follow-up scheduled.
  // The 15-minute missed-call text (touch 0) is never held — it answers the
  // call they just made; the follow-up date governs everything after it.
  const upcomingFollowup = MANUAL_NOW || (isMissedCall && nextTouch.touchNumber === 0) ? null : await getClusterUpcomingFollowup(sb, lead)
  if (upcomingFollowup) {
    return { skipped: `upcoming_call_followup:${upcomingFollowup}` }
  }

  // HOLD while an appointment with this person is still ahead (same manual
  // override as above).
  const upcomingAppointment = MANUAL_NOW ? null : await getClusterUpcomingAppointment(sb, lead)
  if (upcomingAppointment) {
    return { skipped: `upcoming_appointment:${upcomingAppointment}` }
  }

  // HOLD if there's been activity in the conversation since last touch.
  // A manual Prepare click overrides this too — the draft is generated FROM
  // the conversation history and stays approval-gated, and skipping the
  // branch avoids its clock reset (which silently pushed the lead's next
  // touch out and made them vanish from the Follow Ups worklist).
  if (!MANUAL_NOW) {
    const activity = await hasActiveConversation(lead, sb)
    if (activity.hold) {
      // Reset clock so subsequent touches give the human conversation space.
      await sb.from("leads").update({ last_drip_sent_at: new Date().toISOString() }).eq("id", lead.id)
      return { skipped: `hold:${activity.reason}` }
    }
  }

  const history = await buildConversationHistory(lead, sb)
  const hardStop = detectHardStop(history)
  if (hardStop) {
    console.log(`[drip] HARD STOP lead ${lead.id}: matched "${hardStop}" — flagging DNC + dead`)
    // Phase 7C: hard-stop trigger now sets the is_dnc flag (which halts every
    // outreach channel) and bumps the lifecycle to "dead". The auto-DNC also
    // tries to drop a row on dnc_list so the lead's address is suppressed for
    // future mailings; we pull whatever address fields are populated.
    const { error: flagErr } = await sb.from("leads").update({ status: "dead", is_dnc: true }).eq("id", lead.id)
    if (flagErr) console.error(`[drip] DNC flag failed for ${lead.id}:`, flagErr.message)
    // One dnc_list row per lead — 11-01 → 11-03 a failing flag re-ran this
    // every hour and stacked 159 duplicate rows.
    const { data: existingDnc } = await sb.from("dnc_list").select("id").eq("source_lead_id", lead.id).limit(1)
    if (!existingDnc || existingDnc.length === 0) {
      const { error: dncErr } = await sb.from("dnc_list").insert({
        site_address: lead.property_address || null,
        owner_name: lead.name || null,
        source_lead_id: lead.id,
        reason: "requested",
        added_by: "system",
      })
      if (dncErr) console.warn(`[drip] dnc_list insert failed:`, dncErr.message)
    }
    return { skipped: "hard_stop" }
  }
  const softReasons = detectSoftSignals(lead, history)
  const clarify = softReasons.length > 0

  // Phase 7C: bad-number rerouting. If the chosen channel is iMessage but
  // the lead is flagged is_bad_number, walk forward to the first email
  // touch in the campaign. If the campaign has no email touches left,
  // halt — there's nothing we can send.
  let activeTouch = nextTouch
  let activeChannel = effectiveChannel(campaign, activeTouch.touchNumber, !!lead.caller_phone)
  if (lead.is_bad_number && activeChannel === "imessage") {
    const emailTouch = campaign.touches.find(
      (t) => t.touchNumber > activeTouch.touchNumber && t.channel === "email"
    )
    if (!emailTouch) {
      return { skipped: "bad_number_no_email_remaining" }
    }
    activeTouch = emailTouch
    activeChannel = "email"
    console.log(`[drip] is_bad_number=true on ${lead.id} — skipping to email touch #${activeTouch.touchNumber}`)
  }

  // Channel guards BEFORE the writer (2026-11-07 API cost audit). These used
  // to run after the message was written, so a lead with no email on an
  // email touch got a full Opus draft every hourly pass, thrown away each
  // time (~72 a day across 3 leads, invisible because nothing is recorded
  // for a skipped touch). Cheap checks first, model last.
  const cannotSend = cannotSendOn(activeChannel, lead)
  if (cannotSend) return { skipped: cannotSend }

  // Special-case missed-call touch 0 — fixed copy, no model call.
  let messageBody
  let critic = null
  let writer = null
  let fallbackModel = null
  if (isMissedCall && activeTouch.touchNumber === 0) {
    messageBody = missedCallTouch0Body()
  } else {
    const daysSinceCreated = Math.floor((Date.now() - new Date(lead.created_at).getTime()) / 86400000)
    const genArgs = {
      lead,
      campaign,
      touchNumber: activeTouch.touchNumber,
      channel: activeChannel,
      history,
      clarify,
      daysSinceCreated,
      responsiveness,
    }
    const opus = await writeTouchWithOpus(genArgs)
    if (opus.draft) {
      writer = opus.draft
      messageBody = writer.body
      critic = writer.critic || null
    } else {
      console.warn(`[drip] Opus writer unavailable for ${lead.id} (${opus.error}) — falling back to the engine's own writer`)
      messageBody = await generateMessage(genArgs)
      if (messageBody) {
        const checked = await critiqueTouch({ lead, message: messageBody, channel: activeChannel, touchNumber: activeTouch.touchNumber, history })
        critic = { ...checked.verdict, issues: [...checked.verdict.issues, `fallback writer (${String(opus.error).slice(0, 80)})`] }
        fallbackModel = `${DRIP_MODEL}:fallback`
      }
    }
  }
  if (!messageBody) return { skipped: "generation_failed" }
  if (critic && !critic.ok) console.log(`[drip] critic flagged touch for ${lead.id}: ${critic.issues.join("; ")}`)

  const channel = activeChannel

  const subject = channel === "email" ? dripEmailSubject(lead) : null

  if (DRY_RUN) {
    console.log(`[drip] DRY-RUN lead ${lead.id} touch #${activeTouch.touchNumber} (${channel}) via ${writer ? "opus writer" : fallbackModel || "fixed copy"}:\n${messageBody}\n${writer && writer.read ? `read: ${writer.read}\n` : ""}`)
    return { processed: true, dryRun: true }
  }

  // Advance `drip_touch_number` immediately so the next engine pass knows
  // which touch is "in flight" and `hasPendingQueueRow` keeps the queue
  // monogamous — but DO NOT touch `last_drip_sent_at` here. That field
  // is the cadence clock: it has to reflect the actual send timestamp,
  // not the queue timestamp. Setting it at queue-time caused drips that
  // sat in the approval queue for days to falsely "age" the lead — the
  // moment Ryan clicked Send, the engine saw `last_drip_sent_at` as days
  // old, decided the next-touch cadence had already elapsed, and queued
  // touch #N+1 instantly. The actual send-time update now lives in
  // `drainApprovedQueue` (queued path) and the AUTO_SEND branch below.
  await sb
    .from("leads")
    .update({ drip_touch_number: activeTouch.touchNumber })
    .eq("id", lead.id)

  if (AUTO_SEND) {
    try {
      await sendDripTouch({ lead, channel, message: messageBody, subject, sb })
      // Auto-send fires immediately — record the actual send time so the
      // cadence clock starts here, not at the (theoretical) queue time.
      await sb.from("leads").update({ last_drip_sent_at: new Date().toISOString() }).eq("id", lead.id)
      console.log(`[drip] AUTO-SENT lead ${lead.id} touch #${activeTouch.touchNumber} (${channel})`)
      return { processed: true, autoSent: true }
    } catch (e) {
      console.error(`[drip] auto-send failed for ${lead.id}:`, e.message)
      return { error: e.message }
    }
  }

  // Queue + Telegram approval gate.
  const { data: queued, error: qErr } = await sb
    .from("drip_queue")
    .insert({
      lead_id: lead.id,
      touch_number: activeTouch.touchNumber,
      campaign_type: campaign.type,
      channel,
      message: messageBody,
      subject: subject || null,
      status: "pending",
    })
    .select("id")
    .single()
  if (qErr) {
    console.error(`[drip] queue insert failed for ${lead.id}:`, qErr.message)
    return { error: qErr.message }
  }

  console.log(`[drip] QUEUED lead ${lead.id} touch #${activeTouch.touchNumber} (${channel}) queue=${queued.id}`)
  await recordDripDraft(sb, { lead, queueId: queued.id, channel, message: messageBody, subject, critic, writer, model: fallbackModel })
  return { processed: true, queued: queued.id }
}

async function main() {
  const startedAt = Date.now()
  console.log(`[drip] === pass start ${new Date().toISOString()} ===`)
  console.log(`[drip] mode=${AUTO_SEND ? "AUTO-SEND" : "APPROVAL-GATE"}${DRY_RUN ? " (DRY-RUN)" : ""}`)

  const sb = getSupabase()

  if (!LEAD_FILTER_ID) await sweepWaitingDrafts(sb)
  if (!DRY_RUN) {
    await drainApprovedQueue(sb)
  }

  const leads = await fetchEligibleLeads(sb)
  console.log(`[drip] ${leads.length} eligible lead(s)`)

  let processed = 0
  let skipped = 0
  let errored = 0
  const skipReasons = {}
  let lastResult = null
  for (const lead of leads) {
    try {
      const result = await processLead(sb, lead)
      lastResult = result
      if (result.error) {
        errored++
      } else if (result.processed) {
        processed++
      } else if (result.skipped) {
        skipped++
        skipReasons[result.skipped] = (skipReasons[result.skipped] || 0) + 1
      }
    } catch (e) {
      errored++
      lastResult = { error: e.message }
      console.error(`[drip] lead ${lead.id} threw:`, e.message)
    }
  }

  const elapsed = Math.round((Date.now() - startedAt) / 1000)
  console.log(`[drip] === pass done in ${elapsed}s — processed=${processed} skipped=${skipped} errored=${errored} ===`)
  if (skipped > 0) {
    console.log(`[drip] skip reasons:`, skipReasons)
  }

  if (!LEAD_FILTER_ID) {
    let autopilotStats = null
    try {
      autopilotStats = await runAutopilot(sb, {
        live: (process.env.AUTOPILOT_LIVE || "").trim().toLowerCase() === "true",
        dryRun: DRY_RUN,
        sendSms,
        sendEmail: sendAutopilotEmail,
        messageStatus,
        resolveReplyLine,
        fetchIMessageHistory,
        contactIsDnc,
        anthropic: getAnthropic(),
        model: DRIP_MODEL,
        telegram,
        appleEpochMs: APPLE_EPOCH_OFFSET_MS,
        // 2026-11-13: Opus edits each text to fit the card; "fixed" = the fixed texts.
        writer: (process.env.AUTOPILOT_WRITER || "opus").trim().toLowerCase(),
      })
    } catch (e) {
      console.error("[autopilot] pass failed:", e.message)
      autopilotStats = { error: 1 }
    }
    try { await dailySelfCheck(sb, autopilotStats) } catch (e) { console.error("[selfcheck] failed:", e.message) }
  }

  // Single-lead runs emit a machine-readable outcome line so the sidecar's
  // /drip-trigger-lead endpoint can relay what happened back to the UI.
  if (LEAD_FILTER_ID) {
    const outcome =
      leads.length === 0 ? { outcome: "not_eligible" }
      : lastResult?.processed ? { outcome: "queued", queueId: lastResult.queued ?? null }
      : lastResult?.skipped ? { outcome: "skipped", reason: lastResult.skipped }
      : { outcome: "error", reason: lastResult?.error || "unknown" }
    console.log(`[drip-result] ${JSON.stringify({ leadId: LEAD_FILTER_ID, ...outcome })}`)
  }
}

// Exports for one-shot helpers (e.g. scripts/regenerate-pending-drips.js)
// that want to re-use the engine's prompt + signal helpers without running
// the full hourly pass.
module.exports = {
  fetchEligibleLeads,
  critiqueTouch,
  recordDripDraft,
  markDripDraftSent,
  loadPlaybook,
  DRIP_CAMPAIGNS,
  buildConversationHistory,
  detectHardStop,
  contactIsDnc,
  extractResponsivenessSignals,
  generateMessage,
  buildSystemPrompt,
  cannotSendOn,
  touchBriefFor,
  writeTouchWithOpus,
  sendSms,
  sendAutopilotEmail,
  sweepWaitingDrafts,
  dailySelfCheck,
  resolveReplyLine,
  fetchIMessageHistory,
  getAnthropic,
  DRIP_MODEL,
  APPLE_EPOCH_OFFSET_MS,
}

// Run the hourly main() only when launched directly (launchd / CLI). A helper
// that require()s this file for sendSms / resolveReplyLine must never start a
// pass — 2026-11-06 one did, and an autopilot text went out an hour early.
// DRIP_REGEN_SKIP_MAIN is the older opt-out (scripts/regenerate-pending-drips.js).
if (require.main === module && !process.env.DRIP_REGEN_SKIP_MAIN) {
  main().catch((e) => {
    console.error("[drip] fatal:", e)
    process.exit(1)
  })
}
