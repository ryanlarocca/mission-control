#!/usr/bin/env node
/**
 * Agent email-drip campaign engine (Phase 3 of
 * briefs/EMAIL_DRIP_CAMPAIGN_2026-07-17.md). Runs on the Mac mini via
 * launchd (same pattern as drip-engine.js).
 *
 *   node scripts/campaign-engine.mjs [--draft] [--send] [--dry-run]
 *        [--limit=N] [--now] [--to=email]
 *
 * No mode flags → both passes (draft, then send).
 *
 * DRAFT pass: finds active contacts whose next_touch_at is due, re-checks
 *   the master suppression list live, renders the touch template, and
 *   inserts campaign_sends rows as status 'draft'. NOTHING auto-sends:
 *   every draft waits for Ryan's approval in the /campaign queue
 *   (training-wheels rule — per-touch auto-send can come later).
 *   Daily draft cap keeps the review queue reviewable.
 *
 * SEND pass: sends status 'approved' rows via the Gmail API from the row's
 *   assigned sender (config/campaign-senders.json — workhorse
 *   ryan@lrghomesbuys.com + understudy ryan@lrghomesoffers.com, service
 *   account + DWD), inside the 7:00a–5:00p PT window (--now overrides for
 *   testing), up to EACH sender's ramp cap for the day, with randomized
 *   3–10s jitter between sends. Stamps gmail ids, advances the
 *   contact's touch clock, and re-checks contact status + suppression at
 *   send time. Failures mark the row 'failed' and alert Telegram — no
 *   silent skips anywhere.
 *
 * --to=email (with --send) redirects every send to that address — the
 *   live end-to-end test mode from the brief's verification plan.
 *
 * Safety checks (never bypassable): suppression, contact status,
 * daily cap, send window
 * (--now excepted), touch-10 placeholder refusal.
 *
 * JUDGE pass (2026-10-13, briefs/BRIEF_CANARY_JUDGE_AUTOMATION_2026-10-12.md):
 *   reads each day's canary placement from the judge inbox over IMAP with a
 *   Gmail App Password (CANARY_JUDGE_IMAP_USER / CANARY_JUDGE_IMAP_PASSWORD)
 *   and records the verdict the way Ryan's Telegram reply does. Flags:
 *     --judge-now        judge-only run; skips the 20-minute beat (pair with
 *                        --dry-run to print what WOULD be recorded)
 *     --judge-backfill   judge-only run; records a verdict for every canary
 *                        in the judge inbox from the last 30 days that has
 *                        none (--dry-run prints the table, writes nothing)
 *
 * VERIFY pass (2026-10-15, briefs/BRIEF_CAMPAIGN_AUTOPILOT_GATES_2026-10-14.md
 *   Task 5): verifies (MillionVerifier), once per weekday morning before the
 *   mint, everything due in the next 7 days whose verdict is missing, > 30
 *   days old, or "unknown" ≥ 7 days old — up to VERIFY_DAILY_MAX (500) a day.
 *   Needs MILLIONVERIFIER_API_KEY in .env.local. Verify-only runs (ramp +
 *   verify, nothing else):
 *     --verify-all                   the one-time first pass over the whole active
 *                                    queue; Telegram summary + top 15 catch-all domains
 *     --verify-domains a.com,b.com   one address per listed domain, prints accept_all
 *                                    (Ryan's 100-free-credit catch-all survey)
 *     --verify-now                   run the morning pass regardless of the clock
 *   All honour --dry-run (verify, print, write nothing) and --limit=N.
 *
 * WARM TEXT pass (2026-12-06, briefs/BRIEF_warm_text_round_2026-12-06.md):
 *   each tick asks the app (POST /api/crms/warm-texts/tick, shared-secret
 *   header) to send at most one released warm text whose time has come.
 *   Never runs in the judge-only / verify-only modes; --dry-run sends nothing.
 */

import fs from "node:fs"
import { gmailClientFor, sendCampaignMessage } from "./campaign-gmail.mjs"
import { composeVariantBody, lintBody, bodyHash, loadEditExamples, loadCopyRules, livePitchVariant, PROMPT_VERSION } from "./campaign-compose.mjs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { createClient } from "@supabase/supabase-js"
import { TOUCHES, renderTouch, nextOffsetDays } from "./campaign-touches.mjs"
import { loadSenderConfig, loadSenderStates, saveSenderState, capFor, evaluateSenderDay, fetchRelationshipEmails, fetchReplierIds, GENUINE_REPLY_OR, isGenuineReply, isDealReply, fetchLastSenderByContact, fetchLastSendByContact, assignSender, priorityOf, isSenderPaused, pauseLabel, withPause, withResume, withCanaryVerdict } from "./campaign-senders.mjs"
import { judgeConfigured, connectJudge, disconnectJudge, readCanaryMessages, newestCanary, describePlacement, decideVerdict, canaryOldEnough, planBackfill, stallReason, verdictWord, isJudgeAuthError, judgeErrorText, JUDGE_SEARCH_DAYS, BACKFILL_SEARCH_DAYS } from "./canary-judge.mjs"
import { AUTO_SEND_KEY, resolveAutoSend, withTouchRegated, removeTripwire, describeRemovedSends, touchesOfRemoves, bounceBreaker, isDayStopped, withDayStop, partitionTouchOne, t1Supply, describeT1Supply, CANARY2_REMINDER_KEY, canary2ReminderDue, canary2ReminderText, withCanary2Reminder, windowStartIso, respreadSlot, isSendDay } from "./campaign-gates.mjs"
import { fetchLaneIndex, laneOf, isInvestorCard } from "./campaign-lanes.mjs"
import { COLD_ROUND_KEY, roundCounts, roundAlerts } from "./campaign-rounds.mjs"
import { checkRecipientDomain, dnsBlocks, readDnsCache } from "./campaign-dns.mjs"
import { runWarmAutoJoin, runWarmEmailSend, runWarmWeeklySample, sendWarmCanary, WARM_FROM } from "./warm-email.mjs"
import { loadWarmIndex, warmMetricsRange, minusWarm, warmRoundStatus, autopilotRange, rampSentence, shortDay } from "./email-report.mjs"
import { verifyMany, verifyAction, isDraftEligible, unknownTwice, selectVerifyCandidates, summarizeVerification, summaryLine, isSandboxKey, VerifierAuthError, VERIFIER_ENV, VERIFY_DAILY_MAX_DEFAULT } from "./campaign-verify.mjs"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, "..")

// ---------- env ----------
for (const line of fs.readFileSync(path.join(REPO_ROOT, ".env.local"), "utf-8").split(/\r?\n/)) {
  const eq = line.indexOf("=")
  if (eq < 0 || line.trim().startsWith("#")) continue
  const key = line.slice(0, eq).trim()
  let val = line.slice(eq + 1).trim()
  if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1)
  if (process.env[key] === undefined) process.env[key] = val
}

// Multi-sender (2026-09-04, September rebuild item 2 — locked spec in
// briefs/BRIEF_SECONDARY_SENDING_DOMAIN_2026-08-25.md): senders, roles, ramp
// ladders (5→10→20→35→50→75→100 for the workhorse) and ceilings live in
// config/campaign-senders.json; each sender's ramp state lives in
// campaign_settings `sender:<email>`. A sender's live cap = its ramp step,
// advanced only by the gates in scripts/campaign-senders.mjs (healthy send
// days at the step, bounces, replies still arriving, never more than 2×
// week-over-week). The old single RAMP_SCHEDULE / CAMPAIGN_RAMP_START paths
// are gone. CAMPAIGN_SEND_CAP / CAMPAIGN_DRAFT_CAP remain as TOTAL ceilings
// across all senders (safety net, not a ramp).
const SENDER_CFG = loadSenderConfig()
const SENDERS = SENDER_CFG.senders
// Two lanes since 2026-12-06 (Ryan): the cold sequence goes out from ONE
// mailbox (the burner), whoever emailed the contact before, and it is
// COLD_TOUCHES emails long. After the last one a contact waits for the next
// round (new copy), it is not parked.
const COLD_SENDER = SENDERS.find((x) => x.email === SENDER_CFG.sequence.coldSender) ?? null
const COLD_TOUCHES = SENDER_CFG.sequence.coldTouches
const SENDER_STATE = new Map() // email → ramp state, filled by loadRamp()
const TOTAL_DRAFT_CEILING = Number(process.env.CAMPAIGN_DRAFT_CAP || 200)
const TOTAL_SEND_CEILING = Number(process.env.CAMPAIGN_SEND_CAP || 200)
const senderCap = (s) => capFor(s, SENDER_STATE.get(s.email))
const senderByEmail = (email) => SENDERS.find((s) => s.email === String(email ?? "").trim().toLowerCase()) ?? null
// Rows minted before multi-sender carry sender=null → they belong to the workhorse.
const senderFilter = (q, sender) => (sender.email === SENDER_CFG.workhorse?.email ? q.or(`sender.eq.${sender.email},sender.is.null`) : q.eq("sender", sender.email))
const ownerOf = (email) => senderByEmail(email) ?? SENDER_CFG.workhorse
// Phase B (2026-08-21): while CAMPAIGN_COHORT is set, the draft pass only
// considers contacts tagged with that cohort (scripts/phaseB-cohort.mjs).
const COHORT = process.env.CAMPAIGN_COHORT || null
// Gated batches mint ONCE a day, Mon-Fri, for the NEXT weekday (Friday's
// batch is Monday's). CAMPAIGN_MINT_HOUR=11 since 2026-09-30 (Ryan reviews
// during work hours); the 18 default is the original evening mint.
const MINT_HOUR = Number(process.env.CAMPAIGN_MINT_HOUR || 18)
const REVIEW_URL = "https://mission-control-three-chi.vercel.app/email-campaign"
// Per-touch training wheels (Ryan 2026-07-31: "I don't need to approve the
// 200 batch each day, at least for touch one"). Touches listed here are
// drafted straight to 'approved' — no review stop. Everything else still
// waits for Ryan. Send-time safety checks (suppression, status, cap,
// window) are unchanged and never bypassable.
//
// 2026-10-15 (autopilot brief, Task 1): the list lives in campaign_settings
// `auto_send_touches` — { touches, pinned_prompt_version, changed_by,
// changed_at, reason } — read every pass by loadAutoSend() (ramp pass). The
// env var CAMPAIGN_AUTO_SEND_TOUCHES is only the fallback when the row is
// absent (the engine then writes the row, retiring the env var). A touch is
// auto ONLY while PROMPT_VERSION equals the pinned version: a prompt change
// re-gates it until Ryan replies "auto T1 on" (which re-pins). Tripwires
// (Task 2/3) re-gate through regateTouch() and leave their reason on the row.
const AUTO_SEND = { touches: new Set(), row: null, pinned: null, source: null }
async function loadAutoSend() {
  const { data, error } = await sb.from("campaign_settings").select("value").eq("key", AUTO_SEND_KEY).maybeSingle()
  if (error) throw new Error(`auto_send_touches: ${error.message}`)
  const r = resolveAutoSend({ row: data?.value ?? null, envValue: process.env.CAMPAIGN_AUTO_SEND_TOUCHES, promptVersion: PROMPT_VERSION })
  AUTO_SEND.touches = r.touches
  AUTO_SEND.row = r.write ?? data?.value ?? null
  AUTO_SEND.pinned = r.write?.pinned_prompt_version ?? r.pinned
  AUTO_SEND.source = r.source
  log(r.logLine)
  if (r.write) {
    if (dryRun) log(`would write ${AUTO_SEND_KEY}: ${JSON.stringify(r.write)}`)
    else await sb.from("campaign_settings").upsert({ key: AUTO_SEND_KEY, value: r.write, updated_at: new Date().toISOString() })
  }
  if (r.alert) {
    if (dryRun) log(`would telegram: ${r.alert}`)
    else await telegram(`🔒 ${escHtml(r.alert)}`)
  }
}
/** A tripwire re-gates one touch: the row keeps the reason, Telegram says so. Dry runs only log. */
async function regateTouch(touch, reason) {
  if (!AUTO_SEND.touches.has(touch)) return false
  const { row, changed } = withTouchRegated(AUTO_SEND.row ?? { touches: [...AUTO_SEND.touches], pinned_prompt_version: AUTO_SEND.pinned }, touch, reason)
  if (!changed) return false
  AUTO_SEND.touches.delete(touch)
  AUTO_SEND.row = row
  if (dryRun) { log(`would RE-GATE T${touch}: ${reason}`); return true }
  await sb.from("campaign_settings").upsert({ key: AUTO_SEND_KEY, value: row, updated_at: new Date().toISOString() })
  log(`RE-GATED T${touch}: ${reason}`)
  await telegram(`🔒 T${touch} re-gated: ${escHtml(reason)}. New T${touch} drafts wait for your ✅ until you reply "auto T${touch} on".`)
  return true
}
const WINDOW = { startHour: 7, endHour: 17 } // America/Los_Angeles, Mon-Fri (widened for the send-time experiment, Ryan 2026-07-31)

// ---- Send-time experiment (Ryan 2026-07-31) ----
// Every auto-approved send gets a uniformly random minute in the 7:00a-4:59p
// PT window on the NEXT weekday. Next-day assignment (not same-day) keeps
// hour coverage uniform — drafts minted mid-afternoon would otherwise only
// ever land in late slots. Replies are analyzed against ACTUAL sent_at hour
// (Friday scorecard + /email-campaign Performance tab).
const EXPERIMENT_START = "2026-07-31"

function ptDateParts(date) {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles",
    year: "numeric", month: "2-digit", day: "2-digit", weekday: "short",
  })
  return Object.fromEntries(fmt.formatToParts(date).map((p) => [p.type, p.value]))
}

function ptSlotToUtcIso(y, m, d, hour, minute) {
  // PT is UTC-7 (PDT) or UTC-8 (PST) — pick the offset that round-trips.
  for (const off of [7, 8]) {
    const t = new Date(Date.UTC(y, m - 1, d, hour + off, minute))
    const got = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", hour: "numeric", hour12: false }).format(t)
    if (Number(got) % 24 === hour) return t.toISOString()
  }
  return new Date(Date.UTC(y, m - 1, d, hour + 7, minute)).toISOString()
}

function randomSendSlot() {
  const now = new Date()
  for (let add = 1; add <= 4; add++) {
    const parts = ptDateParts(new Date(now.getTime() + add * 86400_000))
    if (!isSendDay(parts.weekday)) continue
    const minuteOfDay = 7 * 60 + Math.floor(Math.random() * 10 * 60) // 7:00a-4:59p PT
    return ptSlotToUtcIso(Number(parts.year), Number(parts.month), Number(parts.day), Math.floor(minuteOfDay / 60), minuteOfDay % 60)
  }
  return null
}

/** A PT calendar day as [start, end] ISO strings, DST-correct (a fixed -07:00 is an hour off from November to March). */
function ptDayBounds(dayStr) {
  const [y, m, d] = dayStr.split("-").map(Number)
  const next = new Date(Date.UTC(y, m - 1, d + 1))
  const nextStart = ptSlotToUtcIso(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), 0, 0)
  return { start: ptSlotToUtcIso(y, m, d, 0, 0), end: new Date(new Date(nextStart).getTime() - 1000).toISOString() }
}

/** The YYYY-MM-DD `n` days before `dayStr`. */
function dayMinus(dayStr, n) {
  return new Date(new Date(`${dayStr}T12:00:00Z`).getTime() - n * 86_400_000).toISOString().slice(0, 10)
}

/** "Mon Oct 5" — the weekday the next approved batch lands on (Fri → Mon). */
function nextWeekdayLabel() {
  const now = new Date()
  for (let add = 1; add <= 4; add++) {
    const d = new Date(now.getTime() + add * 86400_000)
    const parts = ptDateParts(d)
    if (!isSendDay(parts.weekday)) continue
    return new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", weekday: "short", month: "short", day: "numeric" }).format(d)
  }
  return "the next weekday"
}

const sb = createClient(process.env.LRG_SUPABASE_URL, process.env.LRG_SUPABASE_SERVICE_KEY, {
  auth: { persistSession: false },
})

// ---------- args ----------
const args = process.argv.slice(2)
const dryRun = args.includes("--dry-run")
const nowOverride = args.includes("--now")
const doDraft = args.includes("--draft") || (!args.includes("--send") && !args.includes("--draft"))
const doSend = args.includes("--send") || (!args.includes("--send") && !args.includes("--draft"))
const limitArg = args.find((a) => a.startsWith("--limit="))
const limit = limitArg ? Number(limitArg.split("=")[1]) : null
const toArg = args.find((a) => a.startsWith("--to="))
const redirectTo = toArg ? toArg.split("=")[1] : null
const judgeNow = args.includes("--judge-now")
const judgeBackfill = args.includes("--judge-backfill")
const judgeOnly = judgeNow || judgeBackfill // manual judge runs never draft/send
const verifyAll = args.includes("--verify-all")
const verifyDomainsArg = (() => {
  const eq = args.find((a) => a.startsWith("--verify-domains="))
  if (eq) return eq.slice("--verify-domains=".length)
  const i = args.indexOf("--verify-domains")
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : null
})()
const verifyDomains = verifyDomainsArg ? verifyDomainsArg.split(",").map((d) => d.trim().toLowerCase()).filter(Boolean) : null
// --verify-unknowns[=timeoutS]: re-check every active contact whose last verdict
// is "unknown" with a longer vendor timeout (the first pass used 10 s; most
// unknowns are slow servers, greylisting, or a Yahoo/Comcast stall, not dead
// mailboxes). Ryan 2026-10-15: unknowns stay in the queue either way — this only
// refreshes their verdicts. A fresh "unknown" today never suppresses (the
// 7-day rule needs the previous unknown to be ≥ 7 days old).
const verifyUnknownsArg = args.find((a) => a === "--verify-unknowns" || a.startsWith("--verify-unknowns="))
const verifyUnknowns = Boolean(verifyUnknownsArg)
const verifyUnknownsTimeoutS = Math.min(60, Math.max(2, Number(verifyUnknownsArg?.split("=")[1] ?? 30) || 30))
const verifyOnly = verifyAll || Boolean(verifyDomains) || verifyUnknowns // manual verify runs never draft/send
const VERIFY_DAILY_MAX = Number(process.env.VERIFY_DAILY_MAX || VERIFY_DAILY_MAX_DEFAULT)

