#!/usr/bin/env node
/**
 * Warm list — carry Ryan's picks (warm_candidates.decision) into the system.
 *
 *   node scripts/warm-list-apply.mjs            # dry run
 *   node scripts/warm-list-apply.mjs --apply
 *
 * warm → a Relationships card on ladder C (warm). An existing card that is
 *        unsorted or D moves to C; A/B/C stay; E / do-not-contact are never
 *        touched (the sort already cut those). No card → a new Agent card, C,
 *        with what they said as its first note. The campaign lanes read the
 *        card, so anyone of them on the cold list stops getting cold email.
 * cold → onto the cold list (campaign_contacts, waiting for email #1) unless
 *        already there or on the do-not-email list. No card.
 * cut  → nothing.
 * Each applied row gets applied_at, so re-running only does what's new.
 */
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { createClient } from "@supabase/supabase-js"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, "..")
for (const line of fs.readFileSync(path.join(REPO_ROOT, ".env.local"), "utf-8").split(/\r?\n/)) {
  const eq = line.indexOf("=")
  if (eq < 0 || line.trim().startsWith("#")) continue
  const key = line.slice(0, eq).trim()
  let val = line.slice(eq + 1).trim()
  if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1)
  if (process.env[key] === undefined) process.env[key] = val
}
const sb = createClient(process.env.LRG_SUPABASE_URL, process.env.LRG_SUPABASE_SERVICE_KEY, { auth: { persistSession: false } })
const APPLY = process.argv.includes("--apply")
const now = () => new Date().toISOString()
const lc = (s) => String(s ?? "").trim().toLowerCase()

async function all(table, cols, mod = (q) => q) {
  const out = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await mod(sb.from(table).select(cols)).order("id").range(from, from + 999)
    if (error) throw new Error(`${table}: ${error.message}`)
    out.push(...data)
    if (data.length < 1000) break
  }
  return out
}

/** "Ronan, Lauren" → "Lauren Ronan"; strips stray symbols; a bare email stays as is. */
function cleanName(name, email) {
  let n = String(name ?? "").replace(/[^\p{L}\p{N} .,'&()-]/gu, " ").replace(/\s+/g, " ").trim()
  if (/^[^,]+,\s*[^,]+$/.test(n) && !/\b(inc|llc|group|team)\b/i.test(n)) n = n.split(",").map((s) => s.trim()).reverse().join(" ")
  return n || email
}
const firstName = (n) => (n.split(/\s+/)[0] || "").replace(/[^\p{L}'-]/gu, "") || null

const picks = await all("warm_candidates", "id, email, name, brokerage, last_exchange, said, decision, relationship_id", (q) => q.not("decision", "is", null).is("applied_at", null))
const cards = await all("relationships", "id, name, email, ladder, status, category")
const cardById = new Map(cards.map((c) => [c.id, c]))
const cardByEmail = new Map(cards.filter((c) => c.email).map((c) => [lc(c.email), c]))
const cold = await all("campaign_contacts", "id, email, alt_emails")
const onCold = new Set()
for (const c of cold) for (const e of [c.email, ...(c.alt_emails ?? [])]) if (e) onCold.add(lc(e))
const supp = new Set((await all("suppression", "id, email")).map((s) => lc(s.email)).filter(Boolean))

const plan = { warmNew: [], warmMove: [], warmKeep: [], coldAdd: [], coldSkip: [], cut: [] }
for (const p of picks) {
  const email = lc(p.email)
  if (p.decision === "cut") { plan.cut.push(p); continue }
  if (p.decision === "cold") {
    if (onCold.has(email) || supp.has(email)) plan.coldSkip.push(p)
    else plan.coldAdd.push(p)
    continue
  }
  // warm
  const card = (p.relationship_id && cardById.get(p.relationship_id)) || cardByEmail.get(email)
  if (!card) plan.warmNew.push(p)
  else if (card.status !== "do_not_contact" && (card.ladder == null || card.ladder === "D")) plan.warmMove.push({ p, card })
  else plan.warmKeep.push({ p, card })
}
console.log(`warm: ${plan.warmNew.length} new cards, ${plan.warmMove.length} existing cards → C, ${plan.warmKeep.length} left as they are`)
for (const { p, card } of plan.warmKeep) console.log(`   kept: ${card.name} (${card.ladder ?? "-"}, ${card.status})`)
console.log(`cold: ${plan.coldAdd.length} added to the cold list, ${plan.coldSkip.length} already there or do-not-email`)
console.log(`cut: ${plan.cut.length}`)
if (!APPLY) { console.log("\nDRY RUN — add --apply to write"); process.exit(0) }

const day = new Date().toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "America/Los_Angeles" })
const done = []
for (const p of plan.warmNew) {
  const name = cleanName(p.name, p.email)
  const bits = [p.said, p.brokerage, p.last_exchange ? `last email ${p.last_exchange}` : null].filter(Boolean)
  const { data, error } = await sb.from("relationships").insert({
    name, email: lc(p.email), phone: null, category: "Agent", tier: "C", ladder: "C", ladder_at: now(),
    notes: `${day}: added to the warm list from your inbox. ${bits.join(" · ")}`,
    source: "warm-list-2026-12-07", status: "active", enriched_at: now(),
  }).select("id").single()
  if (error) { console.error(`card for ${p.email}: ${error.message}`); continue }
  done.push({ id: p.id, relationship_id: data.id })
}
for (const { p, card } of plan.warmMove) {
  const { error } = await sb.from("relationships").update({ ladder: "C", tier: "C", ladder_at: now(), status: "active", cleanup_verdict: null }).eq("id", card.id)
  if (error) { console.error(`move ${card.name}: ${error.message}`); continue }
  done.push({ id: p.id, relationship_id: card.id })
}
for (const { p, card } of plan.warmKeep) done.push({ id: p.id, relationship_id: card.id })
const rows = plan.coldAdd.map((p) => {
  const name = cleanName(p.name, p.email)
  const [, ...rest] = name.split(/\s+/)
  return { name, first_name: firstName(name), last_name: rest.join(" ") || null, email: lc(p.email), status: "active", touch_number: 0, next_touch_at: now(), import_flags: ["warm-list-cold-2026-12-07"], raw: { imported_from: "warm-list-apply", said: p.said, brokerage: p.brokerage, last_exchange: p.last_exchange, imported_at: now() } }
})
for (let i = 0; i < rows.length; i += 200) {
  const { error } = await sb.from("campaign_contacts").insert(rows.slice(i, i + 200))
  if (error) throw new Error(`cold add: ${error.message}`)
}
for (const p of [...plan.coldAdd, ...plan.coldSkip, ...plan.cut]) done.push({ id: p.id })
for (const d of done) {
  const patch = { applied_at: now(), updated_at: now() }
  if (d.relationship_id) patch.relationship_id = d.relationship_id
  const { error } = await sb.from("warm_candidates").update(patch).eq("id", d.id)
  if (error) console.error(`mark ${d.id}: ${error.message}`)
}
console.log(`applied ${done.length} picks`)
