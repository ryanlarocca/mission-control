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

const vendor = new Map()
for (const f of raws) for (const r of rows(f)) vendor.set(apnKey(r["Parcel Number"]), r)

const letters = rows(master).filter((r) => r.code)  // seeds too: their pages show the table like a real letter
const facts = new Map()
let missing = 0
for (const r of letters) {
  const main = String(r.parcels || "").split(/[;|,]/)[0]
  const v = vendor.get(apnKey(main))
  if (!v) { missing++; continue }
  const year = int(v["Year Built"])
  facts.set(r.record_id, {
    parcel_number: v["Parcel Number"],
    lot_sqft: int(v["Lot Area SQFT"]),
    building_sqft: int(v["Building Area"]),
    year_built: year && year >= 1800 && year <= new Date().getFullYear() ? year : null,
    units: int(v["Number of Units"]),
    stories: dec(v["Number of Stories"]),
  })
}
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
