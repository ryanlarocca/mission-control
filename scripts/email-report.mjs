// Evening email report helpers (Ryan 2026-12-08: "I want all my automatic
// emails showing up here"). The campaign engine's healthPass() posts one
// Telegram card a day; these add the two streams that are not cold email:
//
//   warm agent emails  — scripts/warm-email.mjs, table warm_emails, sent from
//                        ryan@lrghomesoffers.com. Replies and bounces land in
//                        campaign_events like cold ones (lib/campaignInbox.ts);
//                        a reply is warm when its Gmail thread is a warm send's
//                        thread, a bounce when the failed address got a warm
//                        email before it.
//   lead Autopilot     — scripts/autopilot.js, rows in `leads` (drip_imessage /
//                        drip_email whose notes start "[autopilot #N"); replies
//                        = inbound rows from those people after the send (same
//                        rule as app/api/autopilot/review).
//
// Cold counts in the card subtract the warm events, so the cold reply rate is
// cold replies over cold sends.

import { isGenuineReply, isDealReply } from "./campaign-senders.mjs"

const lc = (s) => String(s ?? "").trim().toLowerCase()

/** All rows of a query, 1000 at a time. `build(q)` adds the filters. */
async function all(sb, table, cols, build = (q) => q) {
  const out = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await build(sb.from(table).select(cols)).order("id", { ascending: true }).range(from, from + 999)
    if (error) throw new Error(`${table}: ${error.message}`)
    out.push(...(data ?? []))
    if (!data || data.length < 1000) break
  }
  return out
}

/** Every warm email ever sent: thread ids + address → first send time. */
export async function loadWarmIndex(sb) {
  const rows = await all(sb, "warm_emails", "id, round, email, status, gmail_thread_id, sent_at", (q) => q.eq("status", "sent"))
  const threads = new Set()
  const firstSent = new Map()
  for (const r of rows) {
    if (r.gmail_thread_id) threads.add(r.gmail_thread_id)
    const e = lc(r.email)
    if (e && r.sent_at && (!firstSent.has(e) || r.sent_at < firstSent.get(e))) firstSent.set(e, r.sent_at)
  }
  return { rows, threads, firstSent }
}

/** A campaign_events row (with `contact_email` attached) that belongs to a warm email. */
export function isWarmEvent(e, idx) {
  if (e.raw?.thread_id && idx.threads.has(e.raw.thread_id)) return true
  if (e.kind === "bounce") {
    const addr = lc(e.raw?.failed_recipient) || lc(e.contact_email)
    const first = addr ? idx.firstSent.get(addr) : null
    return !!first && e.occurred_at >= first
  }
  return false
}

/**
 * Warm counts over [startIso, endIso] (startIso null = all time): sent,
 * failed, bounces, genuine replies, deals, removes, auto-replies, plus the
 * deal rows for the card. Same reply rules as the cold scoreboard.
 */
export async function warmMetricsRange(sb, idx, startIso, endIso) {
  const inRange = (t) => !!t && (!startIso || t >= startIso) && t <= endIso
  const sent = idx.rows.filter((r) => inRange(r.sent_at)).length
  let fq = sb.from("warm_emails").select("id", { count: "exact", head: true }).eq("status", "failed").lte("updated_at", endIso)
  if (startIso) fq = fq.gte("updated_at", startIso)
  const { count: failed } = await fq
  const out = { sent, failed: failed ?? 0, bounces: 0, replies: 0, deals: 0, unsubs: 0, autoReplies: 0, dealRows: [] }
  if (!idx.rows.length) return out
  // Nothing warm can predate the first warm send.
  const firstEver = idx.rows.reduce((m, r) => (r.sent_at && (!m || r.sent_at < m) ? r.sent_at : m), null)
  const from = startIso && startIso > firstEver ? startIso : firstEver
  const events = await all(sb, "campaign_events", "id, kind, triage, occurred_at, raw, ai_summary, contact:campaign_contacts (name, email)", (q) => q.in("kind", ["bounce", "email_reply"]).gte("occurred_at", from).lte("occurred_at", endIso))
  for (const ev of events) {
    const e = { ...ev, contact_email: ev.contact?.email ?? null }
    if (!isWarmEvent(e, idx)) continue
    if (e.kind === "bounce") out.bounces++
    else if (isGenuineReply(e)) {
      out.replies++
      if (isDealReply(e)) { out.deals++; out.dealRows.push({ at: e.occurred_at, name: ev.contact?.name ?? ev.contact?.email ?? "unknown", summary: ev.ai_summary ?? "" }) }
    } else if (e.triage === "unsubscribe") out.unsubs++
    else if (e.triage === "auto_reply" || e.triage === "dead_mailbox") out.autoReplies++
  }
  return out
}