// ---------- helpers ----------
function log(msg) {
  console.log(`[campaign] ${msg}`)
}

/** A file on the campaign bot (same bot and chat as telegram()). Throws when Telegram refuses it. */
async function telegramDocument(file, caption) {
  const token = process.env.CAMPAIGN_BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN
  const chatId = process.env.TELEGRAM_CHAT_ID
  if (!token || !chatId) throw new Error("no campaign bot token / chat id")
  const form = new FormData()
  form.set("chat_id", chatId)
  if (caption) form.set("caption", caption)
  form.set("document", new Blob([fs.readFileSync(file)]), path.basename(file))
  const res = await fetch(`https://api.telegram.org/bot${token}/sendDocument`, { method: "POST", body: form })
  if (!res.ok) throw new Error(`telegram document REJECTED ${res.status}: ${(await res.text()).slice(0, 200)}`)
  log(`telegram document sent: ${path.basename(file)}`)
}

async function telegram(text, buttons, ops = false) {
  // Campaign traffic lives on the dedicated campaign bot (2026-07-23);
  // Thadius's bot is only the fallback if it's ever unset. Machine trouble
  // (IMAP, verifier credit, config, a stuck send pass) goes to the helper bot
  // (opsTelegram; Ryan 2026-12-09: the Marketing bot is for marketing only).
  const token = (ops && process.env.OPS_BOT_TOKEN) || process.env.CAMPAIGN_BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN
  const chatId = process.env.TELEGRAM_CHAT_ID
  if (!token || !chatId) return
  const reply_markup = buttons?.length ? { inline_keyboard: [buttons] } : undefined
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: "HTML", ...(reply_markup ? { reply_markup } : {}) }),
    })
    // Telegram rejects silently otherwise (bad HTML, bad button URL) — Ryan
    // missed a batch ping 2026-08-25 and there was nothing in the log.
    if (!res.ok) console.warn(`[campaign] telegram alert REJECTED ${res.status}: ${(await res.text()).slice(0, 200)} :: ${text.slice(0, 80)}`)
    else log(`telegram sent: ${text.replace(/<[^>]+>/g, "").split("\n")[0].slice(0, 70)}`)
  } catch (e) {
    console.warn("[campaign] telegram alert failed:", e?.message)
  }
}
const opsTelegram = (text) => telegram(text, undefined, true)

function laWeekdayNow() {
  return new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", weekday: "short" }).format(new Date())
}

function laHourNow() {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    hour: "numeric",
    minute: "numeric",
    hour12: false,
  }).formatToParts(new Date())
  const h = Number(parts.find((p) => p.type === "hour").value)
  const m = Number(parts.find((p) => p.type === "minute").value)
  return h + m / 60
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function fetchSuppressionSets() {
  const emails = new Set()
  const phones = new Set()
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb
      .from("suppression")
      .select("email, phone")
      .in("channel", ["email", "all", "sms"]) // one removal rule (2026-12-06): a text STOP stops email too
      .order("id", { ascending: true })
      .range(from, from + 999)
    if (error) throw new Error(`suppression fetch: ${error.message}`)
    for (const r of data) {
      if (r.email) emails.add(r.email)
      if (r.phone) phones.add(r.phone)
    }
    if (data.length < 1000) break
  }
  return { emails, phones }
}

function isSuppressed(contact, sets) {
  return (contact.email && sets.emails.has(contact.email)) || (contact.phone && sets.phones.has(contact.phone))
}

/**
 * Engine-side twin of lib/suppression.ts addSuppression (check-then-insert
 * on (source, source_ref); a duplicate-key race reads as "already there")
 * plus the contact status flip. Used by the DNS backstop (Task 4,
 * source "dns_no_mx") and the verifier verdicts (Task 5, "verify_undeliverable"
 * / "verify_unknown"). Dry runs log and write nothing.
 */
async function suppressContact(contact, { source, reason, status = "suppressed" }) {
  const email = String(contact.email ?? "").trim().toLowerCase()
  if (!email) return false
  if (dryRun) { log(`would suppress ${email} (${source}: ${reason}) → status ${status}`); return true }
  const source_ref = `campaign_contact:${contact.id}`
  const { data: existing } = await sb.from("suppression").select("id").eq("source", source).eq("source_ref", source_ref).limit(1)
  if (!existing?.length) {
    const { error } = await sb.from("suppression").insert({ email, phone: null, name: contact.name ?? null, reason, source, source_ref, channel: "email", audience: "agent" })
    if (error && !/duplicate key/i.test(error.message)) throw new Error(`suppression insert (${email}): ${error.message}`)
  }
  const { error: cErr } = await sb.from("campaign_contacts").update({ status, next_touch_at: null, updated_at: new Date().toISOString() }).eq("id", contact.id)
  if (cErr) throw new Error(`suppress ${email}: contact status → ${status} failed (${cErr.message}) — suppression row written, contact still ${contact.status ?? "active"}`)
  const { error: sErr } = await sb.from("campaign_sends").update({ status: "skipped", error: source }).eq("contact_id", contact.id).in("status", ["draft", "approved"])
  if (sErr) log(`suppress ${email}: open sends not skipped (${sErr.message}) — the send pass re-checks suppression anyway`)
  log(`suppressed ${email} (${source}: ${reason}) → status ${status}`)
  return true
}

async function countToday(table, tsCol, filters) {
  const start = new Date()
  start.setHours(0, 0, 0, 0)
  let q = sb.from(table).select("id", { count: "exact", head: true }).gte(tsCol, start.toISOString())
  for (const [k, v] of Object.entries(filters ?? {})) q = q.in(k, v)
  const { count, error } = await q
  if (error) throw new Error(`count ${table}: ${error.message}`)
  return count ?? 0
}

async function countSendsTodayFor(sender, tsCol, statuses) {
  const start = new Date()
  start.setHours(0, 0, 0, 0)
  let q = sb.from("campaign_sends").select("id", { count: "exact", head: true }).gte(tsCol, start.toISOString())
  if (statuses) q = q.in("status", statuses)
  const { count, error } = await senderFilter(q, sender)
  if (error) throw new Error(`count sends for ${sender.email}: ${error.message}`)
  return count ?? 0
}

// Backlog = un-sent rows that are DUE: drafts awaiting review plus approved
// rows whose slot has passed (or that have no slot). Rows already slotted
// for later today / the next weekday are tomorrow's work, not a stall —
// counting them zeroed the 11 AM mint and fired a false "starved" alert at
// midnight every send day (2026-10-02).
async function backlogFor(sender) {
  const q = sb
    .from("campaign_sends")
    .select("id", { count: "exact", head: true })
    .in("status", ["draft", "approved"])
    .or(`scheduled_for.is.null,scheduled_for.lte.${new Date().toISOString()}`)
  const { count, error } = await senderFilter(q, sender)
  if (error) throw new Error(`backlog count for ${sender.email}: ${error.message}`)
  return count ?? 0
}

// Every un-sent row for a sender, whatever its slot. The queue is bounded at
// two days of cap (today's pile + tomorrow's): the midnight respread moves
// overdue rows into today's window, which hides them from backlogFor(), so
// without this bound the mint refilled on top of a 46-row weekend glut and
// the glut never drained (2026-10-20).
async function unsentFor(sender) {
  const q = sb.from("campaign_sends").select("id", { count: "exact", head: true }).in("status", ["draft", "approved"])
  const { count, error } = await senderFilter(q, sender)
  if (error) throw new Error(`unsent count for ${sender.email}: ${error.message}`)
  return count ?? 0
}
const QUEUE_DAYS = 2

// ---------- DRAFT pass ----------
// Gated (non-auto) touches mint ONCE per day in a single batch → one review
// ping, not a drip of them every 20 minutes (Ryan 2026-07-31: T2 approval
// gate discussion). Auto touches top up continuously and silently.
const GATED_DRAFT_STATE = path.join(__dirname, ".campaign-gated-draft-state.json")

function ptToday() {
  const p = ptDateParts(new Date())
  return `${p.year}-${p.month}-${p.day}`
}

function gatedMintAllowedToday() {
  if (args.includes("--mint-now")) return true // rehearsal flag (use with --dry-run)
  if (laHourNow() < MINT_HOUR) return false // batch mints on the first pass after MINT_HOUR PT, for the next weekday
  const wd = laWeekdayNow()
  if (!isSendDay(wd)) return false // non-send days never mint (every day is a send day since 2026-12-06)
  const p = ptDateParts(new Date())
  const today = `${p.year}-${p.month}-${p.day}`
  try {
    if (JSON.parse(fs.readFileSync(GATED_DRAFT_STATE, "utf-8")).last === today) return false
  } catch { /* first run */ }
  return true
}

function markGatedMinted() {
  const p = ptDateParts(new Date())
  fs.writeFileSync(GATED_DRAFT_STATE, JSON.stringify({ last: `${p.year}-${p.month}-${p.day}` }))
}

// Sends are Mon-Fri only (randomSendSlot skips weekends), so a weekend mint
// just stacks up: Fri/Sat/Sun midnight batches all landed on Monday, the cap
// sent 15 of 46, and the midnight "starved" alert fired on a healthy sender
// (2026-10-20). Auto touches now mint on weekdays only, like the gated batch.
function autoMintAllowedToday() {
  if (args.includes("--mint-now")) return true // rehearsal flag (use with --dry-run)
  const wd = laWeekdayNow()
  return isSendDay(wd)
}

/** Sends recorded on the most recent weekday before today (PT). */
async function sentOnPreviousWeekday() {
  const now = new Date()
  for (let back = 1; back <= 4; back++) {
    const p = ptDateParts(new Date(now.getTime() - back * 86400_000))
    if (!isSendDay(p.weekday)) continue
    const start = ptSlotToUtcIso(Number(p.year), Number(p.month), Number(p.day), 0, 0)
    const end = new Date(new Date(start).getTime() + 86400_000).toISOString()
    const { count, error } = await sb.from("campaign_sends").select("id", { count: "exact", head: true }).eq("status", "sent").gte("sent_at", start).lt("sent_at", end)
    if (error) throw new Error(`count previous-weekday sends: ${error.message}`)
    return { day: `${p.year}-${p.month}-${p.day}`, sent: count ?? 0 }
  }
  return { day: null, sent: 0 }
}

