#!/usr/bin/env node
/**
 * Warm email — one email a month to every warm agent, from ryan@lrghomesoffers.com.
 * Table warm_emails (migration 2026-12-07_warm_emails.sql). Ryan's design, 12-7:
 * cold-email style but warmer and more often; the month's topic + his buy box +
 * "I'm the actual buyer, I close"; one personal opener per person from the card;
 * business-card line in the signature; Primary inbox above all (≈30/day).
 *
 *   node scripts/warm-email.mjs build   --round 2026-12 --start 2026-12-09 --end 2026-12-23 [--limit N] [--apply]
 *   node scripts/warm-email.mjs status  --round 2026-12
 *   node scripts/warm-email.mjs preview --round 2026-12 [--day 2026-12-09] [--to ryan@lrghomes.com]   # print a day's batch; --to emails ONE sample
 *   node scripts/warm-email.mjs approve --round 2026-12            # Ryan's go: draft → approved
 *   node scripts/warm-email.mjs send    [--dry-run]                # what the engine's warm-email pass runs
 *   node scripts/warm-email.mjs autojoin [--dry-run]               # new C cards join the current round (engine, daily)
 *   node scripts/warm-email.mjs sample  [--dry-run] [--force]      # Friday's 10 random sent emails (engine, Friday AM)
 *
 * build: every Agent or Investor card on ladder C with an email, active
 * (investors joined 2026-12-10, same email: Ryan "they get the same stuff"). Skips anyone with
 * a touch in the last 7 days (held). Checks each address (MillionVerifier):
 * undeliverable → skipped, unknown → held. Writes the opener with the model
 * (rules below), spreads send days evenly from --start to --end.
 * send: approved rows due today, 9 AM–5 PM Pacific, a few per engine tick so
 * the day's share goes out spread across the day. Re-checks the card
 * (still C, not do-not-contact), suppression and the campaign list's dead
 * addresses (bounced, bad, unsubscribed) right before each send.
 * autojoin (Ryan 2026-12-10: "emails should be automatic"): once a day, a
 * card that became C since the round was built joins it, approved, spread
 * from today to the round's last day (talked in the last 7 days → the last
 * day). Unknown address → held, undeliverable → skipped, as in build. After
 * the round's last day nothing joins until the next month's template exists.
 * sample (Ryan 2026-12-10): Friday morning, 10 random warm emails sent in the
 * last 7 days, as one file on Telegram, so he can read what went out.
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { createRequire } from "node:module"
import { createClient } from "@supabase/supabase-js"
import { gmailClientFor, b64url } from "./campaign-gmail.mjs"
import { verifyEmail } from "./campaign-verify.mjs"
import { signatureHtml, signaturePartLines } from "./email-signature.mjs"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, "..")
function loadEnv() {
  try {
    for (const line of fs.readFileSync(path.join(REPO_ROOT, ".env.local"), "utf-8").split(/\r?\n/)) {
      const eq = line.indexOf("=")
      if (eq < 0 || line.trim().startsWith("#")) continue
      const key = line.slice(0, eq).trim()
      let val = line.slice(eq + 1).trim()
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1)
      if (process.env[key] === undefined) process.env[key] = val
    }
  } catch {}
}
loadEnv()

export const WARM_FROM = "ryan@lrghomesoffers.com"
const HEADER_PNG = path.join(REPO_ROOT, "public/email/warm-2026-12-christmas.png")
const SEND_START_HOUR = 9
const SEND_END_HOUR = 17
const MODEL = "claude-sonnet-5"
const sb = () => createClient(process.env.LRG_SUPABASE_URL, process.env.LRG_SUPABASE_SERVICE_KEY, { auth: { persistSession: false } })

// ── The month's email (Ryan approved 12-7). {{first}} and {{opener}} are filled per person.
export const ROUNDS = {
  "2026-12": {
    subject: "Merry Christmas",
    header: HEADER_PNG,
    paragraphs: [
      "{{opener}}",
      "Merry Christmas! I hope you get some real time off with family this year.",
      "It's been a good year on my end. We finished a few flips around San Jose and sold a 6-unit in Sunnyvale. Going into 2027, I have cash ready and plan to buy more than I did this year, so I'd love to do one together.",
      "What I'm looking for in 2027: houses in the South Bay that need updating, and 4-10 unit buildings, ideally before they hit the market. I'm a good fit when a seller wants it simple: cash, no repairs, a tenant who can stay, and a close date that works for them. I'm the actual buyer, it's my money, and I close what I sign.",
      "Have a great holiday,",
    ],
    defaultOpener: "Ryan here. We've traded emails about deals before, so I wanted to reach out before the holidays.",
    // Last send day: new C cards join until then (autojoin).
    end: "2026-12-23",
  },
}
/** The round running today: this month's template, if its last day hasn't passed. */
export function currentRound(today) {
  const key = today.slice(0, 7)
  const r = ROUNDS[key]
  return r && (!r.end || today <= r.end) ? { key, end: r.end ?? `${key}-28` } : null
}
// The number = the agents line (Ryan 2026-12-08: one number on both agent
// emails, "this will be how we track these going forward"). Calls and texts to
// it land on the agent's Relationships card, tagged agents line, with alerts on
// the campaign bot. Rows built before 12-8 had the business card line; the
// unsent ones were switched in the table the same night.
export const SIGNATURE = ["Ryan LaRocca", "LRG Homes", "(650) 910-4007", "lrghomes.com"]

