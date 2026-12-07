#!/usr/bin/env node
/**
 * Warm list sort — load the mailbox-search candidates into `warm_candidates`,
 * pre-sorted (warm / cold / cut / done) and cross-checked against live data.
 *
 *   node scripts/warm-list-import.mjs                 # dry run: counts + samples
 *   node scripts/warm-list-import.mjs --apply         # upsert (keeps Ryan's decisions)
 *   node scripts/warm-list-import.mjs --file <json>   # default .backups/warm-list-candidates-2026-12-06.json
 *
 * Cross-check per email: the Relationships card (ladder, status), the cold list
 * (campaign_contacts status, bounced / bad email / unsubscribed), suppression.
 * Re-running refreshes suggestion / reason / flags; it never touches
 * decision, decided_at or applied_at.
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

const args = process.argv.slice(2)
const APPLY = args.includes("--apply")
const fileArg = args.indexOf("--file")
const FILE = fileArg >= 0 ? args[fileArg + 1] : path.join(REPO_ROOT, ".backups/warm-list-candidates-2026-12-06.json")

async function fetchAll(table, cols) {
  const out = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from(table).select(cols).order("id").range(from, from + 999)
    if (error) throw new Error(`${table}: ${error.message}`)
    out.push(...data)
    if (data.length < 1000) break
  }
  return out
}

const low = s => (s || "").trim().toLowerCase()
const normName = s => low(s).replace(/[^a-z ]/g, " ").replace(/\s+/g, " ").trim()

// ── Pre-sort rules (Ryan's buy box, 12-7: off-market South Bay houses that
//    need work + 4–10 unit buildings; he is the actual buyer — wholesalers out).
const OUT_OF_AREA = /\b(reno|nevada|sacramento|fresno|stockton|modesto|tracy|monterey|pacific grove|carmel|salinas|los angeles|southern california|texas|arizona|oregon|florida)\b/i
const SANTA_CRUZ = /\b(santa cruz|capitola|scotts valley|aptos|watsonville|soquel|ben lomond)\b/i
const WHOLESALER = /wholesal|disposition|investment solutions|capital homes investments|property investment llc/i
const NOT_AN_AGENT = /flat-fee|lender|mortgage|loan officer|escrow officer|title rep|contractor\b/i
const SF_SALE_BUYER_SIDE = /replied to his off-market sf 6-unit|got his 407 lyon|questions on his 407 lyon|engaged on his sf 6-unit|passed on his sf 6-unit|brought a cash buyer for his sf 6-unit|asked for (the )?(om|financials)|his haight/i

function presort(r, live) {
  const t = `${r.brokerage_or_role || ""} ${r.what_they_said || ""} ${r.notes || ""}`
  const year = Number((r.last_exchange_date || "").slice(0, 4)) || 0
  const rec = r.recommend || ""

  // Live cross-checks first: they beat the mailbox read.
  if (live.suppressed) return ["cut", "On the do-not-email list (suppressed)"]
  if (live.cold && ["unsubscribed", "suppressed"].includes(live.cold.status)) return ["cut", `Cold list says ${live.cold.status}`]
  if (live.card && live.card.category && live.card.category !== "Agent") return ["cut", `On your Relationships tab as ${live.card.category}, not an agent`]
  if (live.card && live.card.status === "do_not_contact") return ["cut", "Card is marked do-not-contact"]
  if (live.card && live.card.ladder === "E") return ["cut", "Card is on Let go"]
  if (live.card && ["A", "B", "C"].includes(live.card.ladder)) return ["done", `Already ${live.card.ladder === "C" ? "warm" : live.card.ladder} on the card`]
  if (live.card && live.card.ladder === "D") return ["cold", "Card is on D (cold) from your agent sort"]
  if (live.cold && ["bounced", "bad_email"].includes(live.cold.status)) return ["cut", "This email bounced on the cold list"]

  if (rec.startsWith("exclude") && /let go|on E\b/i.test(rec)) return ["cut", "Card is on Let go"]
  if (rec.startsWith("exclude")) return ["cut", rec.replace(/^exclude:\s*/, "").replace(/^./, c => c.toUpperCase())]
  if (rec.startsWith("already")) return ["done", "Already warm or higher"]

  if (WHOLESALER.test(t)) return ["cut", "Wholesaler, not an agent"]
  if (NOT_AN_AGENT.test(t)) return ["cut", "Not a listing agent"]
  if (OUT_OF_AREA.test(t)) return ["cut", "Outside your area"]
  if (SF_SALE_BUYER_SIDE.test(t)) return ["cold", "Answered your SF 6-unit sale as a buyer's agent"]
  if (SANTA_CRUZ.test(t)) return ["cold", "Santa Cruz area, outside the South Bay"]

  if (r.confidence === "low") return ["cold", "Thin history (a greeting or one line)"]
  if (r.confidence === "medium") {
    if (r.kind === "pitched a deal" && year >= 2024) return ["warm", "Sent you a deal"]
    return ["cold", "Light history"]
  }
  // high confidence
  if (r.kind === "pitched a deal") return ["warm", "Sent you a deal"]
  if (r.kind === "working relationship (offers, escrow, showings)") return ["warm", "Worked a deal with you"]
  if (year <= 2022) return ["cold", `Only "keep you in mind", last in ${year}`]
  return ["warm", r.kind === "asked how it works / what he buys" ? "Asked what you buy" : "Said they'd keep you in mind"]
}

