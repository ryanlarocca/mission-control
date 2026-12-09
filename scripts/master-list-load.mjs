#!/usr/bin/env node
/**
 * Master owner list — load one of Dominic's county files into `master_list`
 * (see supabase/migrations/2026-12-07_master_list.sql).
 *
 *   node scripts/master-list-load.mjs --source <tag> --list-date YYYY-MM-DD <file.csv>
 *        dry run: counts + checks only
 *   … --apply              upsert the rows (keyed by source + parcel), then refresh is_current
 *   node scripts/master-list-load.mjs --remove <tag>    back a batch out, then refresh is_current
 *   node scripts/master-list-load.mjs --export <file.csv>   write the current master to a CSV (backup)
 *
 * Every column of Dominic's file is stored as delivered (text, unaltered; a
 * blank cell is stored as null). Columns a file doesn't have stay null. Our
 * own columns (mailers_received, last_mailed, status, talked_to_on, lead_id,
 * notes) are never written here, so reloading a file keeps them.
 * Rule: 2026 data only (Ryan 12-7) — the script refuses list dates before 2026.
 *
 * One current row per PROPERTY (2026-12-09): each row gets a property_key —
 * the one its parcel already has, else for Santa Clara the base APN (pieces
 * "274-14-018 01/02" are one property) unless that APN was left unfolded for
 * review, else the parcel itself. After the load, master_list_refresh_current()
 * makes the newest row of each property current and carries our columns
 * (status, lead, talked to, notes, other addresses, previous owner) onto it.
 */
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { parseCsv, stripBom } from "../lib/csv.ts"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, "..")
const args = process.argv.slice(2)
const flag = n => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null }
const SOURCE = flag("--source"), LIST_DATE = flag("--list-date"), REMOVE = flag("--remove"), EXPORT = flag("--export")
const APPLY = args.includes("--apply")
const VALUE_FLAGS = ["--source", "--list-date", "--remove", "--export"]
const FILES = args.filter((a, i) => !a.startsWith("--") && !VALUE_FLAGS.includes(args[i - 1]))

// Dominic's header → column name (same rule the migration used).
const snake = h => h.replace(/\$/g, " dollar ").replace(/\(s\)/g, "s").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "")

async function db() {
  for (const line of fs.readFileSync(path.join(REPO_ROOT, ".env.local"), "utf-8").split(/\r?\n/)) {
    const eq = line.indexOf("="); if (eq < 0 || line.trim().startsWith("#")) continue
    let val = line.slice(eq + 1).trim(); if (/^['"]/.test(val)) val = val.slice(1, -1)
    process.env[line.slice(0, eq).trim()] ??= val
  }
  const { createClient } = await import("@supabase/supabase-js")
  return createClient(process.env.LRG_SUPABASE_URL, process.env.LRG_SUPABASE_SERVICE_KEY, { auth: { persistSession: false } })
}
async function refresh(sb) {
  const { data, error } = await sb.rpc("master_list_refresh_current")
  if (error) throw new Error(`refresh: ${error.message}`)
  console.log(`is_current refreshed (${data} rows changed)`)
}

if (REMOVE) {
  const sb = await db()
  const { count, error } = await sb.from("master_list").delete({ count: "exact" }).eq("source", REMOVE)
  if (error) throw new Error(error.message)
  console.log(`removed ${count} rows of ${REMOVE}`); await refresh(sb); process.exit(0)
}

if (EXPORT) {
  const sb = await db()
  const rows = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from("master_list").select("*").eq("is_current", true).order("parcel_key").range(from, from + 999)
    if (error) throw new Error(error.message)
    rows.push(...data); if (data.length < 1000) break
  }
  const cols = Object.keys(rows[0] ?? {})
  const esc = v => v == null ? "" : /[",\n\r]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v)
  fs.writeFileSync(EXPORT, [cols.join(","), ...rows.map(r => cols.map(c => esc(r[c])).join(","))].join("\n") + "\n")
  console.log(`exported ${rows.length} current rows → ${EXPORT}`); process.exit(0)
}

if (!SOURCE || !LIST_DATE || FILES.length !== 1) { console.error("usage: --source <tag> --list-date YYYY-MM-DD <file.csv> [--apply]"); process.exit(1) }
if (LIST_DATE < "2026-01-01") { console.error("2026 data only (Ryan 12-7): refusing a list dated before 2026"); process.exit(1) }

const table = parseCsv(stripBom(fs.readFileSync(FILES[0], "utf-8")))
const head = table[0].map(h => h.trim())
const cols = head.map(snake)
if (!head.includes("Parcel Number") || !head.includes("County")) throw new Error("not one of Dominic's files: no Parcel Number / County column")
const rows = new Map(), stats = { rows: 0, duplicateParcels: 0, blankParcel: 0, noMailAddress: 0 }
for (const cells of table.slice(1)) {
  if (cells.every(c => !String(c).trim())) continue
  stats.rows++
  const row = { source: SOURCE, list_date: LIST_DATE }
  cols.forEach((c, i) => { const v = cells[i] ?? ""; row[c] = String(v).trim() === "" ? null : v })
  if (!row.parcel_number) { stats.blankParcel++; continue }
  if (!row.full_mail_address && !row.mail_address) stats.noMailAddress++
  row.parcel_key = `${String(row.county ?? "").trim().toUpperCase()}:${String(row.parcel_number).trim().replace(/\s+/g, " ")}`
  if (rows.has(row.parcel_key)) stats.duplicateParcels++
  rows.set(row.parcel_key, row)
}
const out = [...rows.values()]
console.log(`${SOURCE} (${path.basename(FILES[0])}): ${head.length} columns, ${stats.rows} rows → ${out.length} parcels`, stats)

if (APPLY) {
  const sb = await db()
  // property_key: reuse the parcel's; Santa Clara pieces share the base APN.
  const known = new Map(), scKeys = new Map()
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from("master_list").select("parcel_key, property_key").like("parcel_key", "SANTA CLARA:%").order("id").range(from, from + 999)
    if (error) throw new Error(error.message)
    for (const r of data) { known.set(r.parcel_key, r.property_key); const b = r.parcel_key.replace(/\s.*$/, ""); (scKeys.get(b) ?? scKeys.set(b, new Set()).get(b)).add(r.property_key) }
    if (data.length < 1000) break
  }
  for (const r of out) {
    if (!r.parcel_key.startsWith("SANTA CLARA:")) { r.property_key = r.parcel_key; continue }
    const b = r.parcel_key.replace(/\s.*$/, ""), seen = scKeys.get(b)
    r.property_key = known.get(r.parcel_key) ?? (!seen || seen.has(b) ? b : r.parcel_key)
  }
  for (let i = 0; i < out.length; i += 500) {
    const { error } = await sb.from("master_list").upsert(out.slice(i, i + 500), { onConflict: "source,parcel_key" })
    if (error) throw new Error(`upsert at ${i}: ${error.message}`)
  }
  console.log(`upserted ${out.length} rows`); await refresh(sb)
}