async function draftPass() {
  const gatedAllowed = gatedMintAllowedToday()
  const autoAllowed = autoMintAllowedToday()
  if (!gatedAllowed && !autoAllowed) {
    log("draft pass: weekend — no mint (sends are Mon-Fri; the Friday batch covers Monday)")
    return
  }
  const sets = await fetchSuppressionSets()
  // Expire earlier un-tapped batch(es) BEFORE the backlog count — a batch
  // Ryan never approved must not linger (and send later by surprise), nor
  // block tonight's mint by filling the cap. (Bug found 2026-08-21: the 195
  // stale Aug-6 T2 drafts zeroed the budget.)
  if (gatedAllowed && !dryRun) {
    const { data: stale } = await sb.from("campaign_sends").select("id").eq("status", "draft").or(`batch_date.is.null,batch_date.lt.${ptToday()}`)
    if (stale?.length) {
      await sb.from("campaign_sends").update({ status: "expired", error: "batch not approved by next mint" }).in("id", stale.map((r) => r.id))
      log(`expired ${stale.length} un-approved drafts from earlier batches`)
    }
  }
  // Per-sender, backlog-aware budgets (2026-07-28 invariant, now per sender):
  // each sender tops up only to ITS ramp cap — drafted today + un-sent
  // backlog (draft/approved) never exceeds the cap, so one ✅ ≈ one day of
  // sends for that mailbox. CAMPAIGN_DRAFT_CAP still bounds the total.
  const budgets = new Map()
  let draftedTotal = 0
  let backlogTotal = 0
  const budgetNotes = []
  for (const s of SENDERS) {
    if (isSenderPaused(SENDER_STATE.get(s.email))) { budgets.set(s.email, 0); budgetNotes.push(`${s.label} paused`); continue }
    const cap = senderCap(s)
    // Expired/skipped rows never went anywhere — a replaced batch must not
    // eat the day's mint budget (2026-10-02 re-mint onto the composed path).
    const drafted = await countSendsTodayFor(s, "created_at", ["draft", "approved", "sent", "failed"])
    const backlog = await backlogFor(s)
    const unsent = await unsentFor(s)
    draftedTotal += drafted
    backlogTotal += backlog
    budgets.set(s.email, Math.max(0, Math.min(cap - drafted, cap - backlog, QUEUE_DAYS * cap - unsent)))
    budgetNotes.push(`${s.label} ${budgets.get(s.email)} (cap ${cap}, ${drafted} drafted, ${backlog} backlog, ${unsent} queued)`)
  }
  let totalBudget = Math.max(0, Math.min(TOTAL_DRAFT_CEILING - draftedTotal, [...budgets.values()].reduce((a, b) => a + b, 0)))
  if (limit !== null) totalBudget = Math.min(totalBudget, limit)
  log(`draft pass: budgets ${budgetNotes.join(" · ")} → total ${totalBudget}`)
  if (totalBudget === 0) {
    // Starved-by-backlog with nothing drafted = the send side is stuck.
    // This exact state ran silently for 4 days after the Aug-28 token death
    // (8 unsendable approved rows filled the cap, so zero drafts minted).
    // Alert once per day instead of quietly returning. backlogFor() ignores
    // rows slotted in the future, so a fully-approved batch waiting for its
    // daytime slots is NOT a stall.
    const capTotal = SENDERS.reduce((a, s) => a + senderCap(s), 0)
    if (draftedTotal === 0 && backlogTotal >= capTotal && capTotal > 0) {
      // A backlog that the cap is still working through (the previous weekday
      // sent) is a queue, not a stall — the Monday-after-a-weekend case paged
      // Ryan on a healthy sender (2026-10-20). Only a silent send day alerts.
      const prev = await sentOnPreviousWeekday()
      if (prev.sent > 0) {
        log(`draft pass: backlog ${backlogTotal} ≥ caps ${capTotal} but ${prev.day} sent ${prev.sent} — queue is draining, no mint today`)
        return
      }
      const starveFile = "scripts/.campaign-draft-starved-state.json"
      const day = new Date().toLocaleDateString("en-CA")
      let last = null
      try { last = JSON.parse(fs.readFileSync(starveFile, "utf-8")).last } catch {}
      if (last !== day) {
        fs.writeFileSync(starveFile, JSON.stringify({ last: day }))
        await opsTelegram(`⚠️ Campaign drafts starved: ${backlogTotal} un-sent draft/approved rows fill today's ${capTotal}/day caps and ${prev.day ?? "the last weekday"} sent 0 — check the send pass.`)
      }
    }
    return
  }

  // Engagement-first ordering (brief, warm-up plan): the whole due pool is
  // fetched, then sorted repliers → Relationships matches → everyone else,
  // oldest due first within a tier. A capped/ordered DB query would let the
  // 2,100 long-due strangers crowd out the 14 repliers at 5/day.
  // Verify rule (Task 5): behind campaign_settings `verify_required`. Off
  // until Ryan says "verify rule on" after the first --verify-all pass.
  const verifyRequired = await getVerifyRequired()
  log(`verify rule: ${verifyRequired ? "ENABLED (verify_required on) — unverified / stale / unknown / undeliverable contacts are held out of the queue" : "disabled (verify_required off)"}`)
  const dueList = []
  for (let from = 0; ; from += 1000) {
    let dueQuery = sb
      .from("campaign_contacts")
      .select("id, name, first_name, email, alt_emails, phone, alt_phones, relationship_id, status, touch_number, next_touch_at, cohort, variant, property_address, import_flags, verified_at, verify_result, verify_accept_all")
      .eq("status", "active")
      .not("email", "is", null)
      .lte("next_touch_at", new Date().toISOString())
    if (COHORT) dueQuery = dueQuery.eq("cohort", COHORT) // Phase B: only tagged contacts
    const { data, error } = await dueQuery.order("next_touch_at", { ascending: true }).order("id", { ascending: true }).range(from, from + 999)
    if (error) throw new Error(`due fetch: ${error.message}`)
    dueList.push(...(data ?? []))
    if (!data || data.length < 1000 || dueList.length >= 5000) break
  }
  const understudy = SENDERS.find((s) => s.segment === "relationships")
  const relEmails = await fetchRelationshipEmails(sb, understudy?.segmentTiers ?? ["A", "B", "C"])
  const replierIds = await fetchReplierIds(sb)
  const lastSender = await fetchLastSenderByContact(sb, dueList.filter((c) => c.touch_number > 0).map((c) => c.id))
  dueList.sort((a, b) => priorityOf(a, { replierIds, relEmails }) - priorityOf(b, { replierIds, relEmails }) || (a.next_touch_at < b.next_touch_at ? -1 : a.next_touch_at > b.next_touch_at ? 1 : 0))
  // Event-based touches (Task 6): every T1-due contact precedes every T2+
  // contact regardless of next_touch_at — T2 never mints while any T1 is
  // due; the day the T1 queue is empty, T2 starts by itself, oldest first.
  const t1Due = dueList.filter((c) => Number(c.touch_number) === 0).length
  const laterDue = dueList.length - t1Due
  const ordered = partitionTouchOne(dueList)
  dueList.length = 0
  dueList.push(...ordered)
  log(`draft order: T1 first — ${t1Due} T1 due, then ${laterDue} T2+ due${t1Due && laterDue ? " (T2+ waits until the T1 queue is empty)" : ""}`)
  const perSender = new Map(SENDERS.map((s) => [s.email, 0]))
  // One open row per contact. A contact's touch clock only advances at send
  // time, so at an 11 AM mint everyone slotted for this afternoon is still
  // "due" — without this guard the mint re-drafted the same people for the
  // next weekday (caught in the 2026-10-02 dry run).
  const openContacts = new Set()
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from("campaign_sends").select("contact_id").in("status", ["draft", "approved"]).order("id", { ascending: true }).range(from, from + 999)
    if (error) throw new Error(`open rows fetch: ${error.message}`)
    for (const r of data ?? []) if (r.contact_id) openContacts.add(r.contact_id)
    if (!data || data.length < 1000) break
  }
  // Variant templates (A/B/C) for cohort T1 sends.
  const { data: variantRows } = await sb.from("campaign_variants").select("variant, touch_number, subject, body, personalize")
  const variants = new Map((variantRows ?? []).map((v) => [`${v.touch_number}:${v.variant}`, v]))
  // Ryan's recent draft edits (style examples for the compose prompt), per touch.
  const editExamples = new Map()
  // Ryan's standing copy rules (typed in the queue UI) — one fetch per pass.
  const copyRules = await loadCopyRules(sb)
  const composedThisPass = new Map() // variant → bodies minted this pass (passed as "avoid" for variety)

  // Live copy from the DB (Telegram copy: edits land there); file is fallback.
  const { data: tmplRows, error: tmplErr } = await sb
    .from("campaign_templates")
    .select("touch_number, label, subject, body")
  if (tmplErr) throw new Error(`templates fetch: ${tmplErr.message}`)
  const templates = new Map((tmplRows ?? []).map((t) => [t.touch_number, t]))

  let drafted = 0
  let autoApproved = 0
  let skippedSupp = 0
  const gatedTouches = new Set()
  let lintFailed = 0
  const variantCounts = {}
  const heldByVerify = {} // why → count (Task 5 send rule)
  const heldByLane = {} // why → count (the card decides, 2026-12-06)
  let waitingNextRound = 0
  const lanes = await fetchLaneIndex(sb)
  if (!COLD_SENDER) log(`draft pass: the cold sender ${SENDER_CFG.sequence.coldSender ?? "(none configured)"} is not enabled — nothing will be drafted`)
  for (const c of dueList) {
    if (drafted >= totalBudget) break
    if (openContacts.has(c.id)) continue // already drafted/approved and waiting for its slot
    if (isSuppressed(c, sets)) {
      skippedSupp++
      if (!dryRun) {
        await sb.from("campaign_contacts").update({ status: "suppressed", updated_at: new Date().toISOString() }).eq("id", c.id)
      }
      continue
    }
    // The card decides: only the cold lane (no card, or ladder D) gets the
    // cold sequence. A/B, warm (C), let go, do-not-contact and unsorted cards
    // are never drafted, whatever the campaign list says.
    const lane = laneOf(c, lanes)
    if (lane.lane !== "cold") { heldByLane[lane.why] = (heldByLane[lane.why] || 0) + 1; continue }
    const elig = isDraftEligible(c, { required: verifyRequired })
    if (!elig.eligible) { heldByVerify[elig.why] = (heldByVerify[elig.why] || 0) + 1; continue } // stays due; the morning verify pass catches it
    const touch = c.touch_number + 1
    if (touch > COLD_TOUCHES) { waitingNextRound++; continue } // finished this round — waits for the next round's copy
    const investor = isInvestorCard(lane.card)
    const rendered = renderTouch(touch, c, templates, { investor })
    if (!rendered) {
      // sequence complete — park the contact
      if (!dryRun) await sb.from("campaign_contacts").update({ status: "paused", next_touch_at: null }).eq("id", c.id)
      continue
    }
    if (rendered.placeholder) {
      log(`touch ${touch} is a placeholder (${rendered.label}) — skipping ${c.email} until copy is written`)
      continue
    }
    const auto = AUTO_SEND.touches.has(touch)
    if (!auto && !gatedAllowed) continue // gated touches mint once daily, first pass after MINT_HOUR PT
    if (auto && !autoAllowed) continue // auto touches mint on weekdays only (sends are Mon-Fri)
    // Which mailbox carries this contact: sticky to the thread's mailbox,
    // else the understudy's segment claim, else the workhorse, else (once the
    // workhorse budget is spent) an overflow-enabled sender with budget left.
    // A sender whose budget is spent skips the contact — it stays due for
    // the next pass.
    // Cold email always goes out from the cold sender (the burner), never
    // from the mailbox that happened to email them last (2026-12-06).
    const sender = COLD_SENDER
    if (!sender || (budgets.get(sender.email) ?? 0) <= 0) continue
    if (!auto) gatedTouches.add(touch)
    // Every T1 is a UNIQUE Claude-composed body from the LIVE T1 template
    // with personalization on and a pooled subject (variant "D", Ryan
    // 2026-10-02 — day one sent 8 identical bodies). Later touches keep the
    // Phase-B A/B/C lookup for contacts that carry a variant. Hard-linted
    // before it can be queued; a lint failure skips the contact.
    let variant = null
    let composed = null
    // Every email in the cold sequence is composed per person from the live
    // template for its touch (email #2 too: an identical body sent twice is
    // refused at send time, and identical bulk text reads as spam).
    // Investors get the fixed investor copy: the composer writes to agents.
    const vt = investor ? null : livePitchVariant(templates.get(touch), c.id, touch) ?? (c.variant ? variants.get(`${touch}:${c.variant}`) : null)
    if (vt) {
      try {
        if (!editExamples.has(touch)) editExamples.set(touch, await loadEditExamples(sb, touch))
        composed = await composeVariantBody({ variant: vt, contact: c, seed: `${c.id.slice(0, 8)}-${Date.now() % 100000}`, examples: editExamples.get(touch), avoid: composedThisPass.get(vt.variant) ?? [], rules: copyRules })
        composedThisPass.set(vt.variant, [...(composedThisPass.get(vt.variant) ?? []), composed.body])
        const errs = lintBody({ subject: composed.subject, body: composed.body, firstName: composed.firstName, contact: c })
        if (errs.length) throw new Error(`lint: ${errs.join("; ")}`)
        variant = vt.variant
      } catch (e) {
        lintFailed++
        log(`REJECTED draft for ${c.email} (variant ${vt.variant}): ${e?.message ?? e}`)
        continue
      }
    }
    const finalSubject = (composed?.subject ?? rendered.subject).trim()
    const finalBody = composed?.body ?? rendered.body
    // Deterministic (non-variant) drafts used to bypass lint entirely — the
    // fallback T1 template shipped a banned relationship claim unchecked.
    // Run the dangerous checks (false history, unfilled merge tokens) on
    // every body; structural checks (greeting/sig lines) stay variant-only
    // because template renders add some pieces later in the send path.
    if (!composed) {
      const detErrs = lintBody({ subject: finalSubject, body: finalBody, firstName: c.first_name || c.name || "", contact: c })
        .filter((m) => m.startsWith("claims a relationship") || m === "unfilled merge token")
      if (detErrs.length) {
        lintFailed++
        log(`REJECTED draft for ${c.email} (template T${touch}): ${detErrs.join("; ")}`)
        continue
      }
    }
    if (variant) variantCounts[variant] = (variantCounts[variant] || 0) + 1
    if (dryRun) {
      log(`would draft T${touch}${auto ? " (auto-approved)" : ""} from ${sender.email} [${sender.role}, p${priorityOf(c, { replierIds, relEmails })}] → ${c.name} <${c.email}> "${finalSubject}"${variant ? ` [${variant} ${PROMPT_VERSION}]` : ""}`)
      if (composed) log(finalBody.split("\n").map((l) => "    | " + l).join("\n"))
      drafted++
      if (auto) autoApproved++
      budgets.set(sender.email, budgets.get(sender.email) - 1)
      perSender.set(sender.email, perSender.get(sender.email) + 1)
      continue
    }
    const { error: insErr } = await sb.from("campaign_sends").insert({
      contact_id: c.id,
      touch_number: touch,
      subject: finalSubject,
      body: finalBody,
      variant,
      body_hash: bodyHash(finalBody),
      prompt_version: variant ? PROMPT_VERSION : null,
      batch_date: ptToday(),
      sender: sender.email,
      status: auto ? "approved" : "draft",
      ...(auto ? { approved_at: new Date().toISOString(), scheduled_for: randomSendSlot() } : {}),
    })
    if (insErr) {
      if (/duplicate key/i.test(insErr.message)) continue // draft already pending — engine re-run
      throw new Error(`draft insert (${c.email}): ${insErr.message}`)
    }
    drafted++
    if (auto) autoApproved++
    budgets.set(sender.email, budgets.get(sender.email) - 1)
    perSender.set(sender.email, perSender.get(sender.email) + 1)
  }
  const needReview = drafted - autoApproved
  const fromList = SENDERS.filter((s) => perSender.get(s.email)).map((s) => `${s.email} (${perSender.get(s.email)})`).join(", ") || "nobody"
  const laneNote = Object.keys(heldByLane).length ? `, held by their card: ${Object.entries(heldByLane).map(([k, v]) => `${v} ${k}`).join(", ")}` : ""
  const heldNote = (Object.keys(heldByVerify).length ? `, held by the verify rule: ${Object.entries(heldByVerify).map(([k, v]) => `${v} ${k}`).join(", ")}` : "") + laneNote + (waitingNextRound ? `, ${waitingNextRound} finished this round` : "")
  log(`draft pass done: ${drafted} drafted (${autoApproved} auto-approved, ${needReview} gated) from ${fromList}, ${skippedSupp} newly suppressed, ${lintFailed} rejected by lint${heldNote}`)
  if (lintFailed && !dryRun) bumpHealthCounter("lint_rejected", lintFailed)
  if (gatedAllowed && !dryRun) markGatedMinted()
  // Auto-approved minting is silent — the tick is machinery Ryan never
  // feels; sends show up in the daily digest. Only a GATED batch pings,
  // once a day, because that one needs his review.
  if (needReview > 0 && !dryRun) {
    const touchList = [...gatedTouches].sort((a, b) => a - b).map((t) => `T${t}`).join("/")
    const mix = Object.keys(variantCounts).length ? ` (${Object.entries(variantCounts).sort().map(([k, v]) => `${k}:${v}`).join(" ")})` : ""
    const today = ptToday()
    await telegram(
      `📝 <b>${needReview}</b> ${touchList} emails drafted for ${nextWeekdayLabel()}${mix}, from ${escHtml(fromList)}.${lintFailed ? ` ${lintFailed} rejected by lint (not queued).` : ""}\n\nTap ✅ to approve all of them — they go out at random minutes 7am-5pm PT. Untapped = nothing sends; this batch expires at the next weekday's 11am mint.`,
      [
        { text: `✅ Send all ${needReview}`, callback_data: `bapprove:${today}` },
        { text: "👀 Review first", url: REVIEW_URL },
      ]
    )
  }
}

// ---------- ROUND pass ----------
// Once a day: where the cold list stands in its two-email round, and the
// three alerts Ryan asked for (email #2 starts / three-quarters / finished).
const ROUND_STATE = path.join(__dirname, ".campaign-round-state.json")
async function roundPass() {
  const today = ptToday()
  try { if (!dryRun && JSON.parse(fs.readFileSync(ROUND_STATE, "utf-8")).last === today) return } catch { /* first run */ }
  const { data: row, error: sErr } = await sb.from("campaign_settings").select("value").eq("key", COLD_ROUND_KEY).maybeSingle()
  if (sErr) throw new Error(`round state fetch: ${sErr.message}`)
  if (!row?.value?.started_at) { log("round pass: no cold round has been started — nothing to report"); return }
  const sets = await fetchSuppressionSets()
  const lanes = await fetchLaneIndex(sb)
  const verifyRequired = await getVerifyRequired()
  const touches = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb
      .from("campaign_contacts")
      .select("id, email, alt_emails, phone, alt_phones, relationship_id, status, touch_number, verified_at, verify_result, verify_accept_all")
      .eq("status", "active").not("email", "is", null).order("id", { ascending: true }).range(from, from + 999)
    if (error) throw new Error(`round contacts fetch: ${error.message}`)
    for (const c of data ?? []) {
      if (isSuppressed(c, sets) || laneOf(c, lanes).lane !== "cold") continue
      // Not yet verified (or stale) still counts: the morning pass will check it. A known-bad address does not.
      const elig = isDraftEligible(c, { required: verifyRequired })
      if (!elig.eligible && !/^unverified|^verified \d+ days ago/.test(elig.why)) continue
      touches.push(c.touch_number)
    }
    if (!data || data.length < 1000) break
  }
  const counts = roundCounts(touches, COLD_TOUCHES)
  const due = roundAlerts(counts, row.value, { coldTouches: COLD_TOUCHES })
  log(`round pass: round ${row.value.number ?? 1} — ${counts.waitingFirst} waiting for #1, ${counts.between} between, ${counts.finished} finished (of ${counts.total})${due.length ? ` → alerts: ${due.map((d) => d.key).join(", ")}` : ""}`)
  if (dryRun) { for (const d of due) log(`would telegram: ${d.text}`); return }
  for (const d of due) await telegram(d.text)
  if (due.length) {
    const next = { number: 1, started_at: null, ...row.value, alerts: { ...(row.value.alerts ?? {}), ...Object.fromEntries(due.map((d) => [d.key, today])) } }
    const { error } = await sb.from("campaign_settings").upsert({ key: COLD_ROUND_KEY, value: next, updated_at: new Date().toISOString() })
    if (error) throw new Error(`round state save: ${error.message}`)
  }
  fs.writeFileSync(ROUND_STATE, JSON.stringify({ last: today }))
}

// ---------- WARM TEXT pass ----------
// Warm text round (2026-12-06, agent funnel phase 5): agents on ladder C with
// no email get one text about every 4 months, approved and released by Ryan
// on the Relationships tab (Text round). Each tick this pass asks the app to
// send at most ONE released text whose time has come — the app re-checks the
// card (still ladder C, active, not do-not-contact) and sends + logs it
// through the tab's own path (his cell via the sidecar, or the business-card
// line), so there is one send path. The pass only sends the Telegram lines:
// a failed send (once — the row is marked failed and never retried by
// itself) and, on the 1st of the month, "a round is ready" (once a month,
// remembered in WARM_TEXT_STATE). --dry-run: the app reads only and says
// what it would send; nothing is written or sent.
const WARM_TEXT_STATE = path.join(__dirname, ".campaign-warm-text-state.json")
const MC_BASE_URL = (process.env.MC_BASE_URL || "https://mission-control-three-chi.vercel.app").trim().replace(/\/$/, "")
// Warm email (2026-12-07): the monthly email to warm agents (card ladder C)
// from ryan@lrghomesoffers.com. Ryan approves each round
// (scripts/warm-email.mjs approve); this pass sends the approved rows due
// today, spread over 9 AM–5 PM Pacific. Table warm_emails.
async function warmEmailPass() {
  const out = await runWarmEmailSend({ dryRun, log })
  if (out.note) log(`warm email pass: ${out.note}`)
  const failed = (out.skipped ?? []).filter((s) => /^send failed/.test(s.why))
  if (failed.length && !dryRun) await telegram(`⚠️ Warm email: ${failed.length} send(s) failed — ${failed.map((f) => `${f.email}: ${f.why}`).join(" · ").slice(0, 600)}`)
}

// 2026-12-10 (Ryan: "emails should be automatic"): a card that becomes C
// joins the running month's warm email by itself, approved, once a day.
async function warmAutoJoinPass() {
  const out = await runWarmAutoJoin({ dryRun, log })
  if (out.note) log(`warm autojoin: ${out.note}`)
}

// 2026-12-10 (Ryan): Friday morning, 10 random warm emails from the week, as
// one PDF on the campaign bot, so he can read what's going out.
async function warmSamplePass() {
  const out = await runWarmWeeklySample({ dryRun })
  if (out.note) { log(`warm sample: ${out.note}`); return }
  if (dryRun) { log(`would telegram the warm sample: ${out.file}`); return }
  await telegramDocument(out.file, out.caption)
}

