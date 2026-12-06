#!/usr/bin/env node
/**
 * Agent funnel (2026-12-06) — one-time wiring and the launch switch.
 *
 *   node scripts/agent-funnel-setup.mjs report            read-only: where every campaign contact stands
 *   node scripts/agent-funnel-setup.mjs wire [--apply]    link cards ↔ list, add ladder-D agents missing from
 *                                                         the list, clear the old queue, turn address checking on
 *   node scripts/agent-funnel-setup.mjs launch --copy <file.json> [--reset-all] [--apply]
 *                                                         Ryan-approved copy in → templates 1 and 2, burner reset
 *                                                         to its first rung and un-paused, round 1 started.
 *                                                         People who already had email #1 keep their place and get
 *                                                         #2 after everyone else has had #1; --reset-all sends
 *                                                         #1 to everyone again instead (only on Ryan's say-so).
 *
 * Dry by default: without --apply nothing is written. `launch` refuses to
 * run without a copy file holding both emails ({ "1": { subject, body },
 * "2": { subject, body } }); the copy must be Ryan-approved first.
 */
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { createClient } from "@supabase/supabase-js"
import { fetchLaneIndex, laneOf, cardFor } from "./campaign-lanes.mjs"
import { loadSenderConfig, stateKey, freshState } from "./campaign-senders.mjs"
import { COLD_ROUND_KEY } from "./campaign-rounds.mjs"
import { AUTO_SEND_KEY } from "./campaign-gates.mjs"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
for (const line of fs.readFileSync(path.join(__dirname, "..", ".env.local"), "utf-8").split(/\r?\n/)) {
  const eq = line.indexOf("=")
  if (eq < 0 || line.trim().startsWith("#")) continue
  let val = line.slice(eq + 1).trim()
  if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1)
  if (process.env[line.slice(0, eq).trim()] === undefined) process.env[line.slice(0, eq).trim()] = val
}
const sb = createClient(process.env.LRG_SUPABASE_URL, process.env.LRG_SUPABASE_SERVICE_KEY, { auth: { persistSession: false } })
const [cmd, ...rest] = process.argv.slice(2)
const apply = rest.includes("--apply")
const argOf = (flag) => { const i = rest.indexOf(flag); return i >= 0 ? rest[i + 1] : null }
const say = (m) => console.log(m)
const nowIso = () => new Date().toISOString()
const lc = (s) => String(s ?? "").trim().toLowerCase()

async function all(table, cols, mod = (q) => q) {
  const out = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await mod(sb.from(table).select(cols)).order("id", { ascending: true }).range(from, from + 999)
    if (error) throw new Error(`${table}: ${error.message}`)
    out.push(...data)
    if (data.length < 1000) break
  }
  return out
}
const CONTACT_COLS = "id, name, email, alt_emails, phone, alt_phones, relationship_id, status, touch_number, next_touch_at, verify_result, verify_accept_all, verified_at"

async function report() {
  const lanes = await fetchLaneIndex(sb)
  const contacts = await all("campaign_contacts", CONTACT_COLS)
  const tally = {}
  for (const c of contacts) {
    const l = laneOf(c, lanes)
    const k = `${l.lane.padEnd(4)} · ${l.why}`
    tally[k] ??= { total: 0, active: 0 }
    tally[k].total++
    if (c.status === "active" && c.email) tally[k].active++
  }
  say(`campaign list: ${contacts.length} contacts, ${contacts.filter((c) => c.relationship_id).length} linked to a card`)
  for (const [k, v] of Object.entries(tally).sort()) say(`  ${k.padEnd(34)} ${String(v.total).padStart(5)} on the list, ${String(v.active).padStart(5)} active`)
  const cold = contacts.filter((c) => c.status === "active" && c.email && laneOf(c, lanes).lane === "cold")
  const by = {}
  for (const c of cold) { const k = c.touch_number === 0 ? "waiting for #1" : c.touch_number === 1 ? "had #1" : "had 2 or more"; by[k] = (by[k] || 0) + 1 }
  say(`the engine may email ${cold.length} people (cold lane, active): ${JSON.stringify(by)}`)
  const { data: open } = await sb.from("campaign_sends").select("id, sender, status").in("status", ["draft", "approved"])
  say(`queued emails not yet sent: ${open?.length ?? 0}`)
  const { data: st } = await sb.from("campaign_settings").select("key, value").in("key", ["verify_required", AUTO_SEND_KEY, COLD_ROUND_KEY])
  for (const r of st ?? []) say(`  setting ${r.key}: ${JSON.stringify(r.value).slice(0, 160)}`)
  const cfg = loadSenderConfig()
  for (const s of cfg.all) {
    const { data } = await sb.from("campaign_settings").select("value").eq("key", stateKey(s.email)).maybeSingle()
    say(`  sender ${s.label}: ${s.enabled ? "enabled" : "DISABLED"}, rung ${data?.value?.step ?? 0} of [${s.ramp.join(", ")}], ${data?.value?.paused ? `PAUSED (${data.value.paused_reason ?? ""})` : "not paused"}`)
  }
}