const OPENER_RULES = `You write ONE opening line for Ryan LaRocca's personal Christmas email to a real estate agent or fellow investor he has dealt with. Ryan is a South Bay (San Jose area) investor who buys houses that need work and 4-10 unit buildings. The line goes right after "Hi <first name>," and before "Merry Christmas!".

Use the card notes. Today is {{today}}.
1. If the notes show a specific property this agent sent or worked with Ryan in the last 3 months (on or after {{cutoff}}) AND it is his kind of deal (a house or a 2-10 unit building in the Bay Area that needs work or is off-market), write a short line about that property: thank them or ask what happened to it ("Did the Morgan Hill house end up selling? Thanks for sending it my way."). Name the street or city only if the notes do.
2. Otherwise, if the notes hold a real personal detail (where they met, a memorable showing, a job or brokerage move, a hobby, family), write one warm line about that ("Great meeting you at the Mega Meetup in November.").
3. Otherwise return an empty opener. Never write a vague line ("Good to hear from you recently", "Thanks for reaching out"), never guess a date, never invent anything.
Hard rules: at most 22 words; no prices, offers, numbers he bid, or anything about passing on or lowballing a deal; no land, lots, development sites or commercial buildings; no apologies; no em dashes; plain friendly English.
Also return the agent's first name for the greeting: a real first name from the card name, or "" when the name is a company, team or unclear.
Reply with JSON only: {"first_name": "...", "opener": "..."}`