async function warmTextPass() {
  const secret = (process.env.REPLY_INTERNAL_SECRET || process.env.MC_PASSWORD || "").trim()
  if (!secret) throw new Error("no shared secret in env (REPLY_INTERNAL_SECRET / MC_PASSWORD)")
  const res = await fetch(`${MC_BASE_URL}/api/crms/warm-texts/tick`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-reply-secret": secret },
    body: JSON.stringify({ dryRun }),
    signal: AbortSignal.timeout(100_000),
  })
  const out = await res.json().catch(() => null)
  if (!res.ok || !out) throw new Error(`tick HTTP ${res.status}${out?.error ? `: ${out.error}` : ""}`)
  for (const s of out.sent ?? []) log(`warm text sent to ${s.name} (${s.route})`)
  for (const s of out.skipped ?? []) log(`warm text to ${s.name} ${dryRun ? "would be skipped" : "skipped"}: ${s.why}`)
  for (const w of out.wouldSend ?? []) log(`would send warm text to ${w.name} (${w.route}): ${w.text}`)
  if (out.note) log(`warm text pass: ${out.note}`)
  for (const h of out.held ?? []) {
    const text = `✋ Warm text to <b>${escHtml(h.name)}</b> was held, not sent: you have been in touch with them since you approved it. It is back in Relationships → Text round: read it again, then approve or skip.`
    if (dryRun) log(`would telegram: ${text.replace(/<[^>]+>/g, "")}`)
    else await telegram(text)
  }
  for (const f of out.failed ?? []) {
    const text = `⚠️ Warm text to <b>${escHtml(f.name)}</b> did not send: ${escHtml(f.error)}. It shows as "did not send" in Relationships → Text round; approve it there to try again.`
    if (dryRun) log(`would telegram: ${text.replace(/<[^>]+>/g, "")}`)
    else if (f.alerted) log(`warm text to ${f.name} failed (already alerted by the business-card line): ${f.error}`)
    else await telegram(text)
  }
  if (out.nudge) {
    let state = {}
    try { state = JSON.parse(fs.readFileSync(WARM_TEXT_STATE, "utf-8")) } catch { /* first run */ }
    if (state.nudged === out.nudge.round) return
    if (dryRun) { log(`would telegram: ${out.nudge.text}`); return }
    await telegram(escHtml(out.nudge.text))
    fs.writeFileSync(WARM_TEXT_STATE, JSON.stringify({ ...state, nudged: out.nudge.round }))
  }
}

// ---------- SEND pass ----------
// One-click unsubscribe (RFC 8058, 2026-08-06 deliverability work): the POST
// target writes straight to the master DNC.
// Auth + MIME live in scripts/campaign-gmail.mjs (shared with the test-batch
// sender): DWD for every Workspace mailbox.
// List-Unsubscribe headers are OFF on every touch by default (Ryan,
// 2026-09-24). The 2026-08-21 test showed the headers alone flip Primary →
// Promotions, and the goal of the two-domain stack is Primary placement; the
// body's "reply remove" line is the opt-out (Google only requires the
// one-click header above 5,000/day; CAN-SPAM needs a working opt-out, not a
// header). Set CAMPAIGN_UNSUB_HEADERS=1 to put them back on every touch —
// do that if Postmaster ever shows a spam rate above 0.1% (complaints hurt
// more than Promotions does).
// One authenticated client per sender, minted lazily (DWD token per mailbox).
const UNSUB_HEADERS = process.env.CAMPAIGN_UNSUB_HEADERS === "1"
const gmailClients = new Map()
async function gmailClient(sender) {
  if (!gmailClients.has(sender.email)) gmailClients.set(sender.email, await gmailClientFor(sender.email))
  return gmailClients.get(sender.email)
}

async function loadRamp() {
  if (!SENDERS.length) throw new Error("no enabled sender — populate config/campaign-senders.json (CAMPAIGN_SENDERS can only narrow it)")
  await loadAutoSend()
  const states = await loadSenderStates(sb, SENDERS)
  for (const s of SENDERS) {
    let st = states.get(s.email)
    // An engine pause carries an expiry (gates.autoPauseHours). Once it has
    // lapsed the sender resumes here — before draft/send/health read the
    // state — so every pass agrees. Ryan's manual pauses have no expiry.
    if (st.paused && !isSenderPaused(st)) {
      const was = pauseLabel(st)
      st = withResume(st, { by: "engine", note: `pause expired: ${st.paused_reason ?? ""}` })
      if (!dryRun) {
        st = await saveSenderState(sb, s.email, st)
        await telegram(`▶️ <b>${escHtml(s.label)}</b> ${escHtml(s.email)} resumed — its ${escHtml(was ?? "")} pause expired. Sends pick up on the next pass at ${capFor(s, st)}/day.`)
      } else log(`would resume ${s.email}: pause expired (${was})`)
    }
    SENDER_STATE.set(s.email, st)
    log(`sender ${s.email} [${s.role}${s.legacy ? ", legacy env fallback" : ""}]: step ${st.step} → cap ${capFor(s, st)}/day (ladder ${s.ramp.join("→")}, ceiling ${s.ceiling}), healthy days ${st.healthy_days}${st.held_reason ? ` (held: ${st.held_reason})` : ""}${isSenderPaused(st) ? ` PAUSED: ${pauseLabel(st)}` : ""}`)
  }
}

// ---- Phase B guardrails: pause flag (shared with Telegram "pause campaign") ----
// The GLOBAL pause is Ryan's kill switch ("pause campaign") — every sender
// stops. Engine-detected trouble pauses ONE sender (below) so the other
// domain keeps its consistency streak (item 3, 2026-09-05).
async function getPause() {
  const { data } = await sb.from("campaign_settings").select("value").eq("key", "pause").maybeSingle()
  const v = data?.value ?? {}
  if (v.paused && v.until && new Date(v.until).getTime() < Date.now()) return { paused: false }
  return v
}

/**
 * Per-sender auto-pause: persist the pause on the sender's state row, tell
 * Ryan once, and hand back the state. Dry runs log the decision and touch
 * nothing (no DB write, no Telegram).
 */
async function pauseSender(s, reason, { hours = SENDER_CFG.gates.autoPauseHours ?? 48, why = "" } = {}) {
  let st = withPause(SENDER_STATE.get(s.email), { reason, by: "engine", hours })
  if (dryRun) {
    log(`would AUTO-PAUSE ${s.email} for ${hours}h: ${reason}`)
    SENDER_STATE.set(s.email, st)
    return st
  }
  st = await saveSenderState(sb, s.email, st)
  SENDER_STATE.set(s.email, st)
  log(`AUTO-PAUSED ${s.email} for ${hours}h: ${reason}`)
  const others = SENDERS.filter((o) => o.email !== s.email && !isSenderPaused(SENDER_STATE.get(o.email))).map((o) => o.label)
  await telegram(
    `⏸ <b>${escHtml(s.label)}</b> ${escHtml(s.email)} AUTO-PAUSED ${hours}h: ${escHtml(reason)}.${why ? ` ${escHtml(why)}` : ""}\n` +
      `${others.length ? `${escHtml(others.join(", "))} keeps sending.` : "No other sender is active."} Its approved emails stay queued. Reply "resume ${escHtml(s.label)}" to override after checking, or "pause ${escHtml(s.label)}" to hold it past the expiry.`
  )
  return st
}
/**
 * Day-stop (autopilot brief, Task 3): this sender sends nothing more today
 * and resumes by itself on the next weekday — a softer brake than the 48 h
 * pause, for the 2nd-bounce / ≥ 2% line. The health pass reads it as yellow
 * (hold), never red. Dry runs log the decision and touch nothing.
 */
async function dayStopSender(s, reason) {
  const day = ptToday()
  let st = withDayStop(SENDER_STATE.get(s.email), { day, reason })
  if (dryRun) {
    log(`would DAY-STOP ${s.email} (${day}): ${reason}`)
    SENDER_STATE.set(s.email, st)
    return st
  }
  st = await saveSenderState(sb, s.email, st)
  SENDER_STATE.set(s.email, st)
  log(`DAY-STOPPED ${s.email} (${day}): ${reason}`)
  await telegram(`🛑 <b>${escHtml(s.label)}</b> ${escHtml(s.email)} day-stopped: ${escHtml(reason)}. Nothing more from it today; it resumes on the next weekday. Its approved emails stay queued.`)
  return st
}

/**
 * Every-cycle guardrails for one sender (autopilot brief, Tasks 2 + 3):
 * the bounce breaker (day-stop / red) and the floored remove tripwire
 * (yellow "check the copy" / red day-stop + re-gate). `tm` is today's
 * per-sender metrics from senderMetricsRange(). Each level alerts once per
 * day (sender state `copy_trip`); red escalates after a yellow. Returns the
 * (possibly updated) sender state.
 */
async function guardSender(s, tm) {
  const today = ptToday()
  let st = SENDER_STATE.get(s.email)
  const brk = bounceBreaker(tm, SENDER_CFG.gates)
  if (brk.level === "red" && !isSenderPaused(st)) {
    st = await pauseSender(s, brk.text, { why: "Check the list before resuming — July died on day-one bounces." })
  } else if (brk.level === "day_stop" && !isDayStopped(st, today) && !isSenderPaused(st)) {
    st = await dayStopSender(s, brk.text)
  }
  const rt = removeTripwire(tm, SENDER_CFG.gates)
  const already = st?.copy_trip?.day === today ? st.copy_trip.level : "none"
  const rank = { none: 0, yellow: 1, red: 2 }
  if (rank[rt.level] > rank[already]) {
    const copy = describeRemovedSends(tm.unsubDetails)
    const touches = touchesOfRemoves(tm.unsubDetails)
    if (rt.level === "red") {
      if (!isDayStopped(st, today) && !isSenderPaused(st)) st = await dayStopSender(s, `copy tripwire: ${rt.text}`)
      for (const t of touches.length ? touches : [1]) await regateTouch(t, `${s.label}: ${rt.text}`)
      const text = `🧯 <b>${escHtml(s.label)}</b> copy tripwire RED — ${escHtml(rt.text)}. Day-stopped and ${escHtml((touches.length ? touches : [1]).map((t) => `T${t}`).join("/"))} re-gated. Removed sends: ${escHtml(copy || "—")}`
      if (dryRun) log(`would telegram: ${text.replace(/<[^>]+>/g, "")}`)
      else await telegram(text)
    } else {
      const text = `🟡 <b>${escHtml(s.label)}</b> check the copy — ${escHtml(rt.text)}. Rung held today. Removed sends: ${escHtml(copy || "—")}`
      if (dryRun) log(`would telegram: ${text.replace(/<[^>]+>/g, "")}`)
      else await telegram(text)
    }
    st = { ...st, copy_trip: { day: today, level: rt.level, touches } }
    if (!dryRun) st = await saveSenderState(sb, s.email, st)
    SENDER_STATE.set(s.email, st)
  }
  return st
}
const THROTTLE_RE = /\b429\b|rate ?limit|quota|too many|user-rate|backend error|temporarily/i
// A DWD/OAuth failure means no mail can leave this mailbox at all (the
// Aug-28 token death failed every approved row, one by one, for four days).
const AUTH_FAIL_RE = /invalid_grant|unauthorized_client|invalid_client|unauthorized|forbidden|\b40[13]\b|precondition check failed|delegation denied|mail service not enabled/i

async function sendPass() {
  // Postal-address gate removed 2026-07-18 by Ryan's explicit call (list is
  // known colleagues; he accepts the CAN-SPAM exposure — advised, decision
  // logged in the brief). The opt-out line in every signature stays.
  // Weekend is a hard guard for everyone (Ryan: M-F only), --now excepted.
  const weekday = laWeekdayNow()
  if (!nowOverride && !isSendDay(weekday)) {
    log(`not a send day (${weekday}) — sends hold until the next send day`)
    return
  }
  // The 9:00-16:30 window applies to UNSCHEDULED approvals only. A row with
  // an explicit scheduled_for (Ryan picked the time) sends at that time even
  // outside the window — an explicit choice beats the default. (2026-07-21)
  const hour = laHourNow()
  const inWindow = hour >= WINDOW.startHour && hour <= WINDOW.endHour

  // Phase B guardrails (2026-08-21)
  const pause = await getPause()
  if (pause.paused) {
    log(`PAUSED (${pause.reason ?? "manual"}${pause.until ? ` until ${pause.until}` : ""}) — no sends`)
    return
  }
  await respreadStaleApprovals()
  const sentToday = await countToday("campaign_sends", "sent_at", { status: ["sent"] })
  // Per-sender guardrails before any send (item 3 + autopilot brief Tasks
  // 2/3): today's bounces and removes are attributed to the mailbox that
  // sent the contact's latest touch. The bounce breaker day-stops or pauses
  // THAT sender only; the remove tripwire holds / day-stops + re-gates. The
  // same functions run at the 5:15 PM health pass, so intraday and
  // end-of-day agree.
  const todayStart = new Date(`${ptToday()}T00:00:00-07:00`).toISOString()
  const todayBySender = await senderMetricsRange(todayStart, new Date().toISOString())
  // Per-sender budgets: each mailbox sends up to ITS ramp cap for the day.
  // lrghomes.com mailboxes stay refused for cold sends (spam-flagged domain,
  // 2026-08-21) unless CAMPAIGN_ALLOW_DOMAIN_COLD is set — the guard is per
  // sender, so the new domains are never blocked by it.
  const budgets = new Map()
  const notes = []
  for (const s of SENDERS) {
    if (/@lrghomes\.com$/i.test(s.email) && !process.env.CAMPAIGN_ALLOW_DOMAIN_COLD) {
      log(`REFUSING ${s.email}: cold sends from lrghomes.com are disabled (set CAMPAIGN_ALLOW_DOMAIN_COLD=1 to override)`)
      await opsTelegram(`⛔ Campaign send pass skipped ${s.email}: lrghomes.com cold sends are disabled. Fix config/campaign-senders.json.`)
      budgets.set(s.email, 0)
      continue
    }
    const tm = todayBySender.get(s.email) ?? { sent: 0, bounces: 0, unsubs: 0, bouncesFirstHour: 0, unsubDetails: [] }
    const st = await guardSender(s, tm)
    if (isSenderPaused(st)) { budgets.set(s.email, 0); notes.push(`${s.label} PAUSED (${pauseLabel(st)})`); continue }
    if (isDayStopped(st, ptToday())) { budgets.set(s.email, 0); notes.push(`${s.label} DAY-STOP (${st.day_stop?.reason ?? ""})`); continue }
    const cap = senderCap(s)
    budgets.set(s.email, Math.max(0, cap - tm.sent))
    notes.push(`${s.label} ${tm.sent}/${cap}${tm.bounces ? ` (${tm.bounces} bounced)` : ""}${tm.unsubs ? ` (${tm.unsubs} removes)` : ""}`)
  }
  let budget = Math.max(0, Math.min(TOTAL_SEND_CEILING - sentToday, [...budgets.values()].reduce((a, b) => a + b, 0)))
  if (limit !== null) budget = Math.min(budget, limit)
  log(`send pass: ${sentToday} sent today (${notes.join(", ")}), budget ${budget}, ${inWindow ? "in-window" : "OUT of window"}`)
  if (budget === 0) return

  const nowIso = new Date().toISOString()
  // Eligible = approved AND (no schedule OR its scheduled time has arrived).
  // Fetched with headroom: a row whose sender is out of budget is skipped,
  // not consumed, so it can't starve the other mailbox's slots.
  const { data: eligible, error } = await sb
    .from("campaign_sends")
    .select("id, contact_id, touch_number, subject, body, status, scheduled_for, variant, body_hash, sender")
    .eq("status", "approved")
    .or(`scheduled_for.is.null,scheduled_for.lte.${nowIso}`)
    .order("approved_at", { ascending: true })
    .limit(Math.max(budget * 3, 50))
  if (error) throw new Error(`approved fetch: ${error.message}`)
  // Unscheduled rows need the send window; scheduled-due rows bypass it.
  const approved = (eligible ?? []).filter((r) => nowOverride || r.scheduled_for || inWindow)
  if (approved.length === 0) {
    log(inWindow ? "nothing approved + due to send" : "outside window — no scheduled sends due")
    return
  }

  // Auth preflight per sender that is about to send: mint its Gmail client
  // ONCE up front. A dead token/grant pauses that sender (and alerts) instead
  // of failing every approved row one by one. Runs in dry-run too — minting
  // a token sends nothing, and it is the live proof the mailbox can send.
  for (const s of SENDERS) {
    if ((budgets.get(s.email) ?? 0) <= 0) continue
    if (!approved.some((r) => (r.sender ? senderByEmail(r.sender) : SENDER_CFG.workhorse)?.email === s.email)) continue
    try {
      await gmailClient(s)
      log(`auth ok: ${s.email}`)
    } catch (e) {
      const msg = e?.response?.data?.error_description || e?.response?.data?.error || e?.message || String(e)
      await pauseSender(s, `Gmail auth failed: ${String(msg).slice(0, 120)}`, { why: `Run node scripts/check-dwd-scopes.mjs ${s.email}.` })
      budgets.set(s.email, 0)
    }
  }
  if ([...budgets.values()].every((b) => b <= 0)) { log("every sender is paused or out of budget — nothing to send"); return }

  const sets = await fetchSuppressionSets()
  const lanes = await fetchLaneIndex(sb)
  // Free DNS backstop (Task 4): MX / A for the recipient domain, cached per
  // domain per PT day; no_mx fails the row and suppresses the contact. A
  // 2 s timeout or resolver trouble is a pass — never block on DNS latency.
  const dnsCache = readDnsCache(ptToday())
  let sent = 0
  let failed = 0
  let noMx = 0
  for (const row of approved) {
    if (sent >= budget) break
    // A row minted for a mailbox that is no longer enabled waits (stays
    // approved) rather than quietly going out from another domain.
    const sender = row.sender ? senderByEmail(row.sender) : SENDER_CFG.workhorse
    if (!sender) { log(`holding ${row.id}: its sender ${row.sender} is not enabled`); continue }
    if ((budgets.get(sender.email) ?? 0) <= 0) continue
    const { data: contact, error: cErr } = await sb
      .from("campaign_contacts")
      .select("id, name, first_name, email, alt_emails, phone, alt_phones, relationship_id, status, touch_number, gmail_thread_id")
      .eq("id", row.contact_id)
      .single()
    if (cErr || !contact) {
      await markFailed(row, `contact fetch failed: ${cErr?.message ?? "missing"}`)
      failed++
      continue
    }
    // Send-time safety re-checks
    if (contact.status !== "active" || isSuppressed(contact, sets)) {
      if (!dryRun) await sb.from("campaign_sends").update({ status: "skipped", error: `contact ${contact.status}${isSuppressed(contact, sets) ? " + suppressed" : ""} at send time` }).eq("id", row.id)
      log(`skipped ${contact.email}: ${contact.status}/suppression at send time`)
      continue
    }
    // The card decides, re-checked at send time: a card sorted to A/B/C, let
    // go or do-not-contact after this row was queued stops it here.
    const lane = laneOf(contact, lanes)
    if (lane.lane !== "cold") {
      if (!dryRun) await sb.from("campaign_sends").update({ status: "skipped", error: `card: ${lane.why}` }).eq("id", row.id)
      log(`skipped ${contact.email}: card says ${lane.why}`)
      continue
    }
    const dnsCheck = await checkRecipientDomain(contact.email, { cache: dnsCache, persist: !dryRun })
    if (dnsBlocks(dnsCheck.status)) {
      await markFailed(row, "no_mx")
      await suppressContact(contact, { source: "dns_no_mx", reason: `no MX and no A record for ${dnsCheck.domain}` })
      failed++
      noMx++
      continue
    }
    const to = redirectTo ?? contact.email
    if (dryRun) {
      log(`would send T${row.touch_number} from ${sender.email}${sender.replyTo ? ` (reply-to ${sender.replyTo})` : ""} → ${to} "${row.subject}"${dnsCheck.status === "unknown" ? " (dns unknown → pass)" : ""}`)
      sent++
      budgets.set(sender.email, budgets.get(sender.email) - 1)
      continue
    }
    // Never send a body that already went out (unique index backs this up).
    if (row.body_hash) {
      const { data: dupe } = await sb.from("campaign_sends").select("id").eq("body_hash", row.body_hash).eq("status", "sent").neq("id", row.id).limit(1)
      if (dupe?.length) {
        await markFailed(row, `duplicate body (hash matches sent ${dupe[0].id})`)
        failed++
        continue
      }
    }
    try {
      const gmail = await gmailClient(sender)
      const msg = await sendCampaignMessage(gmail, {
        from: sender.email,
        to,
        subject: row.subject,
        body: row.body,
        contactId: row.contact_id,
        unsubHeaders: UNSUB_HEADERS,
        extraHeaders: sender.replyTo ? [`Reply-To: ${sender.replyTo}`] : [],
      })
      const nowIso = new Date().toISOString()
      await sb.from("campaign_sends").update({
        status: "sent",
        sent_at: nowIso,
        gmail_message_id: msg.id ?? null,
        gmail_thread_id: msg.threadId ?? null,
        sender: sender.email,
      }).eq("id", row.id)
      const offset = nextOffsetDays(row.touch_number)
      await sb.from("campaign_contacts").update({
        touch_number: row.touch_number,
        last_sent_at: nowIso,
        gmail_thread_id: msg.threadId ?? contact.gmail_thread_id,
        next_touch_at: offset === null ? null : new Date(Date.now() + offset * 86_400_000).toISOString(),
        updated_at: nowIso,
      }).eq("id", contact.id)
      await sb.from("campaign_events").insert({
        contact_id: contact.id,
        kind: "email_out",
        body: `T${row.touch_number}${row.variant ? ` [${row.variant}]` : ""}: ${row.subject}`,
        occurred_at: nowIso,
        raw: { mailbox: sender.email, variant: row.variant ?? null, send_id: row.id },
      })
      sent++
      budgets.set(sender.email, budgets.get(sender.email) - 1)
      log(`sent T${row.touch_number} from ${sender.email} → ${to}`)
    } catch (e) {
      const m = e?.message ?? String(e)
      await markFailed(row, m)
      failed++
      // Throttle or auth trouble pauses THIS sender; the other mailbox's
      // rows in this pass still go out.
      if (THROTTLE_RE.test(m)) {
        await pauseSender(sender, `Gmail throttle: ${m.slice(0, 120)}`, { why: "Remaining approved emails stay queued." })
        budgets.set(sender.email, 0)
      } else if (AUTH_FAIL_RE.test(m)) {
        await pauseSender(sender, `Gmail auth failed mid-pass: ${m.slice(0, 120)}`, { why: `Run node scripts/check-dwd-scopes.mjs ${sender.email}.` })
        budgets.set(sender.email, 0)
      }
      if ([...budgets.values()].every((b) => b <= 0)) break
    }
    await sleep(3000 + Math.random() * 7000)
  }
  log(`send pass done: ${sent} sent, ${failed} failed${noMx ? ` (${noMx} no_mx — suppressed)` : ""}`)
  if (noMx && !dryRun) bumpHealthCounter("dns_no_mx", noMx)
  if (failed > noMx) await opsTelegram(`⚠️ Campaign: <b>${failed - noMx}</b> send failures this pass — check campaign_sends.error`)
}

