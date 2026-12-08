#!/usr/bin/env node
/**
 * Warm owners page ↔ master list (2026-12-07).
 *
 *   node scripts/warm-owner-master-link.mjs            dry run
 *   node scripts/warm-owner-master-link.mjs --apply    write warm_owner_review.master_ids (+ the no-address group)
 *
 * master_ids per row: (1) our own "added by us" row for that warm-list number,
 * (2) master rows already tied to the person's leads (their phone), except
 * rows tied only by an owner-name match unless listed in FOUND below,
 * (3) the property address on the row. The page shows those rows' mailing
 * address live, so a fix on the master shows here too.
 *
 * Rows still without a mailing address get the "No mailing address" tag and
 * my recommendation (suggestion + why). His own pick (decision) is never touched.
 * Re-running warm-owner-review-import.mjs resets tags / suggestion / why: run
 * this again after it.
 */
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { normStreet, normText, normCity, parseFreeAddress } from "../lib/mailNorm.ts"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const APPLY = process.argv.includes("--apply")
for (const line of fs.readFileSync(path.join(__dirname, "..", ".env.local"), "utf-8").split(/\r?\n/)) {
  const eq = line.indexOf("="); if (eq < 0 || line.trim().startsWith("#")) continue
  let val = line.slice(eq + 1).trim(); if (/^['"]/.test(val)) val = val.slice(1, -1)
  process.env[line.slice(0, eq).trim()] ??= val
}
const { createClient } = await import("@supabase/supabase-js")
const sb = createClient(process.env.LRG_SUPABASE_URL, process.env.LRG_SUPABASE_SERVICE_KEY, { auth: { persistSession: false } })
async function all(t, c, f = q => q, o = "id") {
  const out = []
  for (let i = 0; ; i += 1000) {
    const { data, error } = await f(sb.from(t).select(c)).order(o).range(i, i + 999)
    if (error) throw new Error(`${t}: ${error.message}`)
    out.push(...data); if (data.length < 1000) break
  }
  return out
}

// Found 12-7 through the master (the rest of the no-address rows stay without one).
const FOUND = {
  137: "master list: the only owner with his exact name (Arthur Navarro, 1311 Woodland Ave, San Carlos); his card says Mill Hill Rd, Redwood City",
  142: "master list: the only owner with his exact name (John Owens, 860 George St, Montara)",
  81: "master list: Donald & Stephanie Tietgens own 565 S 11th St + 35 N 11th St, the street on his card",
  172: "master list: 4231 Santa Susana Way, the property on his card (owner Paul Bates)",
}
// My recommendation for each row still without a mailing address (12-7).
const REC = [
  [[170], "cut", "Found 3903 Boise Dr on the master (owners live next door at 3901), but the lead is dead"],
  [[14], "cut", "Only a name match (Mary Wilson, 405 Atlantic Ave, Santa Cruz) and a common name; her card says she rents at Maria Way"],
  [[19, 121, 125, 45, 41, 15, 117, 74], "cold", "The property isn't on any 2026 list, so no mailing address (likely their own home, or owned under 11 years). If they live there, mail the property; otherwise cold"],
  [[192, 193, 197, 187, 179, 186, 182, 185, 171, 196, 201, 184], "cut", "Already off the warm letter (mostly dead or old Historic Sellers) and the property isn't on any 2026 list"],
  [[203, 204, 205, 206, 207, 208, 209, 210, 211], "cut", "Out of the area or a partial address from Google Ads"],
  [[212], "cut", "Apartment A114 in a big Sunnyvale complex owned by an LP: a tenant, not an owner"],
  [[213], "cut", "Test row"],
  [[120], "cut", "You marked the lead dead 12-7"],
]
const recFor = n => REC.find(([nums]) => nums.includes(n))
const NO_STREET = ["cold", "No street address on the card, so nothing ties them to a building. No warm letter; if their building is on the January list they still get the regular letter. Tell me the street and I'll match it"]

const DIR = { NORTH: "N", SOUTH: "S", EAST: "E", WEST: "W" }
const ns = a => normStreet(a).split(" ").map(w => DIR[w] ?? w).join(" ")
const digits = p => String(p ?? "").replace(/\D/g, "").slice(-10)
const confirmed = s => /^(\d+\s|po box)/i.test(String(s ?? "")) && !/unverified/i.test(String(s))

const warm = await all("warm_owner_review", "ref, num, name, phone, property, mails_to, tags, suggestion, why, decision, section", q => q, "ref")
const master = await all("master_list", "id, site_address, site_address_city, lead_id, notes, source", q => q.eq("is_current", true).or("lead_id.not.is.null,source.like.added-by-us%,notes.like.%Confirmed mailing%"))
const leads = await all("leads", "id, caller_phone")
const leadPhone = new Map(leads.map(l => [l.id, digits(l.caller_phone)]))
const allStreets = await all("master_list", "id, site_address, site_address_city", q => q.eq("is_current", true))
const byStreet = new Map()
for (const r of allStreets) { const k = ns(r.site_address); if (k) (byStreet.get(k) ?? byStreet.set(k, []).get(k)).push(r) }

const stats = { linked: 0, noAddress: 0 }, updates = []
for (const w of warm) {
  const ids = new Set()
  for (const r of master) if (r.source?.startsWith("added-by-us") && String(r.notes ?? "").includes(`warm list #${w.num} (`)) ids.add(r.id)
  const ph = digits(w.phone)
  if (ph.length === 10) for (const r of master) {
    if (!r.lead_id || leadPhone.get(r.lead_id) !== ph) continue
    if (/matched by name/.test(String(r.notes ?? "")) && !FOUND[w.num]) continue
    ids.add(r.id)
  }
  if (!ids.size && w.property) {
    const p = parseFreeAddress(String(w.property).replace(/\(.*?\)/g, ""))
    const whole = normText(w.property)
    const hit = p.hasNumber ? (byStreet.get(ns(p.street)) ?? []).filter(r => !p.city || whole.includes(normCity(r.site_address_city))) : []
    if (hit.length && hit.length <= 3) for (const r of hit) ids.add(r.id)
  }
  if (w.num === 14) ids.clear()
  const hasAddr = confirmed(w.mails_to) && !(w.tags ?? []).includes("Pick the address")
  const patch = { master_ids: [...ids] }
  const tags = (w.tags ?? []).filter(t => t !== "No mailing address")
  const livesThere = [105, 118, 123].includes(w.num)   // Ryan 12-7: mail the property they live in (added-by-us rows)
  if (!hasAddr && !livesThere && w.section !== "extra") { tags.unshift("No mailing address"); stats.noAddress++ }
  if (FOUND[w.num]) {
    patch.why = `Address found 12-7 — ${FOUND[w.num]}. Keep warm.`; patch.suggestion = "warm"
  } else if (!hasAddr && !livesThere && w.section !== "extra") {
    const [, s, why] = recFor(w.num) ?? [null, ...NO_STREET]
    patch.suggestion = s; patch.why = why
  }
  patch.tags = tags
  if (ids.size) stats.linked++
  updates.push([w.ref, patch])
}
console.log(stats)
if (APPLY) {
  for (const [ref, patch] of updates) {
    const { error } = await sb.from("warm_owner_review").update({ ...patch, updated_at: new Date().toISOString() }).eq("ref", ref)
    if (error) throw new Error(`${ref}: ${error.message}`)
  }
  console.log(`updated ${updates.length} rows (picks untouched)`)
}