const rows = JSON.parse(fs.readFileSync(FILE, "utf-8"))
console.log(`candidates in file: ${rows.length}`)

const [cards, cold, supp] = await Promise.all([
  fetchAll("relationships", "id, name, email, status, ladder, category"),
  fetchAll("campaign_contacts", "id, email, alt_emails, status"),
  fetchAll("suppression", "id, email"),
])
const cardByEmail = new Map(cards.filter(c => c.email).map(c => [low(c.email), c]))
// Same person, different email: match "first last" (also "Last, First").
const nameKey = s => {
  const p = normName(/,/.test(s || "") ? s.split(",").reverse().join(" ") : s).split(" ").filter(Boolean)
  return p.length < 2 ? null : `${p[0]} ${p[p.length - 1]}`
}
const cardsByName = new Map()
for (const c of cards) { const k = nameKey(c.name); if (k) cardsByName.set(k, cardsByName.has(k) ? null : c) } // null = ambiguous
const coldByEmail = new Map()
for (const c of cold) {
  if (c.email) coldByEmail.set(low(c.email), c)
  for (const a of c.alt_emails || []) if (a && !coldByEmail.has(low(a))) coldByEmail.set(low(a), c)
}
const suppSet = new Set(supp.filter(s => s.email).map(s => low(s.email)))

// Same person under two addresses: the first (most recent) keeps the row's
// suggestion, later ones are flagged as duplicates.
const seenName = new Map()
const out = []
const seenEmail = new Set()
const sorted = [...rows].sort((a, b) => (b.last_exchange_date || "").localeCompare(a.last_exchange_date || ""))
for (const r of sorted) {
  const email = low(r.email)
  if (!email || seenEmail.has(email)) continue
  seenEmail.add(email)
  const nk = nameKey(r.name)
  const live = { card: cardByEmail.get(email) || (nk && cardsByName.get(nk)) || null, cold: coldByEmail.get(email) || null, suppressed: suppSet.has(email) }
  let [suggestion, reason] = presort(r, live)
  const flags = []
  if (live.card) flags.push(`Card: ${live.card.name || "unnamed"} (${[live.card.category, live.card.ladder].filter(Boolean).join(", ")})${low(live.card.email) === email ? "" : " by name"}`)
  else flags.push("No card")
  if (live.cold) flags.push(`On cold list (${live.cold.status})`)
  if (live.suppressed) flags.push("Suppressed")
  const nn = normName(r.name)
  let duplicateOf = null
  if (nn && nn.includes(" ") && seenName.has(nn)) {
    duplicateOf = seenName.get(nn)
    flags.push(`Same person as ${duplicateOf}`)
    if (suggestion === "warm" || suggestion === "cold") { suggestion = "cut"; reason = `Second email for the same person (${duplicateOf})` }
  } else if (nn && nn.includes(" ")) seenName.set(nn, email)
  out.push({
    email,
    name: r.name || null,
    brokerage: r.brokerage_or_role || null,
    last_exchange: r.last_exchange_date || null,
    kind: r.kind || null,
    said: r.what_they_said || null,
    mailboxes: r.mailboxes || [],
    confidence: r.confidence || null,
    suggestion,
    reason,
    flags,
    relationship_id: live.card?.id || null,
    card_ladder: live.card?.ladder || null,
    cold_status: live.cold?.status || null,
    duplicate_of: duplicateOf,
    updated_at: new Date().toISOString(),
  })
}

const tally = {}
for (const o of out) { tally[o.suggestion] = (tally[o.suggestion] || 0) + 1 }
console.log("suggestions:", tally)
const reasons = {}
for (const o of out) { const k = `${o.suggestion}: ${o.reason}`; reasons[k] = (reasons[k] || 0) + 1 }
for (const [k, v] of Object.entries(reasons).sort((a, b) => b[1] - a[1])) console.log(`  ${String(v).padStart(4)}  ${k}`)

if (!APPLY) { console.log("\ndry run — add --apply to write"); process.exit(0) }
for (let i = 0; i < out.length; i += 200) {
  const { error } = await sb.from("warm_candidates").upsert(out.slice(i, i + 200), { onConflict: "email" })
  if (error) throw new Error(`upsert: ${error.message}`)
}
console.log(`upserted ${out.length} rows`)