/**
 * Safety net (autopilot brief, Task 8): approved rows whose scheduled_for is
 * before today's 07:00 PT (an approval after the window kept that day's
 * minute, or the engine was down) get a fresh random minute in the next
 * window ahead instead of bursting at 7:00–7:20. Runs at the top of every
 * send pass; dry runs only count.
 */
async function respreadStaleApprovals() {
  const now = new Date()
  // Stale = scheduled before today's PT midnight (a window that already
  // closed). A slot earlier today but before 07:00 is an explicit choice
  // (sendPass: "an explicit choice beats the default") and is left alone.
  const ptMidnightIso = new Date(new Date(windowStartIso(now)).getTime() - WINDOW.startHour * 3_600_000).toISOString()
  const { data: stale, error } = await sb.from("campaign_sends").select("id, scheduled_for").eq("status", "approved").lt("scheduled_for", ptMidnightIso).order("scheduled_for", { ascending: true }).limit(500)
  if (error) throw new Error(`stale approvals fetch: ${error.message}`)
  if (!stale?.length) return 0
  if (dryRun) { log(`would respread ${stale.length} approved row(s) with a stale scheduled_for (oldest ${stale[0].scheduled_for}) into the next window ahead`); return stale.length }
  for (const r of stale) {
    const slot = respreadSlot(now)
    await sb.from("campaign_sends").update({ scheduled_for: slot }).eq("id", r.id).eq("status", "approved")
  }
  log(`respread ${stale.length} approved row(s) with a stale scheduled_for (oldest ${stale[0].scheduled_for}) into the next window ahead`)
  return stale.length
}

async function markFailed(row, err) {
  log(`FAILED send ${row.id}: ${err}`)
  if (!dryRun) await sb.from("campaign_sends").update({ status: "failed", error: err }).eq("id", row.id)
}

// ---------- VERIFY pass (MillionVerifier, autopilot brief Task 5) ----------
// Once per weekday morning BEFORE the mint (so the day's drafts come from a
// verified pool): every active, non-suppressed contact due within 7 days
// whose verdict is missing, > 30 days old, or "unknown" ≥ 7 days old —
// soonest-due first, at most VERIFY_DAILY_MAX a day, the rest tomorrow.
// Verdicts land on campaign_contacts (verified_at / verify_result /
// verify_reason / verify_accept_all); undeliverable → suppressed as
// "verify_undeliverable" with status "invalid"; a second "unknown" →
// "verify_unknown". Catch-all is a property of the domain and never filters.
// Needs MILLIONVERIFIER_API_KEY in .env.local (the engine reads it itself;
// the launchd plist carries no EnvironmentVariables); without it the pass
// logs one line and the draft rule simply sees no verdicts.
const VERIFY_STATE = path.join(__dirname, ".campaign-verify-state.json")

async function getVerifyRequired() {
  const { data } = await sb.from("campaign_settings").select("value").eq("key", "verify_required").maybeSingle()
  return data?.value?.enabled === true
}

function verifyRanToday() {
  try { return JSON.parse(fs.readFileSync(VERIFY_STATE, "utf-8")).last === ptToday() } catch { return false }
}

/** Fetch active contacts with an email (optionally only those due within `horizonDays`), paged. */
async function fetchVerifyPool({ horizonDays = null, domains = null } = {}) {
  const out = []
  for (let from = 0; ; from += 1000) {
    let q = sb.from("campaign_contacts").select("id, name, email, alt_emails, phone, alt_phones, relationship_id, status, touch_number, next_touch_at, verified_at, verify_result, verify_reason, verify_accept_all").eq("status", "active").not("email", "is", null)
    if (horizonDays !== null) q = q.lte("next_touch_at", new Date(Date.now() + horizonDays * 86_400_000).toISOString())
    if (domains?.length) q = q.or(domains.map((d) => `email.ilike.%@${d}`).join(","))
    const { data, error } = await q.order("next_touch_at", { ascending: true }).order("id", { ascending: true }).range(from, from + 999)
    if (error) throw new Error(`verify pool fetch: ${error.message}`)
    out.push(...(data ?? []))
    if (!data || data.length < 1000 || out.length >= 10000) break
  }
  return out
}

/** Write one verdict to the contact and act on it. Returns the action taken. */
async function applyVerdict(c, v) {
  const act = verifyAction(v)
  const patch = { verified_at: v.checked_at, verify_result: v.result, verify_reason: v.reason, verify_accept_all: v.accept_all, updated_at: new Date().toISOString() }
  const line = `${c.email} → ${v.result}${v.accept_all ? " (accept_all)" : ""} [${v.reason}${v.sendex !== null ? `, sendex ${v.sendex}` : ""}] → ${act.bucket}`
  if (act.bucket === "risky") log(`verify: ${line} — eligible, reason logged`)
  if (dryRun) { log(`verify (dry): ${line}`); return act.bucket }
  const { error } = await sb.from("campaign_contacts").update(patch).eq("id", c.id)
  if (error) throw new Error(`verify write (${c.email}): ${error.message}`)
  if (act.action === "suppress") {
    await suppressContact(c, { source: act.source, reason: `verifier ${v.result}: ${v.reason}`, status: act.status })
    return act.bucket
  }
  if (act.action === "hold" && unknownTwice(c, v)) {
    await suppressContact(c, { source: "verify_unknown", reason: `verifier unknown twice (${c.verify_reason ?? "?"} then ${v.reason})` })
    return "unknown_suppressed"
  }
  return act.bucket
}

async function verifyPass() {
  const apiKey = process.env[VERIFIER_ENV]
  if (!apiKey) {
    if (verifyOnly) throw new Error(`${VERIFIER_ENV} is not set — add it to .env.local`)
    log(`verify: ${VERIFIER_ENV} unset — pass skipped (the draft rule sees no verdicts)`)
    return
  }
  const keyNote = isSandboxKey(apiKey) ? " (SANDBOX key — canned results, no credits)" : ""
  if (verifyDomains) return verifyDomainsRun(apiKey, keyNote)
  if (verifyUnknowns) return verifyUnknownsRun(apiKey, keyNote)
  if (!verifyAll) {
    const wd = laWeekdayNow()
    if (!args.includes("--verify-now")) {
      if (!isSendDay(wd)) return
      if (laHourNow() >= MINT_HOUR) { log("verify: after the mint hour — the morning pass waits for tomorrow"); return }
      if (verifyRanToday()) return
    }
  }
  const sets = await fetchSuppressionSets()
  const pool = await fetchVerifyPool({ horizonDays: verifyAll ? null : 7 })
  // Only people the campaign may actually email get checked (2026-12-06):
  // no verifier credits spent on do-not-contact, let-go, A/B or warm cards.
  const verifyLanes = await fetchLaneIndex(sb)
  let candidates = selectVerifyCandidates(pool, { all: verifyAll, suppressedEmails: sets.emails }).filter((c) => laneOf(c, verifyLanes).lane === "cold")
  const cap = verifyAll ? (limit ?? Infinity) : Math.min(VERIFY_DAILY_MAX, limit ?? Infinity)
  const deferred = Math.max(0, candidates.length - (Number.isFinite(cap) ? cap : candidates.length))
  if (Number.isFinite(cap)) candidates = candidates.slice(0, cap)
  log(`verify${verifyAll ? " --verify-all" : ""}${keyNote}: ${pool.length} in pool, ${candidates.length} to verify now${deferred ? ` (${deferred} deferred to the next pass, VERIFY_DAILY_MAX ${VERIFY_DAILY_MAX})` : ""}${dryRun ? " — DRY RUN, nothing written" : ""}`)
  if (!candidates.length) { if (!verifyAll && !dryRun) fs.writeFileSync(VERIFY_STATE, JSON.stringify({ last: ptToday(), verified: 0 })); return }
  const rows = []
  const tally = {}
  let balance = null
  try {
    await verifyMany(candidates, {
      apiKey,
      onResult: async (c, v) => {
        rows.push({ email: c.email, verdict: v })
        if (v.balance !== null && v.balance !== undefined) balance = v.balance
        const bucket = await applyVerdict(c, v)
        tally[bucket] = (tally[bucket] || 0) + 1
      },
    })
  } catch (e) {
    if (e instanceof VerifierAuthError) {
      const text = `⚠️ MillionVerifier stopped the verify pass after ${rows.length}: ${e.message}. ${e.status === 403 ? "Top up the credit pack, then rerun." : `Check ${VERIFIER_ENV} in .env.local.`}`
      if (dryRun) log(`would telegram: ${text}`)
      else await opsTelegram(escHtml(text))
      // The scheduled pass must not retry (and re-alert) every 20-minute
      // cycle until the mint hour: mark today as run and stop quietly. The
      // CLI runs (--verify-all / --verify-now) still surface the error.
      if (!verifyAll && !verifyOnly && !args.includes("--verify-now")) {
        if (!dryRun) fs.writeFileSync(VERIFY_STATE, JSON.stringify({ last: ptToday(), verified: rows.length, error: e.message }))
        log(`verify: stopped by the vendor (${e.message}) — pass marked done for today`)
        return
      }
    }
    throw e
  }
  const summary = summarizeVerification(rows)
  const text = `🔎 MillionVerifier ${verifyAll ? "first pass" : "morning pass"}${keyNote}: ${summaryLine(summary)}${deferred ? `\n${deferred} more deferred to the next pass.` : ""}${balance !== null ? `\nCredits left: ${balance}` : ""}${tally.unknown_suppressed ? `\n${tally.unknown_suppressed} suppressed after a second unknown.` : ""}`
  log(text.replace(/\n/g, " · "))
  if (!dryRun) {
    bumpHealthCounter("verified", rows.length)
    if (summary.counts.undeliverable) bumpHealthCounter("verify_undeliverable", summary.counts.undeliverable)
    if (!verifyAll) fs.writeFileSync(VERIFY_STATE, JSON.stringify({ last: ptToday(), verified: rows.length }))
  }
  // The one-time first pass is a Ryan-facing event (catch-all share decides
  // the credit pack); the morning pass is machinery — only its undeliverables
  // are worth a line.
  if (verifyAll) {
    if (dryRun) log(`would telegram: ${text}`)
    else await telegram(escHtml(text))
  } else if (summary.counts.undeliverable && !dryRun) {
    await telegram(escHtml(`🔎 Verify: ${summary.counts.undeliverable} undeliverable parked as invalid (of ${rows.length} checked) — they would have bounced.`))
  }
}

/** --verify-domains a.com,b.com: one active contact per domain → accept_all flag (the catch-all survey). */
async function verifyDomainsRun(apiKey, keyNote) {
  const pool = await fetchVerifyPool({ domains: verifyDomains })
  const picks = []
  for (const d of verifyDomains) {
    const c = pool.find((x) => String(x.email).toLowerCase().endsWith(`@${d}`))
    if (c) picks.push(c)
    else log(`verify-domains: no active contact at ${d} — skipped`)
  }
  log(`verify --verify-domains${keyNote}: ${picks.length}/${verifyDomains.length} domains have an active contact${dryRun ? " — DRY RUN, nothing written" : ""}`)
  const pad = (v, n) => String(v ?? "").padEnd(n)
  console.log(`  ${pad("domain", 28)}${pad("accept_all", 12)}${pad("result", 15)}${pad("reason", 22)}sendex`)
  await verifyMany(picks, {
    apiKey,
    onResult: async (c, v) => {
      console.log(`  ${pad(String(c.email).split("@")[1], 28)}${pad(v.accept_all ? "YES" : "no", 12)}${pad(v.result, 15)}${pad(v.reason, 22)}${v.sendex ?? "—"}`)
      await applyVerdict(c, v)
    },
  })
}

/** --verify-unknowns[=timeoutS]: every active "unknown" again, slower vendor timeout, verdicts refreshed in place. */
async function verifyUnknownsRun(apiKey, keyNote) {
  const sets = await fetchSuppressionSets()
  const pool = (await fetchVerifyPool()).filter((c) => c.verify_result === "unknown" && !sets.emails.has(String(c.email).trim().toLowerCase()))
  const picks = limit !== null ? pool.slice(0, limit) : pool
  log(`verify --verify-unknowns${keyNote}: ${picks.length} unknown${picks.length === 1 ? "" : "s"} to re-check at timeout ${verifyUnknownsTimeoutS}s${dryRun ? " — DRY RUN, nothing written" : ""}`)
  if (!picks.length) return
  const rows = []
  const before = {}
  for (const c of picks) before[c.verify_reason ?? "unknown"] = (before[c.verify_reason ?? "unknown"] || 0) + 1
  let balance = null
  await verifyMany(picks, {
    apiKey,
    timeoutS: verifyUnknownsTimeoutS,
    onResult: async (c, v) => {
      rows.push({ email: c.email, verdict: v })
      if (v.balance !== null && v.balance !== undefined) balance = v.balance
      await applyVerdict(c, v)
    },
  })
  const summary = summarizeVerification(rows)
  const stillUnknown = rows.filter((r) => r.verdict.result === "unknown").length
  const text = `🔎 MillionVerifier unknowns re-run (timeout ${verifyUnknownsTimeoutS}s)${keyNote}: ${rows.length} re-checked → ${summaryLine(summary)}. Still unknown: ${stillUnknown} (was ${rows.length}; previous reasons ${Object.entries(before).map(([k, v]) => `${k} ${v}`).join(", ")}).${balance !== null ? ` Credits left: ${balance}` : ""}`
  log(text)
  if (dryRun) log(`would telegram: ${text}`)
  else await opsTelegram(escHtml(text))
}