/** Subtract the warm part from a cold count object (never below zero). */
export function minusWarm(cold, warm) {
  const out = { ...cold }
  for (const k of ["bounces", "replies", "unsubs", "autoReplies"]) if (typeof out[k] === "number") out[k] = Math.max(0, out[k] - (warm[k] ?? 0))
  if (typeof out.deals === "number") out.deals = Math.max(0, out.deals - (warm.deals ?? 0))
  return out
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"]

/** The newest warm round: how far along it is. null when there has never been one. */
export async function warmRoundStatus(sb) {
  const { data: latest } = await sb.from("warm_emails").select("round").order("created_at", { ascending: false }).limit(1)
  const round = latest?.[0]?.round
  if (!round) return null
  const rows = await all(sb, "warm_emails", "id, status, send_on, sent_at", (q) => q.eq("round", round))
  const by = rows.reduce((m, r) => ((m[r.status] = (m[r.status] || 0) + 1), m), {})
  const left = rows.filter((r) => r.status === "approved" || r.status === "draft")
  const lastSendOn = left.map((r) => r.send_on).filter(Boolean).sort().pop() ?? null
  const firstSentAt = rows.map((r) => r.sent_at).filter(Boolean).sort()[0] ?? null
  const [y, m] = String(round).split("-").map(Number)
  const label = m >= 1 && m <= 12 ? `${MONTHS[m - 1]} round` : `round ${round}`
  return { round, label, sent: by.sent || 0, left: left.length, held: by.held || 0, failed: by.failed || 0, total: (by.sent || 0) + left.length + (by.failed || 0), lastSendOn, firstSentAt, year: y }
}

const INBOUND_TYPES = ["sms", "imessage", "imessage_inbound", "call", "voicemail", "email", "email_inbound"]

/** Lead Autopilot over [startIso, endIso]: texts + emails sent, failed sends, people who replied, held/stopped slots. */
export async function autopilotRange(sb, startIso, endIso) {
  // Sends from the last 60 days: today's counts + who a reply today belongs to.
  const lookback = new Date(new Date(startIso).getTime() - 60 * 86_400_000).toISOString()
  const sends = await all(sb, "leads", "id, created_at, caller_phone, email, lead_type, notes, send_error", (q) => q.in("lead_type", ["drip_imessage", "drip_email"]).ilike("notes", "[autopilot #%").gte("created_at", lookback).lte("created_at", endIso))
  const today = sends.filter((s) => s.created_at >= startIso)
  const out = {
    texts: today.filter((s) => s.lead_type === "drip_imessage" && !s.send_error).length,
    emails: today.filter((s) => s.lead_type === "drip_email" && !s.send_error).length,
    failed: today.filter((s) => s.send_error).length,
    replies: 0,
    held: 0,
    stopped: 0,
  }
  const key = (r) => (r.caller_phone ? `p:${r.caller_phone}` : r.email ? `e:${lc(r.email)}` : null)
  const firstSend = new Map()
  for (const s of sends) { const k = key(s); if (k && (!firstSend.has(k) || s.created_at < firstSend.get(k))) firstSend.set(k, s.created_at) }
  const phones = [...new Set(sends.map((s) => s.caller_phone).filter(Boolean))]
  const emails = [...new Set(sends.filter((s) => !s.caller_phone && s.email).map((s) => lc(s.email)))]
  const repliers = new Set()
  const cols = "id, created_at, caller_phone, email"
  const scan = async (col, vals) => {
    for (let i = 0; i < vals.length; i += 100) {
      const { data, error } = await sb.from("leads").select(cols).in(col, vals.slice(i, i + 100)).in("lead_type", INBOUND_TYPES).not("twilio_number", "is", null).gte("created_at", startIso).lte("created_at", endIso).limit(1000)
      if (error) throw new Error(`autopilot replies: ${error.message}`)
      for (const r of data ?? []) { const k = key(r); const f = k && firstSend.get(k); if (f && r.created_at > f) repliers.add(k) }
    }
  }
  await scan("caller_phone", phones)
  await scan("email", emails)
  out.replies = repliers.size
  const { count: held } = await sb.from("leads").select("id", { count: "exact", head: true }).gte("autopilot_holds", 1).gte("last_drip_sent_at", startIso).lte("last_drip_sent_at", endIso)
  const { count: stopped } = await sb.from("leads").select("id", { count: "exact", head: true }).gte("autopilot_done_at", startIso).lte("autopilot_done_at", endIso)
  out.held = held ?? 0
  out.stopped = stopped ?? 0
  return out
}

/**
 * The ramp decision in plain words. The common hold — not enough clean days
 * at this step yet, every inbox check so far Primary — reads
 * "Holding at 10/day. Goes up after 7 clean days in Primary (2 of 7 so far)."
 * Anything else keeps the gate detail.
 */
export function rampSentence(ev, gates) {
  const n = gates.minHealthyDays
  if (ev.decision === "advance") return `⬆️ Going up to ${ev.nextCap}/day tomorrow`
  if (ev.decision === "drop") return `⬇️ Dropped to ${ev.nextCap}/day`
  if (ev.decision === "steady") return `✅ Steady at ${ev.cap}/day (the ceiling)`
  if (ev.decision === "gap") return `⏸ No sends today, so the clean-day count starts over. Holding at ${ev.cap}/day`
  const failed = (ev.checks ?? []).filter((c) => !c.pass && !c.advisory)
  const onlyCounting = failed.length > 0 && failed.every((c) =>
    c.name === "healthy days at step" ||
    (/^canary Primary/.test(c.name) && !/promotions|spam|social|updates|forums/i.test(String(c.note ?? "")) && !/stale/.test(String(c.note ?? ""))))
  if (onlyCounting) {
    const h = ev.state?.healthy_days ?? 0
    return `⏸ Holding at ${ev.cap}/day. Goes up after ${n} clean days in Primary (${h} of ${n} so far).`
  }
  return `⏸ Holding at ${ev.cap}/day: ${ev.state?.held_reason || failed.map((c) => `${c.name} (${c.note})`).join("; ") || "waiting on gates"}`
}

/** "Wed 12-23" for a YYYY-MM-DD day. */
export function shortDay(d) {
  if (!d) return ""
  const wd = new Date(`${d}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" })
  return `${wd} ${d.slice(5)}`
}