let llm = null
function anthropic() {
  return (llm ??= createRequire(import.meta.url)("./llm-usage.cjs").anthropicClient({ tag: "[warm-email]" }))
}
export async function writeOpener(card, today) {
  const cutoff = new Date(new Date(`${today}T12:00:00Z`).getTime() - 92 * 86400000).toISOString().slice(0, 10)
  const res = await anthropic().messages.create({
    model: MODEL,
    max_tokens: 2048,
    system: OPENER_RULES.replace("{{today}}", today).replace("{{cutoff}}", cutoff),
    messages: [{ role: "user", content: `Card name: ${card.name}\nCard notes:\n${String(card.notes ?? "").slice(-3500) || "(none)"}` }],
  })
  const text = res.content.find((b) => b.type === "text")?.text ?? ""
  const m = text.match(/\{[\s\S]*\}/)
  if (!m) throw new Error(`no JSON from the model (${res.stop_reason})`)
  const j = JSON.parse(m[0])
  let opener = String(j.opener ?? "").replace(/\s*[—–]\s*/g, ", ").trim()
  if (opener.split(/\s+/).length > 26 || /\$\s?\d|\b\d{3},?\d{3}\b|lowball|pass(ed)? on/i.test(opener)) opener = ""
  const first = String(j.first_name ?? "").replace(/[^\p{L}' -]/gu, "").trim()
  return { first_name: first, opener }
}

export function renderText(round, first, opener) {
  const t = ROUNDS[round]
  const paras = t.paragraphs.map((p) => p.replace("{{opener}}", opener || t.defaultOpener))
  return `${first ? `Hi ${first},` : "Hi there,"}\n\n${paras.join("\n\n")}\n${SIGNATURE.join("\n")}`
}
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
function renderHtml(body, withHeader) {
  const [main, ...rest] = body.split(/\n(?=Ryan LaRocca\n)/)
  const paras = main.split(/\n\n/).map((p) => `<p style="margin:0 0 12px">${esc(p)}</p>`).join("")
  // Ryan 2026-12-08: a real signature block (photo, phone, link to lrghomes.com).
  const phone = rest.join("\n").split("\n").find((l) => /\(\d{3}\)\s*\d{3}-\d{4}/.test(l)) ?? SIGNATURE[2]
  const sig = signatureHtml({ phone: phone.trim() })
  const img = withHeader ? '<img src="cid:header@lrghomes" width="600" style="max-width:100%;height:auto;display:block;margin-bottom:16px" alt="Merry Christmas from Ryan and LRG Homes">' : ""
  return `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.45;color:#222;max-width:600px">${img}${paras}${sig}</div>`
}
export function buildMime({ to, subject, body, header }) {
  const id = () => Math.random().toString(36).slice(2, 12)
  const alt = `alt_${id()}`, rel = `rel_${id()}`
  const head = [`From: Ryan LaRocca <${WARM_FROM}>`, `To: ${to}`, `Subject: ${subject}`, "MIME-Version: 1.0"]
  const altPart = [`--${alt}`, "Content-Type: text/plain; charset=UTF-8", "", body, `--${alt}`, "Content-Type: text/html; charset=UTF-8", "", renderHtml(body, !!header), `--${alt}--`].join("\r\n")
  // The signature photo + logo always ride along (cid:), the round's header image when it has one.
  const headerPart = header ? [`--${rel}`, `Content-Type: image/png; name="${path.basename(header)}"`, "Content-Transfer-Encoding: base64", "Content-ID: <header@lrghomes>", `Content-Disposition: inline; filename="${path.basename(header)}"`, "", fs.readFileSync(header).toString("base64").replace(/.{76}/g, "$&\r\n")] : []
  return [...head, `Content-Type: multipart/related; boundary="${rel}"`, "", `--${rel}`, `Content-Type: multipart/alternative; boundary="${alt}"`, "", altPart, ...headerPart, ...signaturePartLines(rel), `--${rel}--`].join("\r\n")
}

// Campaign-list statuses that mean "never email this address again".
const WARM_CATEGORIES = ["Agent", "Investor"]
const DEAD_EMAIL_STATUSES = ["bounced", "bad_email", "unsubscribed", "suppressed", "invalid"]
const laDay = (d = new Date()) => d.toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" })
const laHour = (d = new Date()) => Number(d.toLocaleString("en-US", { timeZone: "America/Los_Angeles", hour: "numeric", hour12: false })) % 24 + d.getMinutes() / 60
const lc = (s) => String(s ?? "").trim().toLowerCase()
async function all(client, table, cols, mod = (q) => q) {
  const out = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await mod(client.from(table).select(cols)).order("id").range(from, from + 999)
    if (error) throw new Error(`${table}: ${error.message}`)
    out.push(...data)
    if (data.length < 1000) break
  }
  return out
}
function daysBetween(start, end) {
  const out = []
  for (let d = new Date(`${start}T12:00:00Z`); d <= new Date(`${end}T12:00:00Z`); d = new Date(d.getTime() + 86400000)) out.push(d.toISOString().slice(0, 10))
  return out
}

// ── build ───────────────────────────────────────────────────────────────────
async function build({ round, start, end, limit, apply, autoApprove = false, log = console.log }) {
  if (!ROUNDS[round]) throw new Error(`no template for round ${round}`)
  const console = { log }
  const client = sb()
  const today = laDay()
  const cards = await all(client, "relationships", "id, name, email, notes, status, ladder, category", (q) => q.eq("ladder", "C").in("category", WARM_CATEGORIES).eq("status", "active").not("email", "is", null))
  const existing = new Set((await all(client, "warm_emails", "id, relationship_id", (q) => q.eq("round", round))).map((r) => r.relationship_id))
  const supp = new Set((await all(client, "suppression", "id, email")).map((s) => lc(s.email)).filter(Boolean))
  // An address the campaign already knows is dead or opted out (bounced, unsubscribed…) is skipped too.
  for (const c of await all(client, "campaign_contacts", "id, email, status", (q) => q.in("status", DEAD_EMAIL_STATUSES))) if (c.email) supp.add(lc(c.email))
  const since = new Date(Date.now() - 7 * 86400000).toISOString()
  const recent = new Set((await all(client, "relationship_touches", "id, relationship_id", (q) => q.gte("occurred_at", since))).map((t) => t.relationship_id))
  const seenEmail = new Set()
  let todo = cards.filter((c) => !existing.has(c.id) && /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(lc(c.email)))
  todo = todo.filter((c) => { const e = lc(c.email); if (seenEmail.has(e)) return false; seenEmail.add(e); return true })
  if (limit) todo = todo.slice(0, limit)
  console.log(`round ${round}: ${cards.length} warm cards with an email, ${existing.size} already built, ${todo.length} to build`)
  const days = daysBetween(start, end)
  const rows = []
  let i = 0
  const one = async (c) => {
    const email = lc(c.email)
    const row = { round, relationship_id: c.id, email, subject: ROUNDS[round].subject, status: "draft", updated_at: new Date().toISOString() }
    if (supp.has(email)) { rows.push({ ...row, body: "", status: "skipped", note: "on the do-not-email list" }); return }
    let v = null
    try { v = await verifyEmail(email) } catch (e) { v = { result: "unknown", reason: `verify error: ${e.message}` } }
    row.verify_result = `${v.result}${v.accept_all ? " (catch-all)" : ""}${v.reason ? ` · ${v.reason}` : ""}`
    let o = { first_name: "", opener: "" }
    try { o = await writeOpener(c, today) } catch (e) { row.note = `opener failed: ${e.message}` }
    row.first_name = o.first_name || null
    row.opener = o.opener || null
    row.body = renderText(round, o.first_name, o.opener)
    if (v.result === "undeliverable") { row.status = "skipped"; row.note = "address check: undeliverable" }
    else if (v.result === "unknown") { row.status = "held"; row.note = "address check could not confirm it" }
    else if (recent.has(c.id)) {
      if (autoApprove) { row.status = "approved"; row.send_on = end; row.note = "talked in the last 7 days: sent on the round's last day" }
      else { row.status = "held"; row.note = "talked in the last 7 days" }
    } else if (autoApprove) row.status = "approved"
    rows.push(row)
    i++
    if (i % 25 === 0) console.log(`  ${i}/${todo.length}…`)
  }
  const queue = [...todo]
  await Promise.all(Array.from({ length: 6 }, async () => { while (queue.length) await one(queue.shift()) }))
  rows.sort((a, b) => a.email.localeCompare(b.email))
  // spread the sendable ones evenly over the days
  const sendable = rows.filter((r) => (r.status === "draft" || r.status === "approved") && !r.send_on)
  sendable.forEach((r, k) => { r.send_on = days[Math.floor((k * days.length) / sendable.length)] })
  const tally = rows.reduce((m, r) => ((m[r.status] = (m[r.status] || 0) + 1), m), {})
  console.log(`built: ${JSON.stringify(tally)} · ~${Math.ceil(sendable.length / days.length)}/day over ${days.length} days (${start} → ${end})`)
  console.log(`with a personal opener: ${rows.filter((r) => r.opener).length}`)
  if (!apply) { for (const r of rows.slice(0, 8)) console.log(`\n--- ${r.email} [${r.status}${r.note ? `: ${r.note}` : ""}]\n${r.body}`); console.log("\nDRY RUN — add --apply to save"); return rows }
  for (let k = 0; k < rows.length; k += 100) {
    const { error } = await client.from("warm_emails").upsert(rows.slice(k, k + 100), { onConflict: "round,relationship_id" })
    if (error) throw new Error(`save: ${error.message}`)
  }
  console.log(`saved ${rows.length} rows`)
  return rows
}

// ── autojoin (the engine, once a day) ──────────────────────────────────────
/** Claims a once-only key in campaign_settings; false when it was already taken. */
async function claimKey(client, key) {
  const { error } = await client.from("campaign_settings").insert({ key, value: { at: new Date().toISOString() }, updated_at: new Date().toISOString() })
  if (!error) return true
  if (error.code === "23505") return false
  throw new Error(`claim ${key}: ${error.message}`)
}

/** New C cards join the running round, approved (Ryan 2026-12-10). Returns { joined, note }. */
export async function runWarmAutoJoin({ dryRun = false, log = console.log, now = new Date() } = {}) {
  const today = laDay(now)
  const round = currentRound(today)
  if (!round) return { joined: [], note: "no round running (next month's email isn't written yet)" }
  if (laHour(now) < 8) return { joined: [], note: "before 8 AM" }
  const client = sb()
  if (!dryRun && !(await claimKey(client, `warm_autojoin:${today}`))) return { joined: [], note: "already ran today" }
  // Late in the day, today's share has gone out: start tomorrow (or the last day).
  const tomorrow = new Date(new Date(`${today}T12:00:00Z`).getTime() + 86400000).toISOString().slice(0, 10)
  const start = laHour(now) < 15 ? today : tomorrow <= round.end ? tomorrow : round.end
  const rows = await build({ round: round.key, start, end: round.end, apply: !dryRun, autoApprove: true, log: () => {} })
  const joined = rows.map((r) => ({ email: r.email, status: r.status, send_on: r.send_on ?? null, note: r.note ?? null }))
  for (const j of joined) log(`warm email ${dryRun ? "would add" : "added"} ${j.email} to round ${round.key}: ${j.status}${j.send_on ? ` on ${j.send_on}` : ""}${j.note ? ` (${j.note})` : ""}`)
  return { joined, note: joined.length ? null : "no new C cards" }
}

// ── Friday sample (Ryan 2026-12-10) ─────────────────────────────────────────
const escHtml = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
/** Friday from 8 AM Pacific, once: 10 random warm emails sent in the last 7 days. Returns { file, caption } or { note }. */
export async function runWarmWeeklySample({ dryRun = false, force = false, now = new Date(), pick = 10 } = {}) {
  const today = laDay(now)
  const weekday = now.toLocaleDateString("en-US", { timeZone: "America/Los_Angeles", weekday: "short" })
  if (!force && (weekday !== "Fri" || laHour(now) < 8)) return { note: "not Friday morning" }
  const client = sb()
  const since = new Date(now.getTime() - 7 * 86400000).toISOString()
  const sent = await all(client, "warm_emails", "id, relationship_id, email, first_name, subject, body, sent_at", (q) => q.eq("status", "sent").gte("sent_at", since))
  if (!sent.length) return { note: "no warm emails went out this week" }
  if (!dryRun && !force && !(await claimKey(client, `warm_sample:${today}`))) return { note: "already sent today" }
  const chosen = [...sent].sort(() => Math.random() - 0.5).slice(0, pick).sort((a, b) => a.sent_at.localeCompare(b.sent_at))
  const names = new Map()
  for (const r of chosen) {
    const { data } = await client.from("relationships").select("name, category").eq("id", r.relationship_id).maybeSingle()
    names.set(r.id, data ? `${data.name}${data.category ? ` · ${data.category}` : ""}` : r.email)
  }
  const fmt = (iso) => new Date(iso).toLocaleString("en-US", { timeZone: "America/Los_Angeles", weekday: "short", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" })
  const cards = chosen.map((r, i) => `<section><h2>${i + 1}. ${escHtml(names.get(r.id))}</h2><p class="meta">To ${escHtml(r.email)} · ${escHtml(fmt(r.sent_at))} · “${escHtml(r.subject)}”</p><pre>${escHtml(r.body)}</pre></section>`).join("\n")
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Warm emails this week</title><style>body{font:16px/1.5 -apple-system,system-ui,sans-serif;max-width:680px;margin:0 auto;padding:16px;color:#222}h1{font-size:22px}h2{font-size:18px;margin:28px 0 2px}.meta{color:#666;font-size:14px;margin:0 0 8px}pre{white-space:pre-wrap;font:inherit;background:#f6f6f4;border-radius:8px;padding:12px;margin:0}</style></head><body><h1>Warm emails, week ending ${escHtml(fmt(now.toISOString()).split(",").slice(0, 3).join(","))}</h1><p>${chosen.length} of the ${sent.length} sent in the last 7 days, picked at random.</p>${cards}</body></html>`
  const file = path.join(os.tmpdir(), `warm-emails-${today}.html`)
  fs.writeFileSync(file, html)
  // A PDF reads best in Telegram on the phone; the HTML goes if Chrome won't start.
  let out = file
  try {
    const { chromium } = createRequire(import.meta.url)("playwright")
    const browser = await chromium.launch({ channel: "chrome" }).catch(() => chromium.launch())
    try {
      const page = await browser.newPage()
      await page.setContent(html, { waitUntil: "load" })
      out = file.replace(/\.html$/, ".pdf")
      await page.pdf({ path: out, format: "Letter", printBackground: true, margin: { top: "0.5in", bottom: "0.5in", left: "0.5in", right: "0.5in" } })
    } finally { await browser.close() }
  } catch (e) { out = file }
  return { file: out, caption: `📬 Warm emails this week: ${sent.length} went out. Here are ${chosen.length} at random.`, count: chosen.length, total: sent.length }
}

// ── status / preview / approve ─────────────────────────────────────────────
async function status({ round }) {
  const rows = await all(sb(), "warm_emails", "id, status, send_on, note", (q) => q.eq("round", round))
  const by = rows.reduce((m, r) => ((m[r.status] = (m[r.status] || 0) + 1), m), {})
  const days = rows.filter((r) => r.send_on && ["draft", "approved"].includes(r.status)).reduce((m, r) => ((m[r.send_on] = (m[r.send_on] || 0) + 1), m), {})
  console.log(`round ${round}: ${rows.length} rows`, by)
  console.log("per day:", Object.entries(days).sort().map(([d, n]) => `${d.slice(5)}:${n}`).join(" "))
  const notes = rows.filter((r) => r.note).reduce((m, r) => ((m[r.note] = (m[r.note] || 0) + 1), m), {})
  console.log("notes:", notes)
}
async function preview({ round, day, to }) {
  const client = sb()
  const rows = await all(client, "warm_emails", "id, email, first_name, opener, subject, body, status, send_on", (q) => q.eq("round", round).in("status", ["draft", "approved"]).eq("send_on", day ?? laDay()))
  for (const r of rows) console.log(`• ${r.first_name || "(no first name)"} <${r.email}> — ${r.opener || "(default opener)"}`)
  if (to && rows[0]) {
    const gmail = await gmailClientFor(WARM_FROM)
    const r = rows[0]
    const res = await gmail.users.messages.send({ userId: "me", requestBody: { raw: b64url(buildMime({ to, subject: r.subject, body: r.body, header: ROUNDS[round].header })) } })
    console.log(`sample (${r.email}'s version) sent to ${to}: ${res.data.id}`)
  }
}
async function approve({ round }) {
  const { data, error } = await sb().from("warm_emails").update({ status: "approved", updated_at: new Date().toISOString() }).eq("round", round).eq("status", "draft").select("id")
  if (error) throw new Error(error.message)
  console.log(`approved ${data.length}`)
}

// ── send (the engine's warm-email pass) ────────────────────────────────────
/** Sends the approved rows due today, a share per tick. Returns { sent, skipped, note }. */
export async function runWarmEmailSend({ dryRun = false, log = console.log } = {}) {
  const now = new Date()
  const hour = laHour(now)
  const today = laDay(now)
  if (hour < SEND_START_HOUR || hour >= SEND_END_HOUR) return { sent: [], skipped: [], note: "outside the 9 AM–5 PM send window" }
  const client = sb()
  const due = await all(client, "warm_emails", "id, round, relationship_id, email, subject, body, send_on", (q) => q.eq("status", "approved").lte("send_on", today))
  if (!due.length) return { sent: [], skipped: [], note: "nothing due" }
  // Spread today's share across the window: send what the clock says should be out by now.
  const { count: sentToday } = await client.from("warm_emails").select("id", { count: "exact", head: true }).eq("status", "sent").gte("sent_at", new Date(`${today}T00:00:00-08:00`).toISOString())
  const total = due.length + (sentToday ?? 0)
  const shouldBe = Math.ceil(total * Math.min(1, (hour - SEND_START_HOUR + 0.34) / (SEND_END_HOUR - SEND_START_HOUR)))
  const n = Math.max(0, Math.min(due.length, shouldBe - (sentToday ?? 0), 4))
  if (!n) return { sent: [], skipped: [], note: `on pace (${sentToday} sent today)` }
  const supp = new Set((await all(client, "suppression", "id, email")).map((s) => lc(s.email)).filter(Boolean))
  // 2026-12-09: an address that bounced or failed the check AFTER the round
  // was built (a cold send, an earlier warm send) is skipped too. Until now
  // only the build looked at the campaign list; the send looked at suppression.
  const dead = new Map()
  for (const c of await all(client, "campaign_contacts", "id, email, status", (q) => q.in("status", DEAD_EMAIL_STATUSES))) if (c.email) dead.set(lc(c.email), c.status)
  const gmail = dryRun ? null : await gmailClientFor(WARM_FROM)
  const sent = [], skipped = []
  for (const r of due.slice(0, n)) {
    const { data: card } = await client.from("relationships").select("name, ladder, status, email, category").eq("id", r.relationship_id).maybeSingle()
    const why = !card ? "card deleted" : card.status === "do_not_contact" ? "card is do-not-contact" : card.ladder !== "C" ? `card is no longer warm (${card.ladder ?? "unsorted"})` : supp.has(lc(r.email)) ? "on the do-not-email list" : dead.has(lc(r.email)) ? `address is ${dead.get(lc(r.email))} on the campaign list` : null
    if (why) {
      skipped.push({ email: r.email, why })
      if (!dryRun) await client.from("warm_emails").update({ status: "skipped", note: why, updated_at: new Date().toISOString() }).eq("id", r.id)
      continue
    }
    if (dryRun) { sent.push({ email: r.email, name: card.name, dry: true }); continue }
    try {
      const res = await gmail.users.messages.send({ userId: "me", requestBody: { raw: b64url(buildMime({ to: r.email, subject: r.subject, body: r.body, header: ROUNDS[r.round]?.header })) } })
      await client.from("warm_emails").update({ status: "sent", sent_at: new Date().toISOString(), gmail_message_id: res.data.id, gmail_thread_id: res.data.threadId, updated_at: new Date().toISOString() }).eq("id", r.id)
      await ensureReplyContact(client, r, card, res.data.threadId)
      await client.from("relationship_touches").insert({ relationship_id: r.relationship_id, modality: "email", action: "sent", message: `${r.subject}\n${r.body}`.slice(0, 4000), category_at_touch: card?.category ?? "Agent", tier_at_touch: "C", gmail_message_id: res.data.id, gmail_thread_id: res.data.threadId })
      sent.push({ email: r.email, name: card.name })
    } catch (e) {
      await client.from("warm_emails").update({ status: "failed", error: String(e?.message ?? e).slice(0, 300), updated_at: new Date().toISOString() }).eq("id", r.id)
      skipped.push({ email: r.email, why: `send failed: ${e?.message ?? e}` })
    }
  }
  for (const s of sent) log(`warm email ${dryRun ? "would go" : "sent"} to ${s.name} <${s.email}>`)
  for (const s of skipped) log(`warm email to ${s.email} skipped: ${s.why}`)
  return { sent, skipped, note: null }
}

// ── canary (Ryan 2026-12-08: "keep a close eye on both emails") ─────────────
// The cold engine's daily canary only rides on cold sends, and offers no
// longer sends cold. This mirrors one of today's real warm emails (greeting
// swapped to Ryan, same MIME + header image) into the judge inbox so the
// engine's judge pass reads where the warm email lands, like it does for buys.
/** Sends the canary copy of today's newest warm email to `to` under `tag` (e.g. "[C38 offers]"). Returns { subject } or null when no warm email went out today. */
export async function sendWarmCanary({ to, tag, dryRun = false }) {
  const today = laDay()
  const { data: sample, error } = await sb().from("warm_emails").select("round, subject, body").eq("status", "sent").gte("sent_at", new Date(`${today}T00:00:00-08:00`).toISOString()).order("sent_at", { ascending: false }).limit(1).maybeSingle()
  if (error) throw new Error(`warm canary sample: ${error.message}`)
  if (!sample?.body) return null
  const subject = `${tag} ${sample.subject}`
  const body = sample.body.replace(/^(Hi|Hey|Hello) [^\n,]*,/, "Hi Ryan,")
  if (dryRun) return { subject, dry: true }
  const gmail = await gmailClientFor(WARM_FROM)
  await gmail.users.messages.send({ userId: "me", requestBody: { raw: b64url(buildMime({ to, subject, body, header: ROUNDS[sample.round]?.header })) } })
  return { subject }
}

/** A reply to a warm email is matched by the sender's address on campaign_contacts
 * (lib/campaignInbox.ts) — make sure one exists. Paused + card C, so the cold
 * engine never picks it up (it also checks the card's lane). */
// The thread id goes on the contact too: a bounce notice lands in the same
// Gmail thread and is matched by it (findContactByThread), so a dead warm
// address gets marked bounced and the next round's build leaves it out.
async function ensureReplyContact(client, r, card, threadId) {
  const { data: hit } = await client.from("campaign_contacts").select("id").eq("email", lc(r.email)).limit(1)
  if (hit?.length) { await client.from("campaign_contacts").update({ gmail_thread_id: threadId, updated_at: new Date().toISOString() }).eq("id", hit[0].id); return }
  const name = String(card.name ?? "").trim() || r.email
  const [first, ...rest] = name.split(/\s+/)
  await client.from("campaign_contacts").insert({ name, first_name: first || null, last_name: rest.join(" ") || null, email: lc(r.email), status: "paused", touch_number: 0, cohort: "warm", gmail_thread_id: threadId, relationship_id: r.relationship_id, import_flags: ["warm-email"], raw: { imported_from: "warm-email", round: r.round } })
}

// ── CLI ─────────────────────────────────────────────────────────────────────
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const args = process.argv.slice(2)
  const opt = (k) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : undefined }
  const cmd = args[0]
  const round = opt("round") ?? laDay().slice(0, 7)
  try {
    if (cmd === "build") await build({ round, start: opt("start") ?? laDay(), end: opt("end") ?? laDay(), limit: Number(opt("limit")) || 0, apply: args.includes("--apply") })
    else if (cmd === "status") await status({ round })
    else if (cmd === "preview") await preview({ round, day: opt("day"), to: opt("to") })
    else if (cmd === "approve") await approve({ round })
    else if (cmd === "send") console.log(await runWarmEmailSend({ dryRun: args.includes("--dry-run") }))
    else if (cmd === "autojoin") console.log(await runWarmAutoJoin({ dryRun: args.includes("--dry-run") }))
    else if (cmd === "sample") console.log(await runWarmWeeklySample({ dryRun: args.includes("--dry-run"), force: args.includes("--force") }))
    else console.log("usage: build | status | preview | approve | send | autojoin | sample  (see the header)")
  } catch (e) {
    console.error(e?.message ?? e)
    process.exit(1)
  }
}