// ---------- DIGEST pass ----------
// One visible receipt per batch instead of silence (Ryan, 2026-07-22:
// "bounces + no Telegram = looks broken every day"). Any bounce events
// since the last digest → ONE summary message. Watermark lives in a
// local state file so the 20-min launchd cadence can't double-report.
const DIGEST_STATE = path.join(__dirname, ".campaign-digest-state.json")

function escHtml(t) {
  return String(t).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
}

async function digestPass() {
  if (dryRun) { log("digest: skipped (dry run)"); return }
  let since = new Date(Date.now() - 24 * 3600_000).toISOString()
  try {
    since = JSON.parse(fs.readFileSync(DIGEST_STATE, "utf-8")).last
  } catch {
    // first run — default to 24h back
  }
  const nowIso = new Date().toISOString()
  const { data: bounces, error } = await sb
    .from("campaign_events")
    .select("body, contact:campaign_contacts (name, email)")
    .eq("kind", "bounce")
    .gt("occurred_at", since)
    .order("occurred_at", { ascending: true })
  if (error) throw new Error(`digest fetch: ${error.message}`)
  if (!bounces || bounces.length === 0) {
    fs.writeFileSync(DIGEST_STATE, JSON.stringify({ last: nowIso }))
    return
  }
  const names = bounces
    .map((b) => escHtml(b.contact?.name ?? b.contact?.email ?? "unknown"))
    .join(", ")
  const sentToday = await countToday("campaign_sends", "sent_at", { status: ["sent"] })
  const { count: stillQueued } = await sb
    .from("campaign_sends")
    .select("id", { count: "exact", head: true })
    .eq("status", "approved")
  await telegram(
    `↩️ <b>${bounces.length} bounce${bounces.length === 1 ? "" : "s"}</b> from the latest batch — caught and removed automatically: ${names}\n\n📤 ${sentToday} sent today.${(stillQueued ?? 0) > 0 ? ` ⏳ ${stillQueued} still sending this batch.` : ""} Replies always alert individually the moment they arrive.`
  )
  fs.writeFileSync(DIGEST_STATE, JSON.stringify({ last: nowIso }))
  log(`digest sent: ${bounces.length} bounces`)
}

// ---------- Health monitoring (Phase B, 2026-08-21: "monitor and learn as we go") ----------
// No Postmaster Tools exist for a gmail.com sender, so we watch every signal
// we CAN see and keep a daily snapshot for trends: sent, bounces, genuine
// replies, removes/unsubs, auto-replies, send failures, lint rejections,
// pauses, and a daily CANARY (one freshly composed email to a never-opened
// inbox Ryan reads once a week for placement). Snapshots live in
// campaign_settings under health:<date> so the Friday scorecard and later
// analysis can read them back.
const HEALTH_STATE = path.join(__dirname, ".campaign-health-state.json")
function readHealthState() {
  try { return JSON.parse(fs.readFileSync(HEALTH_STATE, "utf-8")) } catch { return {} }
}
function bumpHealthCounter(key, n = 1) {
  const st = readHealthState()
  const day = ptToday()
  st[day] = st[day] || {}
  st[day][key] = (st[day][key] || 0) + n
  fs.writeFileSync(HEALTH_STATE, JSON.stringify(st))
}
/** Merge `patch` (or `patch(current)`) into the day's local health record. Re-reads first so concurrent passes never clobber each other. */
function patchHealthDay(day, patch) {
  const st = readHealthState()
  const cur = st[day] || {}
  st[day] = { ...cur, ...(typeof patch === "function" ? patch(cur) : patch) }
  fs.writeFileSync(HEALTH_STATE, JSON.stringify(st))
  return st[day]
}

async function dayMetrics(dayStr) {
  const { start, end } = ptDayBounds(dayStr)
  const cnt = async (table, col, mods, or = null) => {
    let q = sb.from(table).select("id", { count: "exact", head: true }).gte(col, start).lte(col, end)
    for (const [k, v] of Object.entries(mods)) q = Array.isArray(v) ? q.in(k, v) : v === null ? q.is(k, null) : q.eq(k, v)
    if (or) q = q.or(or)
    const { count } = await q
    return count ?? 0
  }
  const sent = await cnt("campaign_sends", "sent_at", { status: "sent" })
  const failed = await cnt("campaign_sends", "created_at", { status: "failed" })
  const bounces = await cnt("campaign_events", "occurred_at", { kind: "bounce" })
  const replies = await cnt("campaign_events", "occurred_at", { kind: "email_reply" }, GENUINE_REPLY_OR)
  const deals = await cnt("campaign_events", "occurred_at", { kind: "email_reply", triage: "deal" })
  const unsubs = await cnt("campaign_events", "occurred_at", { kind: "email_reply", triage: "unsubscribe" })
  const autoReplies = await cnt("campaign_events", "occurred_at", { kind: "email_reply", triage: ["auto_reply", "dead_mailbox"] })
  const local = readHealthState()[dayStr] || {}
  return { day: dayStr, sent, failed, bounces, replies, deals, unsubs, autoReplies, lint_rejected: local.lint_rejected || 0, dns_no_mx: local.dns_no_mx || 0, verified: local.verified || 0, verify_undeliverable: local.verify_undeliverable || 0, canary: local.canary || null }
}

/**
 * Scoreboard counts over [startIso, endIso] straight from the tables (2026-10-22).
 * Read live instead of summing stored health:<day> snapshots: the snapshots
 * before today counted replies the old way (triage null only), so a live read
 * is the backfill. startIso null = all time. Deals carry who + what for the card.
 */
async function scoreboardRange(startIso, endIso) {
  const span = (q, col) => (startIso ? q.gte(col, startIso) : q).lte(col, endIso)
  const head = () => ({ count: "exact", head: true })
  const [{ count: sent }, { count: bounces }, { count: replies }, { count: unsubs }] = await Promise.all([
    span(sb.from("campaign_sends").select("id", head()).eq("status", "sent"), "sent_at"),
    span(sb.from("campaign_events").select("id", head()).eq("kind", "bounce"), "occurred_at"),
    span(sb.from("campaign_events").select("id", head()).eq("kind", "email_reply").or(GENUINE_REPLY_OR), "occurred_at"),
    span(sb.from("campaign_events").select("id", head()).eq("kind", "email_reply").eq("triage", "unsubscribe"), "occurred_at"),
  ])
  const { data: dealRows, error } = await span(sb.from("campaign_events").select("occurred_at, ai_summary, raw, contact:campaign_contacts (name, email)").eq("kind", "email_reply").eq("triage", "deal"), "occurred_at").order("occurred_at", { ascending: true }).limit(500)
  if (error) throw new Error(`scoreboard deals: ${error.message}`)
  const deals = (dealRows ?? []).map((r) => ({ at: r.occurred_at, name: r.contact?.name ?? r.contact?.email ?? "unknown", summary: r.ai_summary ?? "", thread: r.raw?.thread_id ?? null }))
  return { sent: sent ?? 0, bounces: bounces ?? 0, replies: replies ?? 0, unsubs: unsubs ?? 0, deals }
}

/** "1 deal" / "2 deals" — the scoreboard reads as counts. */
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

/** One card line per deal reply: who, and what they offered (AI summary, trimmed). */
function dealLine(d) {
  const what = d.summary.replace(/\s+/g, " ").trim()
  return `🏠 <b>${escHtml(d.name)}</b>${what ? `: ${escHtml(what.length > 140 ? `${what.slice(0, 137)}…` : what)}` : ""}`
}

/** T1 remaining (active contacts with an email still at touch 0) and days of supply at today's caps (Task 6). */
async function t1SupplyNow() {
  const { count, error } = await sb.from("campaign_contacts").select("id", { count: "exact", head: true }).eq("status", "active").eq("touch_number", 0).not("email", "is", null)
  if (error) throw new Error(`T1 remaining count: ${error.message}`)
  const capTotal = SENDERS.filter((s) => !isSenderPaused(SENDER_STATE.get(s.email))).reduce((a, s) => a + senderCap(s), 0)
  return t1Supply({ remaining: count ?? 0, capTotal })
}

/** Sends today whose contact is on a catch-all domain (verify_accept_all) — counted, never filtered (Task 5). */
async function catchAllSentCount(startIso, endIso) {
  const ids = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from("campaign_sends").select("contact_id").eq("status", "sent").gte("sent_at", startIso).lte("sent_at", endIso).order("id", { ascending: true }).range(from, from + 999)
    if (error) throw new Error(`catch-all sends: ${error.message}`)
    ids.push(...(data ?? []).map((r) => r.contact_id).filter(Boolean))
    if (!data || data.length < 1000) break
  }
  let n = 0
  for (let i = 0; i < ids.length; i += 200) {
    const { count } = await sb.from("campaign_contacts").select("id", { count: "exact", head: true }).in("id", ids.slice(i, i + 200)).eq("verify_accept_all", true)
    n += count ?? 0
  }
  return n
}

// Per-sender metrics over [startIso, endIso]. Sends/failures carry the
// sender column; bounces/replies/unsubs are keyed by contact, so they are
// attributed to the mailbox that sent that contact's most recent touch
// (null = pre-multi-sender → workhorse). One fetch, tallied per sender.
// Also (autopilot brief): `bouncesFirstHour` (bounces within an hour of the
// sender's first send in the range — the breaker's 3-in-the-first-hour line)
// and `unsubDetails` (the copy behind each remove: touch / prompt_version /
// variant / subject, from the remove event's raw.send stamp or the
// contact's latest sent row), so the tripwire can say which copy to check.
async function senderMetricsRange(startIso, endIso) {
  const out = new Map(SENDERS.map((s) => [s.email, { sent: 0, failed: 0, bounces: 0, bouncesFirstHour: 0, replies: 0, deals: 0, unsubs: 0, autoReplies: 0, unsubDetails: [], firstSentAt: null }]))
  for (const s of SENDERS) {
    const m = out.get(s.email)
    const { count: sent } = await senderFilter(sb.from("campaign_sends").select("id", { count: "exact", head: true }).eq("status", "sent").gte("sent_at", startIso).lte("sent_at", endIso), s)
    const { count: failed } = await senderFilter(sb.from("campaign_sends").select("id", { count: "exact", head: true }).eq("status", "failed").gte("created_at", startIso).lte("created_at", endIso), s)
    const { data: first } = await senderFilter(sb.from("campaign_sends").select("sent_at").eq("status", "sent").gte("sent_at", startIso).lte("sent_at", endIso).order("sent_at", { ascending: true }).limit(1), s)
    m.sent = sent ?? 0
    m.failed = failed ?? 0
    m.firstSentAt = first?.[0]?.sent_at ?? null
  }
  const events = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from("campaign_events").select("contact_id, kind, triage, occurred_at, raw").in("kind", ["bounce", "email_reply"]).gte("occurred_at", startIso).lte("occurred_at", endIso).order("id", { ascending: true }).range(from, from + 999)
    if (error) throw new Error(`sender events: ${error.message}`)
    events.push(...(data ?? []))
    if (!data || data.length < 1000) break
  }
  const lastSend = await fetchLastSendByContact(sb, events.map((e) => e.contact_id))
  for (const e of events) {
    const last = lastSend.get(e.contact_id) ?? null
    const owner = ownerOf(last?.sender ?? null)
    const m = owner ? out.get(owner.email) : null
    if (!m) continue
    if (e.kind === "bounce") {
      // A DSN can land hours or days after the send (greylisting, deferred
      // 4.x.x retries). Charge it to the day the send went out, not the day
      // the inbox pass read it — else overnight bounces day-stop a sender
      // before it has sent anything.
      const sentAt = last?.sent_at ? new Date(last.sent_at).getTime() : NaN
      if (!(sentAt >= new Date(startIso).getTime() && sentAt <= new Date(endIso).getTime())) continue
      m.bounces++
      if (m.firstSentAt && new Date(e.occurred_at).getTime() - new Date(m.firstSentAt).getTime() <= 3_600_000) m.bouncesFirstHour++
    } else if (isGenuineReply(e)) {
      m.replies++
      if (isDealReply(e)) m.deals++
    } else if (e.triage === "unsubscribe") {
      m.unsubs++
      const send = e.raw?.send ?? (last ? { touch_number: last.touch_number, prompt_version: last.prompt_version, variant: last.variant, subject: last.subject } : null)
      m.unsubDetails.push(send)
    } else if (e.triage === "auto_reply" || e.triage === "dead_mailbox") m.autoReplies++
  }
  return out
}

// The warm email's sender, judged like a cold sender (label = subject tag).
const WARM_CANARY = { email: WARM_FROM, label: "offers" }

async function canaryPass() {
  const to = process.env.CAMPAIGN_CANARY_TO
  if (!to || dryRun) return
  const st = readHealthState()
  const day = ptToday()
  // One canary per sender per send day — each domain's placement is its own
  // reputation. State: st[day].canary = { [sender]: "C<n>" } (legacy days
  // hold a bare string from the single-sender era).
  const doneToday = typeof st[day]?.canary === "object" && st[day].canary ? st[day].canary : {}
  // The canary MIRRORS the batch (Ryan 2026-10-02): it re-sends one of the
  // day's real sent bodies from this mailbox (greeting swapped to Ryan), so
  // the Primary/Promotions/Spam verdict is about the copy agents actually
  // got. Day one's canary was a separately composed variant-B email, so its
  // Primary verdict proved the domain, not the template.
  const { data: vt } = await sb.from("campaign_variants").select("*").eq("variant", "B").single()
  for (const s of SENDERS) {
    if (doneToday[s.email]) continue
    const sentBy = await countSendsTodayFor(s, "sent_at", ["sent"])
    if (sentBy === 0) continue // canary only rides along with a real send day
    const n = Object.values(st).filter((d) => (typeof d?.canary === "object" ? d.canary?.[s.email] : d?.canary)).length + 1
    const { data: sample } = await sb.from("campaign_sends").select("subject, body").eq("status", "sent").eq("sender", s.email).gte("sent_at", new Date(new Date().setHours(0, 0, 0, 0)).toISOString()).order("sent_at", { ascending: false }).limit(1).maybeSingle()
    let subject, body
    if (sample?.body) {
      subject = sample.subject
      body = sample.body.replace(/^(Hi|Hey|Hello) [^\n,]*,/, "Hi Ryan,")
    } else if (vt) {
      const composed = await composeVariantBody({ variant: vt, contact: { id: `canary-${day}-${s.label}`, name: "Ryan", first_name: "Ryan", email: to }, seed: `canary-${day}-${s.label}` })
      subject = composed.subject
      body = composed.body
    } else continue
    const gmail = await gmailClient(s)
    await sendCampaignMessage(gmail, { from: s.email, to, subject: `[C${n} ${s.label}] ${subject}`, body, contactId: null, unsubHeaders: false, extraHeaders: s.replyTo ? [`Reply-To: ${s.replyTo}`] : [] })
    bumpHealthCounter("canary_sent", 1)
    // canary_at (additive, 2026-10-13): when it left, so the judge pass can
    // give Gmail a beat before reading the placement. Existing readers only
    // look at `canary`.
    patchHealthDay(day, (cur) => ({
      canary: { ...(typeof cur.canary === "object" && cur.canary ? cur.canary : {}), [s.email]: `C${n}` },
      canary_at: { ...(cur.canary_at || {}), [s.email]: new Date().toISOString() },
    }))
    log(`canary C${n} from ${s.email} → ${to}`)
  }
  // Warm email (offers) canary — 2026-12-08. Offers sends no cold mail since
  // the 3-tier rebuild, so the loop above never covers it; ride along with a
  // real warm send day instead, mirroring one of today's warm emails.
  if (!doneToday[WARM_CANARY.email]) {
    const n = Object.values(st).filter((d) => (typeof d?.canary === "object" ? d.canary?.[WARM_CANARY.email] : false)).length + 1
    const out = await sendWarmCanary({ to, tag: `[C${n} ${WARM_CANARY.label}]` })
    if (out) {
      bumpHealthCounter("canary_sent", 1)
      patchHealthDay(day, (cur) => ({
        canary: { ...(typeof cur.canary === "object" && cur.canary ? cur.canary : {}), [WARM_CANARY.email]: `C${n}` },
        canary_at: { ...(cur.canary_at || {}), [WARM_CANARY.email]: new Date().toISOString() },
      }))
      log(`canary C${n} from ${WARM_CANARY.email} (warm email) → ${to}`)
    }
  }
}

// ---------- JUDGE pass (2026-10-13) ----------
// Reads where today's canaries landed straight from the judge inbox
// (CAMPAIGN_CANARY_TO over IMAP with a Gmail App Password — envelope, labels
// and internalDate only, never a body) and records the verdict in the
// sender's `canary_verdicts[day]` — the same slot the Telegram "canary
// <label> <verdict>" command writes. Ryan's reply is the override: a verdict
// already recorded for the day is never overwritten. Brief:
// briefs/BRIEF_CANARY_JUDGE_AUTOMATION_2026-10-12.md (Task 2 + Task 4).
//
// Local bookkeeping on the health-state day (all additive):
//   canary_at              { [sender]: ISO }      stamped by canaryPass
//   canary_judged          { [sender]: verdict }  judged (by the engine or by Ryan) — no re-query
//   canary_judge_missing   { [sender]: true }     the after-hours "not in the judge inbox" alert went out
//   canary_judge_summary   true                   the one-line day summary went out
//   canary_judge_alerted   string                 the day's single auth/API failure alert
const JUDGE_ALERT_HOUR = 17.25 // same hour the health pass evaluates: 5:15 PM PT