async function wire() {
  const lanes = await fetchLaneIndex(sb)
  const contacts = await all("campaign_contacts", CONTACT_COLS)
  // 1. link every list entry to its card
  const toLink = []
  for (const c of contacts) {
    const card = cardFor(c, lanes)
    if (card && c.relationship_id !== card.id) toLink.push({ id: c.id, relationship_id: card.id })
  }
  say(`link: ${toLink.length} list entries get their card link (${contacts.filter((c) => c.relationship_id).length} already linked)`)
  // 2. ladder-D agents with an email that are not on the list at all
  const knownEmails = new Set()
  for (const c of contacts) for (const e of [c.email, ...(c.alt_emails ?? [])]) if (e) knownEmails.add(lc(e))
  const linkedCards = new Set(contacts.map((c) => cardFor(c, lanes)?.id).filter(Boolean))
  const supp = await all("suppression", "id, email")
  const suppressed = new Set(supp.map((s) => lc(s.email)).filter(Boolean))
  const toAdd = []
  for (const card of lanes.byId.values()) {
    if (card.category !== "Agent" || card.ladder !== "D" || card.status === "do_not_contact") continue
    const email = lc(card.email)
    if (!/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(email)) continue
    if (linkedCards.has(card.id) || knownEmails.has(email) || suppressed.has(email)) continue
    const name = String(card.name ?? "").trim()
    const [first, ...restName] = name.split(/\s+/)
    toAdd.push({ name: name || email, first_name: first || null, last_name: restName.join(" ") || null, email, phone: card.phone ? String(card.phone).trim() : null, status: "active", touch_number: 0, next_touch_at: nowIso(), cohort: "relationships", relationship_id: card.id, import_flags: ["agent-funnel-2026-12-06"], raw: { relationships_id: card.id, ladder: "D", imported_from: "agent-funnel-setup", imported_at: nowIso() } })
  }
  say(`add: ${toAdd.length} ladder-D agents join the cold list${toAdd.length ? ": " + toAdd.map((a) => a.name).join(", ") : ""}`)
  // 3. the old queue
  const { data: open, error: oErr } = await sb.from("campaign_sends").select("id").in("status", ["draft", "approved"])
  if (oErr) throw new Error(oErr.message)
  say(`queue: ${open.length} queued emails get cleared (written under the old rules)`)
  say(`setting: address checking (verify_required) turns ON`)
  if (!apply) { say("\nDRY RUN — nothing written. Add --apply to do it."); return }
  for (let i = 0; i < toLink.length; i++) {
    const { error } = await sb.from("campaign_contacts").update({ relationship_id: toLink[i].relationship_id, updated_at: nowIso() }).eq("id", toLink[i].id)
    if (error) throw new Error(`link ${toLink[i].id}: ${error.message}`)
  }
  if (toAdd.length) { const { error } = await sb.from("campaign_contacts").insert(toAdd); if (error) throw new Error(`add: ${error.message}`) }
  for (let i = 0; i < open.length; i += 200) {
    const { error } = await sb.from("campaign_sends").update({ status: "expired", error: "queue cleared: agent funnel rebuild 2026-12-06" }).in("id", open.slice(i, i + 200).map((r) => r.id))
    if (error) throw new Error(`clear queue: ${error.message}`)
  }
  const { error: vErr } = await sb.from("campaign_settings").upsert({ key: "verify_required", value: { enabled: true, changed_at: nowIso(), changed_by: "agent-funnel-setup" }, updated_at: nowIso() })
  if (vErr) throw new Error(`verify_required: ${vErr.message}`)
  say(`\nDONE: ${toLink.length} linked, ${toAdd.length} added, ${open.length} queued emails cleared, address checking on.`)
}

