// County-record facts for the letter page (MF January 2027, Ryan 2026-12-04).
//
// For every letter WITH a code (B) in the mailing master, take the main
// parcel (the first in `parcels`, the building the letter names) from the
// vendor files and write lot size, building size, year built, units and
// stories into scan_property_facts (supabase/migrations/2026-12-04_scan_property_facts.sql).
// mail_records itself is not touched. Dry run by default; --commit writes.
//
//   node --env-file=.env.local scripts/load-scan-facts.mjs --campaign <parent uuid> \
//     --master <mailing_master.csv> --raw <vendor.csv> [--raw <vendor.csv> …] [--commit]
import fs from "node:fs"
import { createClient } from "@supabase/supabase-js"
import { parseCsv } from "../lib/csv.ts"

const args = process.argv.slice(2)
const arg = (k) => { const i = args.indexOf(k); return i > -1 ? args[i + 1] : null }
const all = (k) => args.flatMap((a, i) => (a === k ? [args[i + 1]] : []))
const parent = arg("--campaign"), master = arg("--master"), raws = all("--raw"), commit = args.includes("--commit")
if (!parent || !master || !raws.length) { console.error("usage: --campaign <parent uuid> --master <csv> --raw <csv> [--raw …] [--commit]"); process.exit(1) }

const rows = (file) => {
  const p = parseCsv(fs.readFileSync(file, "utf8").replace(/^﻿/, ""))
  const h = p[0].map((s) => s.trim())
  return p.slice(1).filter((r) => r.length > 1).map((r) => Object.fromEntries(h.map((k, i) => [k, r[i] ?? ""])))
}
const apnKey = (s) => String(s || "").replace(/\D/g, "")
const int = (v) => { const n = Number(String(v ?? "").replace(/,/g, "").trim()); return Number.isFinite(n) && n > 0 ? Math.round(n) : null }
const dec = (v) => { const n = Number(String(v ?? "").trim()); return Number.isFinite(n) && n > 0 ? n : null }

// Ryan 2026-12-06: a blank is fine, a wrong number is not. Facts come from the
// building the letter NAMES (matched on its street address among the owner's
// parcels), never just the first parcel in the list (that put another
// building's size on 593 pages). Units show only when the county's use code
// agrees with the count; anything doubtful stays blank.
const vendor = new Map()
for (const f of raws) for (const r of rows(f)) vendor.set(apnKey(r["Parcel Number"]), r)
const addrKey = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim()

export function unitsAgree(useDesc, n) {
  if (!n) return null
  const d = String(useDesc || "").toLowerCase()
  if (d.startsWith("duplex")) return n === 2 ? n : null
  if (d.startsWith("triplex")) return n === 3 ? n : null
  if (d.startsWith("quadruplex")) return n === 4 ? n : null
  if (d.includes("100+")) return n >= 100 ? n : null
  if (d.includes("5+")) return n >= 5 ? n : null
  if (d.includes("fewer than 5")) return n >= 2 && n <= 4 ? n : null
  if (d.includes("multi-family") || d.includes("apartments")) return n >= 2 ? n : null
  return null
}

const letters = rows(master).filter((r) => r.code)  // seeds too: their pages show the table like a real letter
const facts = new Map()
let missing = 0, ambiguous = 0, unitsBlanked = 0
for (const r of letters) {
  const want = addrKey(r.property_address)
  const hits = String(r.parcels || "").split(";").map((p) => vendor.get(apnKey(p))).filter((v) => v && addrKey(v["Full Site Address"]) === want)
  if (!hits.length) { missing++; continue }
  // same field on every matched parcel, else blank (a building split over parcels)
  const same = (k, fn) => { const vals = hits.map((v) => fn(v[k])); return vals.every((x) => x === vals[0]) ? vals[0] : null }
  const year = same("Year Built", int)
  let units = null, building = null
  if (hits.length === 1) {
    building = int(hits[0]["Building Area"])
    units = unitsAgree(hits[0]["Use Code Description"], int(hits[0]["Number of Units"]))
    if (int(hits[0]["Number of Units"]) && units === null) unitsBlanked++
  } else ambiguous++
  facts.set(r.record_id, {
    parcel_number: hits[0]["Parcel Number"],
    lot_sqft: same("Lot Area SQFT", int),
    building_sqft: building,
    year_built: year && year >= 1800 && year <= new Date().getFullYear() ? year : null,
    units,
    stories: same("Number of Stories", dec),
  })
}
console.log(`named building found on several parcels (units + size left blank): ${ambiguous} · units blanked (code disagrees): ${unitsBlanked}`)
const filled = (k) => [...facts.values()].filter((f) => f[k] !== null).length
console.log(`letters with a code: ${letters.length} · facts found: ${facts.size} · no vendor row: ${missing}`)
for (const k of ["lot_sqft", "building_sqft", "year_built", "units", "stories"]) console.log(`  ${k}: ${filled(k)} (${Math.round((100 * filled(k)) / Math.max(facts.size, 1))}%)`)

const sb = createClient(process.env.LRG_SUPABASE_URL, process.env.LRG_SUPABASE_SERVICE_KEY, { auth: { persistSession: false } })
const { data: kids, error: kErr } = await sb.from("campaigns").select("id").or(`id.eq.${parent},parent_campaign_id.eq.${parent}`)
if (kErr) throw new Error(kErr.message)
const ids = new Map()
const recIds = [...facts.keys()]
for (let i = 0; i < recIds.length; i += 500) {
  const { data, error } = await sb.from("mail_records").select("id, record_id").in("campaign_id", kids.map((k) => k.id)).in("record_id", recIds.slice(i, i + 500))
  if (error) throw new Error(error.message)
  for (const d of data ?? []) ids.set(d.record_id, d.id)
}
const out = recIds.filter((r) => ids.has(r)).map((r) => ({ mail_record_id: ids.get(r), ...facts.get(r), updated_at: new Date().toISOString() }))
console.log(`matched to loaded letters: ${out.length} of ${recIds.length}`)
if (!commit) { console.log("dry run — nothing written (add --commit)"); process.exit(0) }
for (let i = 0; i < out.length; i += 500) {
  const { error } = await sb.from("scan_property_facts").upsert(out.slice(i, i + 500), { onConflict: "mail_record_id" })
  if (error) throw new Error(`upsert failed: ${error.message}`)
}
console.log(`written: ${out.length}`)