async function judgePass() {
  if (!judgeConfigured()) { log("judge: CANARY_JUDGE_IMAP_USER / CANARY_JUDGE_IMAP_PASSWORD unset — verdicts come from Telegram only"); return }
  if (dryRun && !judgeOnly) { log("judge: dry run without --judge-now/--judge-backfill — skipped"); return }
  // One IMAP connection per pass, closed in `finally`; a login/read failure
  // becomes the day's single Telegram alert and the pass returns so the
  // other passes run as usual.
  if (judgeBackfill) {
    let client = null
    try { client = await connectJudge(); await runJudgeBackfill(client) } catch (e) { await judgeFailed(e) } finally { await disconnectJudge(client) }
    return
  }
  const day = ptToday()
  const today = readHealthState()[day] || {}
  const canaries = typeof today.canary === "object" && today.canary ? today.canary : {}
  const sentAt = today.canary_at || {}
  const judged = { ...(today.canary_judged || {}) }
  const missing = { ...(today.canary_judge_missing || {}) }
  // Cold senders + the warm email's sender (offers), whichever sent a canary today.
  const judgeable = SENDERS.some((s) => s.email === WARM_CANARY.email) ? SENDERS : [...SENDERS, WARM_CANARY]
  const withCanary = judgeable.filter((s) => canaries[s.email])
  if (!withCanary.length) { log("judge: no canary recorded today — nothing to judge"); return }
  const afterHours = laHourNow() >= JUDGE_ALERT_HOUR
  const results = [] // { s, code, verdict, by } for the Telegram summary
  // Decide first which senders still need a read, so the mailbox is opened
  // only when there is something to judge (and once per pass).
  const toRead = []
  for (const s of withCanary) {
    const code = canaries[s.email]
    // Ryan already answered (Telegram) or a previous pass judged it → done.
    const existing = SENDER_STATE.get(s.email)?.canary_verdicts?.[day] ?? null
    if (existing) {
      if (!judged[s.email] && !dryRun) patchHealthDay(day, (cur) => ({ canary_judged: { ...(cur.canary_judged || {}), [s.email]: existing } }))
      judged[s.email] = existing
      results.push({ s, code, verdict: existing, by: today.canary_judged?.[s.email] ? "engine" : "ryan" })
      continue
    }
    if (judged[s.email] && !judgeNow) { results.push({ s, code, verdict: judged[s.email], by: "engine" }); continue }
    if (!judgeNow && !canaryOldEnough(sentAt[s.email])) { log(`judge: ${code} ${s.label} left at ${sentAt[s.email]} — giving Gmail a beat`); continue }
    toRead.push(s)
  }
  let byEmail = new Map()
  if (toRead.length) {
    let client = null
    try {
      client = await connectJudge()
      byEmail = await readCanaryMessages(client, toRead.map((s) => s.email), { days: JUDGE_SEARCH_DAYS })
    } catch (e) { await judgeFailed(e); return } finally { await disconnectJudge(client) }
  }
  for (const s of toRead) {
    const code = canaries[s.email]
    const found = newestCanary(byEmail.get(s.email) ?? [], code, s.label)
    const decision = decideVerdict({ state: SENDER_STATE.get(s.email), day, placement: found, found: Boolean(found) })
    if (decision.action !== "record") {
      log(`judge: ${code} ${s.label} — ${decision.reason}${found ? ` (${describePlacement(found)})` : ""}`)
      if (decision.reason === "not found" && afterHours && !missing[s.email]) {
        const text = `⚠️ judge: canary ${code} ${s.label} not in the judge inbox — reply "canary ${s.label} primary|promotions|spam"`
        if (dryRun) log(`would telegram: ${text}`)
        else {
          await telegram(escHtml(text))
          patchHealthDay(day, (cur) => ({ canary_judge_missing: { ...(cur.canary_judge_missing || {}), [s.email]: true } }))
        }
        missing[s.email] = true
      }
      continue
    }
    const verdict = decision.verdict
    log(`judge: ${code} ${s.label} → ${verdict} (${describePlacement(found)})${dryRun ? " — DRY RUN, not recorded" : ""}`)
    if (dryRun) { results.push({ s, code, verdict, by: "engine" }); judged[s.email] = verdict; continue }
    // Re-read right before writing: Ryan may have replied on Telegram since
    // loadRamp() — his verdict wins and is never overwritten.
    const fresh = (await loadSenderStates(sb, [s])).get(s.email)
    if (fresh?.canary_verdicts?.[day]) {
      SENDER_STATE.set(s.email, fresh)
      judged[s.email] = fresh.canary_verdicts[day]
      patchHealthDay(day, (cur) => ({ canary_judged: { ...(cur.canary_judged || {}), [s.email]: judged[s.email] } }))
      results.push({ s, code, verdict: judged[s.email], by: "ryan" })
      log(`judge: ${code} ${s.label} — Ryan recorded ${judged[s.email]} meanwhile, kept`)
      continue
    }
    const saved = await saveSenderState(sb, s.email, withCanaryVerdict(fresh, day, verdict))
    SENDER_STATE.set(s.email, saved)
    judged[s.email] = verdict
    patchHealthDay(day, (cur) => ({ canary_judged: { ...(cur.canary_judged || {}), [s.email]: verdict } }))
    results.push({ s, code, verdict, by: "engine" })
    // Bad placement goes out at once — no waiting for the other sender.
    if (verdict !== "primary") await telegram(`🐤 judge: <b>${escHtml(s.label)}</b> ${escHtml(code)} → ${verdictWord(verdict)}`)
  }
  // One line per day once every sender with a canary is judged.
  const allJudged = withCanary.every((s) => judged[s.email])
  if (allJudged && !today.canary_judge_summary) {
    const line = `🐤 judge: ${withCanary.map((s) => `${escHtml(s.label)} ${escHtml(canaries[s.email])} → ${verdictWord(judged[s.email])}${results.find((r) => r.s === s)?.by === "ryan" ? " (Ryan)" : ""}`).join(" · ")}`
    if (dryRun) log(`would telegram: ${line}`)
    else {
      await telegram(line)
      patchHealthDay(day, { canary_judge_summary: true })
    }
  }
}

/** One Telegram alert per day for a judge login/read failure; the pass returns instead of throwing so the other passes run as usual. */
async function judgeFailed(e) {
  const msg = judgeErrorText(e)
  console.error("[campaign] judge pass error:", msg)
  const text = isJudgeAuthError(e)
    ? `⚠️ judge: IMAP login failed (${msg.slice(0, 80)}) — rerun the app password (Google Account → Security → App passwords) and update CANARY_JUDGE_IMAP_PASSWORD in .env.local`
    : `⚠️ judge: IMAP read failed (${msg.slice(0, 120)}) — retrying next pass`
  if (dryRun) { log(`would telegram: ${text}`); return }
  const day = ptToday()
  if (readHealthState()[day]?.canary_judge_alerted) return
  await opsTelegram(escHtml(text))
  patchHealthDay(day, { canary_judge_alerted: text })
}

/**
 * --judge-backfill: every canary message from our senders in the judge
 * mailbox from the last 30 days → a verdict for each (sender, PT day) that
 * has none. Prints a table; --dry-run writes nothing and sends nothing. This
 * fills the Oct 5–12 gap on the first live run.
 */
async function runJudgeBackfill(client) {
  const byEmail = await readCanaryMessages(client, SENDERS.map((s) => s.email), { days: BACKFILL_SEARCH_DAYS })
  const messages = [...byEmail.values()].flat()
  const states = await loadSenderStates(sb, SENDERS)
  const rows = planBackfill({ messages, senders: SENDERS, states })
  log(`judge backfill: ${messages.length} canary message(s) in the judge inbox, ${rows.length} (sender, day) row(s)${dryRun ? " — DRY RUN" : ""}`)
  const pad = (v, n) => String(v ?? "").padEnd(n)
  console.log(`  ${pad("day", 11)}${pad("sender", 28)}${pad("code", 6)}${pad("placement", 44)}${pad("action", 8)}detail`)
  for (const r of rows) {
    const detail = r.action === "record" ? r.verdict : r.reason === "already recorded" ? `already recorded: ${r.existing}` : r.reason
    console.log(`  ${pad(r.day, 11)}${pad(r.sender, 28)}${pad(r.code, 6)}${pad(describePlacement(r), 44)}${pad(r.action, 8)}${detail}`)
  }
  const toRecord = rows.filter((r) => r.action === "record")
  if (!toRecord.length) { log("judge backfill: nothing to record"); return }
  if (dryRun) { log(`judge backfill: would record ${toRecord.length} verdict(s) — DRY RUN, nothing written`); return }
  const perSender = new Map()
  for (const r of toRecord) {
    const next = withCanaryVerdict(states.get(r.sender), r.day, r.verdict)
    const saved = await saveSenderState(sb, r.sender, next)
    states.set(r.sender, saved)
    SENDER_STATE.set(r.sender, saved)
    perSender.set(r.sender, (perSender.get(r.sender) ?? 0) + 1)
  }
  const days = toRecord.map((r) => r.day).sort()
  const summary = SENDERS.filter((s) => perSender.has(s.email)).map((s) => `${s.label} ${perSender.get(s.email)}`).join(", ")
  log(`judge backfill: recorded ${toRecord.length} verdict(s) (${summary}) over ${days[0]}…${days[days.length - 1]}`)
  await telegram(`🐤 judge backfill: recorded ${toRecord.length} canary verdict(s) from the judge inbox (${escHtml(summary)}) for ${escHtml(days[0].slice(5))}…${escHtml(days[days.length - 1].slice(5))}`)
}