async function launch() {
  const copyPath = argOf("--copy")
  if (!copyPath) throw new Error("launch needs --copy <file.json> with Ryan-approved copy for emails 1 and 2")
  const copy = JSON.parse(fs.readFileSync(copyPath, "utf-8"))
  for (const t of ["1", "2"]) if (!copy[t]?.subject?.trim() || !copy[t]?.body?.trim()) throw new Error(`copy file: email ${t} needs a subject and a body`)
  const cfg = loadSenderConfig()
  const cold = cfg.all.find((s) => s.email === cfg.sequence.coldSender)
  if (!cold?.enabled) throw new Error(`cold sender ${cfg.sequence.coldSender} is not enabled in config/campaign-senders.json`)
  const lanes = await fetchLaneIndex(sb)
  const contacts = await all("campaign_contacts", CONTACT_COLS)
  const coldList = contacts.filter((c) => c.status === "active" && c.email && laneOf(c, lanes).lane === "cold")
  const resetAll = rest.includes("--reset-all")
  // Anyone past email #2 under the old 11-email sequence is clamped to "had both".
  const reset = resetAll ? coldList : []
  const waiting = coldList.filter((c) => c.touch_number === 0).length
  say(`copy: email #1 "${copy["1"].subject}" · email #2 "${copy["2"].subject}"`)
  say(resetAll
    ? `list: all ${coldList.length} people go back to "waiting for email #1" (history is kept; only the position resets)`
    : `list: ${coldList.length} people. ${waiting} get email #1 first; the ${coldList.length - waiting} who already had it keep their place and get #2 once the rest have had #1`)
  say(`sender: ${cold.email} → rung 0 (${cold.ramp[0]}/day), un-paused; email #2 sends without a daily approval tap; round 1 starts today`)
  if (!apply) { say("\nDRY RUN — nothing written. Add --apply to launch."); return }
  for (const t of [1, 2]) {
    // The rows for #1 and #2 already exist (and carry a required day_offset), so update in place.
    const { data: done, error } = await sb.from("campaign_templates").update({ label: `Cold email #${t} (round 1, 2026-12)`, subject: copy[String(t)].subject.trim(), body: copy[String(t)].body.trim(), updated_at: nowIso() }).eq("touch_number", t).select("touch_number")
    if (error) throw new Error(`template ${t}: ${error.message}`)
    if (!done?.length) throw new Error(`template ${t}: no row to update`)
  }
  for (let i = 0; i < reset.length; i += 200) {
    const { error } = await sb.from("campaign_contacts").update({ touch_number: 0, next_touch_at: nowIso(), updated_at: nowIso() }).in("id", reset.slice(i, i + 200).map((c) => c.id))
    if (error) throw new Error(`reset: ${error.message}`)
  }
  const { data: stRow } = await sb.from("campaign_settings").select("value").eq("key", stateKey(cold.email)).maybeSingle()
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(new Date())
  const st = { ...freshState(), ...(stRow?.value ?? {}), step: 0, entered_step: null, healthy_days: 0, gap_days: 0, held_reason: null, last_change: today, paused: false, paused_reason: null, paused_by: null, paused_until: null, day_stop: null, canary_verdicts: [] }
  const { data: autoRow } = await sb.from("campaign_settings").select("value").eq("key", AUTO_SEND_KEY).maybeSingle()
  for (const [key, value] of [
    [stateKey(cold.email), st],
    [AUTO_SEND_KEY, { ...(autoRow?.value ?? {}), touches: [1, 2], reason: "agent funnel launch: both cold emails unattended (Ryan 2026-12-06)", changed_at: nowIso(), changed_by: "agent-funnel-setup" }],
    [COLD_ROUND_KEY, { number: 1, started_at: nowIso(), alerts: {} }],
  ]) {
    const { error } = await sb.from("campaign_settings").upsert({ key, value, updated_at: nowIso() })
    if (error) throw new Error(`${key}: ${error.message}`)
  }
  say(`\nLAUNCHED: templates saved, ${reset.length} people reset, ${cold.email} at ${cold.ramp[0]}/day, round 1 started.`)
  say(`Emails start in the next send window (7:00 AM to 5:00 PM Pacific). Check with: node scripts/agent-funnel-setup.mjs report`)
}

const run = { report, wire, launch }[cmd]
if (!run) { console.error("usage: agent-funnel-setup.mjs report | wire [--apply] | launch --copy <file.json> [--apply]"); process.exit(2) }
await run()