async function healthPass() {
  // Once a day after 5:30pm PT: cold slots end at 4:59 (sent by the next
  // 20-min pass) and warm sends stop at 5:00, so the day is complete.
  // laHourNow() already carries the minutes as a fraction; adding the minute
  // again made this fire at ~4:38 PM, before the day's last sends (fixed 12-08).
  // Since 2026-12-08 the card covers every automatic email: cold (buys), warm
  // (offers, scripts/warm-email.mjs) and lead Autopilot (scripts/autopilot.js).
  // `--dry-run --health-now` rehearses the whole pass against live data and
  // prints the card instead of saving/posting anything (item 3 verification).
  const forced = args.includes("--health-now") // rehearsal flag
  const rehearsal = dryRun && forced
  if (dryRun && !rehearsal) return
  const wd = laWeekdayNow()
  if (!forced && !isSendDay(wd)) return
  const now = new Date()
  const minutes = Math.floor(laHourNow() * 60)
  if (!forced && minutes < 17 * 60 + 30) return
  const day = ptToday()
  const { data: existing } = await sb.from("campaign_settings").select("key").eq("key", `health:${day}`).maybeSingle()
  if (existing && !rehearsal) return
  const { start: dayStart, end: dayEnd } = ptDayBounds(day)
  // Rolling 7 days (today + the 6 before) and all-time, read live (2026-10-22).
  const dayEndIso = dayEnd
  const weekStartIso = ptDayBounds(dayMinus(day, 6)).start
  // Warm + Autopilot (2026-12-08). Their replies/bounces share campaign_events
  // with cold, so the cold numbers below have the warm part taken out. A
  // failure here never costs the cold card: it becomes one warning line.
  const sectionErrors = []
  const safe = async (label, fn, fallback) => { try { return await fn() } catch (e) { sectionErrors.push(`${label}: ${String(e?.message ?? e).slice(0, 100)}`); return fallback } }
  const noWarm = { sent: 0, failed: 0, bounces: 0, replies: 0, deals: 0, unsubs: 0, autoReplies: 0, dealRows: [] }
  const warmIdx = await safe("warm index", () => loadWarmIndex(sb), { rows: [], threads: new Set(), firstSent: new Map() })
  const warmToday = await safe("warm today", () => warmMetricsRange(sb, warmIdx, dayStart, dayEnd), noWarm)
  const warmWeek = await safe("warm week", () => warmMetricsRange(sb, warmIdx, weekStartIso, dayEndIso), noWarm)
  const warmAll = await safe("warm all-time", () => warmMetricsRange(sb, warmIdx, null, dayEndIso), noWarm)
  const warmRound = await safe("warm round", () => warmRoundStatus(sb), null)
  const warmRoundSoFar = warmRound?.firstSentAt ? await safe("warm round totals", () => warmMetricsRange(sb, warmIdx, warmRound.firstSentAt, dayEndIso), noWarm) : null
  const warmVerdict = await safe("warm inbox check", async () => (await loadSenderStates(sb, [WARM_CANARY])).get(WARM_FROM)?.canary_verdicts?.[day] ?? null, null)
  const ap = await safe("autopilot", () => autopilotRange(sb, dayStart, dayEnd), null)
  const isColdDeal = (d) => !d.thread || !warmIdx.threads.has(d.thread)
  const m = minusWarm(await dayMetrics(day), warmToday)
  const aggAll = await scoreboardRange(weekStartIso, dayEndIso)
  const agg = { ...minusWarm(aggAll, warmWeek), deals: aggAll.deals.filter(isColdDeal) }
  const allTimeAll = await scoreboardRange(null, dayEndIso)
  const allTime = { ...minusWarm(allTimeAll, warmAll), deals: allTimeAll.deals.filter(isColdDeal) }
  const dayStartMs = new Date(dayStart).getTime()
  const dealsToday = agg.deals.filter((d) => new Date(d.at).getTime() >= dayStartMs)
  const pause = await getPause()
  const pct = (n, d) => (d ? `${((n / d) * 100).toFixed(1)}%` : "—")
  const warnings = []
  // Removes stay on the card as a count only (autopilot brief, Task 2) — the
  // per-sender copy tripwire below decides whether they mean anything.
  const globalBreaker = bounceBreaker(m, SENDER_CFG.gates)
  if (globalBreaker.level === "red") warnings.push(`RED: ${globalBreaker.text}`)
  else if (globalBreaker.level === "day_stop") warnings.push(`bounce rate ${pct(m.bounces, m.sent)} — day-stop line (2nd bounce, or 2% at ≥ 10 sent; breaker red at 5%)`)
  else if (m.sent && m.bounces / m.sent >= 0.01) warnings.push(`bounce rate ${pct(m.bounces, m.sent)} (watch line 1%; day-stop at 2nd bounce / 2%, breaker red at 5%)`)
  if (m.failed) warnings.push(`${m.failed} send failures`)
  if (m.lint_rejected >= 3) warnings.push(`${m.lint_rejected} drafts rejected by lint`)
  if (agg.sent >= 40 && agg.replies / agg.sent < 0.01) warnings.push(`cold emails: ${plural(agg.replies, "reply", "replies")} on ${agg.sent} sent this week (${pct(agg.replies, agg.sent)}), under the 1% line`)
  if (pause.paused) warnings.push(`PAUSED: ${pause.reason}`)
  if (warmVerdict && warmVerdict !== "primary") warnings.push(`${warmVerdict === "spam" ? "RED: " : ""}warm email inbox check landed in ${verdictWord(warmVerdict)}`)
  if (warmToday.failed) warnings.push(`${plural(warmToday.failed, "warm email")} failed to send`)
  if (warmToday.sent >= 10 && warmToday.bounces / warmToday.sent >= 0.02) warnings.push(`warm bounce rate ${pct(warmToday.bounces, warmToday.sent)} today`)
  if (ap?.failed) warnings.push(`${plural(ap.failed, "Autopilot send")} failed`)
  for (const e of sectionErrors) warnings.push(`couldn't read ${e}`)
  // Per-sender ramp decisions (2026-09-04). Each mailbox is judged on its own
  // day: green + enough of its cap went out → a healthy day; three healthy
  // days at a step (and the other gates) → the next rung; red → drop a rung;
  // a skipped weekday resets the streak. Senders that have never sent and
  // sent nothing today are left untouched (pre-launch, nothing to judge).
  const catchAllSent = await catchAllSentCount(dayStart, dayEnd)
  const supply = await t1SupplyNow()
  const perSender = await senderMetricsRange(dayStart, dayEnd)
  const trailing = await senderMetricsRange(new Date(new Date(dayStart).getTime() - 7 * 86_400_000).toISOString(), new Date(new Date(dayStart).getTime() - 1000).toISOString())
  const senderLines = []
  const stallLines = [] // 🚨 ramp stalled on the judge (Task 3) — printed above the header
  const senderSnap = {}
  let worst = "🟢"
  const canaryToday = typeof m.canary === "object" && m.canary ? m.canary : {}
  if (SENDER_CFG.gates.requireCanaryVerdict && !process.env.CAMPAIGN_CANARY_TO) warnings.push("CAMPAIGN_CANARY_TO is unset — no canary goes out, so the canary gate can never clear and every sender holds its rung")
  for (const s of SENDERS) {
    const sm = perSender.get(s.email)
    // End-of-day pass of the same guardrails the send pass runs every cycle
    // (bounces / removes that landed after the last send still count).
    let state = sm.sent || sm.bounces || sm.unsubs ? await guardSender(s, sm) : SENDER_STATE.get(s.email)
    if (sm.sent === 0 && !state?.entered_step) { senderSnap[s.email] = { ...sm, cap: senderCap(s), step: state?.step ?? 0, decision: "idle" }; continue }
    const ev = evaluateSenderDay({ sender: s, state, day, metrics: sm, trailing: trailing.get(s.email), gates: SENDER_CFG.gates, extra: { paused: pause.paused ? `campaign: ${pause.reason ?? "manual"}` : isSenderPaused(state) ? pauseLabel(state) : null } })
    // The day's evidence says stop (red bounces, canary in Spam two days
    // running): pause this sender on top of the ramp decision. The send pass
    // usually catches a bounce day first; this covers bounces that landed
    // after the last send of the day.
    let next = ev.state
    let pausedNow = null
    if (ev.autoPause && !isSenderPaused(state) && !pause.paused) {
      next = withPause(next, { reason: ev.autoPause.reason, by: "engine", hours: ev.autoPause.hours })
      pausedNow = ev.autoPause
    }
    const saved = rehearsal ? next : await saveSenderState(sb, s.email, next)
    SENDER_STATE.set(s.email, saved)
    state = saved
    if (rehearsal) log(`health rehearsal ${s.email}: ${ev.status} ${ev.decision} → step ${next.step} cap ${ev.nextCap}${pausedNow ? ` · would AUTO-PAUSE ${pausedNow.hours}h: ${pausedNow.reason}` : ""} · checks: ${ev.checks.map((c) => `${c.pass ? "✓" : "✗"} ${c.name} (${c.note})`).join("; ")}`)
    if (pausedNow && !rehearsal) {
      const others = SENDERS.filter((o) => o.email !== s.email && !isSenderPaused(SENDER_STATE.get(o.email))).map((o) => o.label)
      await telegram(`⏸ <b>${escHtml(s.label)}</b> ${escHtml(s.email)} AUTO-PAUSED ${pausedNow.hours}h at the day's health check: ${escHtml(pausedNow.reason)}. ${others.length ? `${escHtml(others.join(", "))} keeps sending.` : "No other sender is active."} Reply "resume ${escHtml(s.label)}" to override.`)
    }
    senderSnap[s.email] = { ...sm, cap: ev.cap, step: ev.state.step, status: ev.status, decision: ev.decision, healthy_days: ev.state.healthy_days, checks: ev.checks, warnings: ev.warnings, paused: isSenderPaused(saved) ? pauseLabel(saved) : null, canary: ev.canary.note }
    // Stall watchdog (2026-10-13): healthy days banked, every gate green
    // except the canary verdicts → the judge is not recording. Loud, at the
    // top of the card, one line per stalled sender.
    const stall = stallReason(ev, SENDER_CFG.gates, s.label)
    if (stall) { stallLines.push(`🚨 ${escHtml(stall)}`); senderSnap[s.email].stalled = stall }
    if (ev.status === "🔴" || (ev.status === "🟡" && worst === "🟢")) worst = ev.status
    // Canary bookkeeping for Ryan: a canary went out today from this mailbox
    // and no verdict is recorded yet → ask for one (the gate needs it).
    const needVerdict = canaryToday[s.email] && !ev.canary.today
    const canaryLine = needVerdict
      ? ` · 🐤 ${canaryToday[s.email]} sent — where did it land? reply "canary ${s.label} primary|promotions|spam"`
      : ev.canary.today ? ` · 🐤 ${ev.canary.today}` : ""
    // Replies/deals/removes live on the section's Today line (warm taken out); the sender line is volume + inbox + the ramp in plain words (2026-12-08).
    senderLines.push(`${ev.status} <b>${escHtml(s.label)}</b> ${escHtml(s.email)}: ${sm.sent}/${ev.cap} sent · ${sm.bounces} bounced · ${sm.failed} failed${isSenderPaused(saved) ? ` · ⏸ PAUSED ${escHtml(pauseLabel(saved))}` : ""}${isDayStopped(saved, day) ? ` · 🛑 DAY-STOP ${escHtml(saved.day_stop?.reason ?? "")}` : ""}${escHtml(canaryLine)}\n${escHtml(rampSentence(ev, SENDER_CFG.gates))}`)
  }
  const status = warnings.length ? (warnings.some((w) => /PAUSED|^RED:/.test(w)) ? "🔴" : "🟡") : worst
  const capTotal = SENDERS.reduce((a, s) => a + senderCap(s), 0)
  const { dealRows: _warmDeals, ...warmTodayCounts } = warmToday
  const snapshot = { ...m, week: { sent: agg.sent, bounces: agg.bounces, replies: agg.replies, deals: agg.deals.length, unsubs: agg.unsubs }, catch_all_sent: catchAllSent, t1_remaining: supply.remaining, t1_supply_days: supply.days, auto_touches: [...AUTO_SEND.touches], warnings, sender: SENDERS.map((s) => s.email).join(","), cap: capTotal, senders: senderSnap, warm: { ...warmTodayCounts, verdict: warmVerdict, round: warmRound }, autopilot: ap, cold_only: true, recorded_at: now.toISOString() }
  if (!rehearsal) await sb.from("campaign_settings").upsert({ key: `health:${day}`, value: snapshot, updated_at: now.toISOString() })
  const rampNote = senderLines.length ? `\n${senderLines.join("\n")}` : ""
  const apAny = !!ap && (ap.texts || ap.emails || ap.failed || ap.replies || ap.held || ap.stopped)
  if (m.sent === 0 && warmToday.sent === 0 && !apAny && !warnings.length && !rehearsal) { log("health: no sends today, snapshot stored, no card"); return }
  const warmCanary = typeof m.canary === "object" && m.canary ? m.canary[WARM_FROM] : null
  // Section 2: warm agent emails (offers). Shown once a warm round exists.
  const warmBlock = !warmRound && !warmToday.sent && !warmAll.sent ? "" :
    `\n\n🤝 <b>Warm agent emails</b>\n` +
    `📤 Today: ${warmToday.sent} sent · ↩️ ${warmToday.bounces} bounced (${pct(warmToday.bounces, warmToday.sent)}) · 💬 ${plural(warmToday.replies, "reply", "replies")}` +
    (warmToday.deals ? ` · 🏠 ${plural(warmToday.deals, "deal")}` : "") +
    ` · 🚫 ${plural(warmToday.unsubs, "remove")}` +
    (warmToday.autoReplies ? ` · 🤖 ${warmToday.autoReplies} auto-replies` : "") +
    (warmToday.failed ? ` · ⚠️ ${warmToday.failed} failed` : "") +
    (warmVerdict ? ` · 🐤 ${escHtml(verdictWord(warmVerdict))}` : warmCanary ? ` · 🐤 ${escHtml(warmCanary)} not read yet` : "") +
    (warmToday.dealRows.length ? `\n${warmToday.dealRows.map(dealLine).join("\n")}` : "") +
    (warmRound ? `\n📅 ${escHtml(warmRound.label)}: ${warmRound.sent} of ${warmRound.total} sent · ${plural(warmRoundSoFar?.replies ?? 0, "reply", "replies")} · ${warmRoundSoFar?.bounces ?? 0} bounced · ${warmRound.left ? `${warmRound.left} left, last send ${escHtml(shortDay(warmRound.lastSendOn))}` : "done"}` : "")
  // Section 3: lead Autopilot (texts + emails to leads).
  const apBlock = !ap ? "" :
    `\n\n🤖 <b>Lead Autopilot</b>\n` +
    (apAny
      ? `📤 Today: ${plural(ap.texts, "text")} · ${plural(ap.emails, "email")} · 💬 ${ap.replies} replied` + (ap.failed ? ` · ⚠️ ${ap.failed} failed` : "") + (ap.held ? ` · ✋ ${ap.held} held` : "") + (ap.stopped ? ` · 🛑 ${ap.stopped} stopped` : "")
      : "Nothing went out today.")
  const card =
    (stallLines.length ? `${stallLines.join("\n")}\n\n` : "") +
    `🩺 <b>Campaign health ${status} — ${wd} ${day.slice(5)}</b>\n` +
    // Why the colour, right under it (Ryan 2026-12-08).
    (warnings.length ? warnings.map((w) => `• ${escHtml(w)}`).join("\n") : "All clear.") +
    `\n\n❄️ <b>Cold agent emails</b>\n` +
      // Scoreboard (Ryan 2026-10-22): counts, not rates — bounces keep their %.
      // Rare counters only print when they are not zero.
      `📤 Today: ${m.sent} sent (cap ${capTotal}) · ↩️ ${m.bounces} bounced (${pct(m.bounces, m.sent)}) · 💬 ${plural(m.replies, "reply", "replies")} · 🏠 ${plural(m.deals, "deal")} · 🚫 ${plural(m.unsubs, "remove")}` +
      [[m.autoReplies, "🤖", "auto-replies"], [m.failed, "⚠️", "failed"], [catchAllSent, "🪣", "catch-all"], [m.lint_rejected, "🧹", "lint-rejected"], [m.dns_no_mx, "🌐", "no-MX"]].filter(([n]) => n).map(([n, icon, word]) => ` · ${icon} ${n} ${word}`).join("") +
      (m.verified ? ` · 🔎 ${m.verified} verified (${m.verify_undeliverable} invalid)` : "") +
      (dealsToday.length ? `\n${dealsToday.map(dealLine).join("\n")}` : "") +
      `\n📈 Last 7 days: ${agg.sent} sent · ${agg.bounces} bounced (${pct(agg.bounces, agg.sent)}) · ${plural(agg.replies, "reply", "replies")} · ${plural(agg.deals.length, "deal")} · ${plural(agg.unsubs, "remove")}` +
      `\n🏁 All time: ${allTime.sent} sent · ${plural(allTime.replies, "reply", "replies")} · ${plural(allTime.deals.length, "deal")}` +
      `\n📚 ${escHtml(describeT1Supply(supply))} · 🔁 auto: ${AUTO_SEND.touches.size ? [...AUTO_SEND.touches].map((t) => `T${t}`).join("/") : "none"}${AUTO_SEND.pinned ? ` (pinned ${escHtml(AUTO_SEND.pinned)})` : ""}` +
      rampNote + warmBlock + apBlock
  if (rehearsal) { log(`health rehearsal — card that WOULD post (nothing saved, nothing sent):\n${card}`); await canary2Reminder(supply); return }
  await telegram(card)
  log(`health card sent: ${status} ${warnings.join("; ")}`)
  await canary2Reminder(supply)
}

/**
 * Task 7: when T1 supply drops under 7 weekdays at current caps, tell Ryan
 * it is time to prep canary two — once, then weekly until the T1 queue is
 * done. Bookkeeping in campaign_settings `canary2_reminder_sent_at`. The
 * `canary2 …` command itself is a later brief (Telegram answers "noted").
 */
async function canary2Reminder(supply) {
  const { data } = await sb.from("campaign_settings").select("value").eq("key", CANARY2_REMINDER_KEY).maybeSingle()
  const state = data?.value ?? null
  const due = canary2ReminderDue({ supply, state })
  if (!due.due) { log(`canary2 reminder: not due (${due.why})`); return }
  const text = canary2ReminderText(supply)
  if (dryRun) { log(`would telegram (${due.why}): ${text}`); return }
  await telegram(escHtml(text))
  await sb.from("campaign_settings").upsert({ key: CANARY2_REMINDER_KEY, value: withCanary2Reminder(state, supply), updated_at: new Date().toISOString() })
  log(`canary2 reminder sent (${due.why}): ${supply.remaining} T1 left, ~${supply.days} weekdays`)
}

// ---------- Friday send-time scorecard ----------
const SCORECARD_STATE = path.join(__dirname, ".campaign-scorecard-state.json")

async function scorecardPass() {
  // Fires once, Fridays after 4pm PT. Reply attribution: a sent email counts
  // as "replied" if its contact logged an email_reply within 14 days after
  // that send. Bins by ACTUAL sent_at hour (PT) since EXPERIMENT_START, and
  // — separately — by sender (rebuild item 4b, 2026-09-08): rows minted
  // before the multi-sender ship (2026-09-04) carry sender=null and mix
  // dead-Gmail + old single-domain lrghomes.com data, a different
  // domain-reputation regime from the new workhorse/understudy. Blending
  // them into one hour bucket would misread a domain effect as a
  // time-of-day effect, so each sender (plus "legacy" for the null rows)
  // gets its own bins.
  if (dryRun) return // never post from a rehearsal
  const parts = ptDateParts(new Date())
  if (parts.weekday !== "Fri" || laHourNow() < 16) return
  let lastSent = ""
  try {
    lastSent = JSON.parse(fs.readFileSync(SCORECARD_STATE, "utf-8")).last
  } catch { /* first run */ }
  const today = `${parts.year}-${parts.month}-${parts.day}`
  if (lastSent === today) return

  const sends = []
  for (let off = 0; ; off += 1000) {
    const { data, error } = await sb
      .from("campaign_sends")
      .select("contact_id, sent_at, sender")
      .eq("status", "sent")
      .gte("sent_at", EXPERIMENT_START)
      .order("id", { ascending: true })
      .range(off, off + 999)
    if (error) throw new Error(`scorecard sends: ${error.message}`)
    sends.push(...(data ?? []))
    if (!data || data.length < 1000) break
  }
  if (sends.length === 0) return
  const replies = new Map() // contact_id -> [reply times]
  for (let off = 0; ; off += 1000) {
    const { data, error } = await sb
      .from("campaign_events")
      .select("contact_id, occurred_at")
      .eq("kind", "email_reply")
      .or(GENUINE_REPLY_OR) // genuine replies only — not OOO/dead-mailbox/unsub rows
      .gte("occurred_at", EXPERIMENT_START)
      .order("id", { ascending: true })
      .range(off, off + 999)
    if (error) throw new Error(`scorecard replies: ${error.message}`)
    for (const r of data ?? []) {
      if (!r.contact_id) continue
      const arr = replies.get(r.contact_id) ?? []
      arr.push(new Date(r.occurred_at).getTime())
      replies.set(r.contact_id, arr)
    }
    if (!data || data.length < 1000) break
  }
  const senderLabelOf = (email) => (email ? senderByEmail(email)?.label ?? email : "legacy")
  const bySender = new Map() // label -> Map(hour -> {sent, replied})
  for (const s of sends) {
    const t = new Date(s.sent_at)
    const hour = Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", hour: "numeric", hour12: false }).format(t)) % 24
    const label = senderLabelOf(s.sender)
    const bins = bySender.get(label) ?? new Map()
    const b = bins.get(hour) ?? { sent: 0, replied: 0 }
    b.sent++
    const rts = replies.get(s.contact_id) ?? []
    const sMs = t.getTime()
    if (rts.some((rt) => rt > sMs && rt - sMs < 14 * 86400_000)) b.replied++
    bins.set(hour, b)
    bySender.set(label, bins)
  }
  const order = [...SENDERS.map((s) => s.label), "legacy"]
  const sections = order
    .filter((label) => bySender.has(label))
    .map((label) => {
      const lines = [...bySender.get(label).entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([h, b]) => {
          const hourLabel = h < 12 ? `${h}a` : h === 12 ? "12p" : `${h - 12}p`
          const pct = b.sent ? ((100 * b.replied) / b.sent).toFixed(1) : "0.0"
          return `${hourLabel}: ${b.sent} sent, ${b.replied} replies (${pct}%)`
        })
      return `<b>${escHtml(label)}</b>\n${lines.join("\n")}`
    })
  await telegram(`📊 <b>Send-time scorecard</b> (since ${EXPERIMENT_START}, replies within 14d)\n\n${sections.join("\n\n")}\n\nFull chart: /email-campaign → Performance`)
  fs.writeFileSync(SCORECARD_STATE, JSON.stringify({ last: today }))
  log(`scorecard sent (${sends.length} sends analyzed, ${sections.length} sender group(s))`)
}

// ---------- main ----------
const digestOnly = args.includes("--digest")
// Each pass runs isolated (2026-09-01): a single try/catch used to abort the
// whole run — the Aug-31 invalid_grant crash in sendPass took digest, canary,
// health and the ramp bookkeeping down with it, so 4 dead days produced no
// health card at all. One Telegram at the end names every failed pass.
const passFailures = []
async function runPass(name, fn) {
  try { await fn(); return true } catch (e) {
    const msg = e?.message ?? String(e)
    console.error(`[campaign] ${name} pass error:`, msg)
    passFailures.push(`${name}: ${String(msg).slice(0, 120)}`)
    return false
  }
}
const rampOk = await runPass("ramp", loadRamp)
// Without sender ramp state the caps are unknown — skip the passes that
// would send/draft at the wrong volume; observation passes still run.
// --judge-now / --judge-backfill are judge-only runs: ramp (for the sender
// states) + judge, nothing else — so a manual backfill never drafts or sends.
// --verify-all / --verify-domains are verify-only runs the same way.
const manualOnly = judgeOnly || verifyOnly
if (rampOk && !digestOnly && !judgeOnly && (verifyOnly || doDraft)) await runPass("verify", verifyPass)
if (rampOk && !digestOnly && !manualOnly && doDraft) await runPass("draft", draftPass)
if (rampOk && !digestOnly && !manualOnly && doSend) await runPass("send", sendPass)
if (rampOk && !digestOnly && !manualOnly && doSend) await runPass("round", roundPass)
// Warm texts don't use the email senders, so they don't wait on the ramp state.
if (!digestOnly && !manualOnly && doSend) await runPass("warm-text", warmTextPass)
if (!digestOnly && !manualOnly && doSend) await runPass("warm-autojoin", warmAutoJoinPass)
if (!digestOnly && !manualOnly && doSend) await runPass("warm-email", warmEmailPass)
if (!manualOnly) await runPass("warm-sample", warmSamplePass)
if (!manualOnly) await runPass("digest", digestPass)
if (rampOk && !digestOnly && !manualOnly && doSend) await runPass("canary", canaryPass)
if (rampOk && !digestOnly && !verifyOnly) await runPass("judge", judgePass)
if (!manualOnly) await runPass("health", healthPass)
if (!manualOnly) await runPass("scorecard", scorecardPass)
if (passFailures.length) {
  await telegram(`🔥 Campaign engine: ${passFailures.length} pass(es) failed — ${passFailures.join(" · ")}`)
  process.exit(1)
}
