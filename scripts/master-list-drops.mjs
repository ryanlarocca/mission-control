#!/usr/bin/env node
/**
 * Master list — record a past drop's letters (2026-12-07). For mailings sent
 * before Mission Control tracked mail records: +1 letter per property in the
 * mail-house file(s) actually sent (seed / test rows have no parcel → skipped).
 *
 *   node scripts/master-list-drops.mjs --tag <batch-tag> --campaign "<name>" --drop-date YYYY-MM-DD <file.csv|xlsx>... [--apply]
 *   node scripts/master-list-drops.mjs --remove <batch-tag>      back one out
 *
 * Writes table master_list_drops, then recounts every master row's
 * mailers_received / last_mailed (master_list_recount_letters()).
 */
import fs from "node:fs"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { parseCsv } from "../lib/csv.ts"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const flag = n => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null }
const TAG = flag("--tag"), CAMPAIGN = flag("--campaign"), DROP = flag("--drop-date"), REMOVE = flag("--remove")
const APPLY = args.includes("--apply")
const VALUE_FLAGS = ["--tag", "--campaign", "--drop-date", "--remove"]
const FILES = args.filter((a, i) => !a.startsWith("--") && !VALUE_FLAGS.includes(args[i - 1]))

for (const line of fs.readFileSync(path.join(__dirname, "..", ".env.local"), "utf-8").split(/\r?\n/)) {
  const eq = line.indexOf("="); if (eq < 0 || line.trim().startsWith("#")) continue
  let val = line.slice(eq + 1).trim(); if (/^['"]/.test(val)) val = val.slice(1, -1)
  process.env[line.slice(0, eq).trim()] ??= val
}
const { createClient } = await import("@supabase/supabase-js")
const sb = createClient(process.env.LRG_SUPABASE_URL, process.env.LRG_SUPABASE_SERVICE_KEY, { auth: { persistSession: false } })
// The recount runs longer than the REST statement timeout, so it goes through
// the direct database connection (scripts/run-migration.mjs).
function recount() {
  const tmp = path.join(__dirname, "..", `.recount-${process.pid}.sql`)
  fs.writeFileSync(tmp, "select public.master_list_recount_letters() as changed;\n")
  try { console.log(execFileSync("node", [path.join(__dirname, "run-migration.mjs"), tmp]).toString().trim().split("\n").at(-1)) }
  finally { fs.unlinkSync(tmp) }
}

if (REMOVE) {
  const { error, count } = await sb.from("master_list_drops").delete({ count: "exact" }).eq("batch_tag", REMOVE)
  if (error) throw error
  console.log(`removed ${count} rows of ${REMOVE}`); await recount(); process.exit(0)
}
if (!TAG || !CAMPAIGN || !/^\d{4}-\d{2}-\d{2}$/.test(DROP ?? "") || !FILES.length) {
  console.error('usage: --tag <tag> --campaign "<name>" --drop-date YYYY-MM-DD <files…> [--apply]'); process.exit(1)
}

function table(file) {
  if (/\.xlsx$/i.test(file)) {
    // xlsx → rows via python/openpyxl (no xlsx library in this repo).
    const out = execFileSync("python3", ["-I", "-c",
      "import sys,json,openpyxl\nwb=openpyxl.load_workbook(sys.argv[1],read_only=True,data_only=True)\nprint(json.dumps([[('' if c is None else str(c)) for c in r] for r in wb.worksheets[0].iter_rows(values_only=True)]))", file], { maxBuffer: 1 << 30 })
    return JSON.parse(out.toString())
  }
  return parseCsv(fs.readFileSync(file, "utf-8"))
}
const keys = new Set(); let rows = 0, noParcel = 0
for (const f of FILES) {
  const t = table(f); const h = t[0].map(x => String(x).trim())
  const ip = h.indexOf("Parcel Number"), ic = h.indexOf("County")
  if (ip < 0 || ic < 0) throw new Error(`${f}: no Parcel Number / County column`)
  for (const r of t.slice(1)) {
    if (!r.some(c => String(c ?? "").trim())) continue
    rows++
    const p = String(r[ip] ?? "").trim(), c = String(r[ic] ?? "").trim()
    if (!p || !c) { noParcel++; continue }
    keys.add(`${c.toUpperCase()}:${p.replace(/\s+/g, " ")}`)
  }
}
// How many land on the master? (any row of the parcel: its property's current row gets the letter)
const list = [...keys]; const found = new Set()
for (let i = 0; i < list.length; i += 300) {
  const { data, error } = await sb.from("master_list").select("parcel_key").in("parcel_key", list.slice(i, i + 300))
  if (error) throw error
  for (const r of data ?? []) found.add(r.parcel_key)
}
const onMaster = found.size
console.log(`${TAG}: ${rows} rows in ${FILES.length} file(s) → ${keys.size} properties (${noParcel} seed/test rows skipped); ${onMaster} on the current master`)

if (APPLY) {
  const recs = list.map(k => ({ batch_tag: TAG, parcel_key: k, campaign: CAMPAIGN, drop_date: DROP }))
  for (let i = 0; i < recs.length; i += 1000) {
    const { error } = await sb.from("master_list_drops").upsert(recs.slice(i, i + 1000), { onConflict: "batch_tag,parcel_key" })
    if (error) throw error
  }
  console.log(`recorded ${recs.length} drops`); await recount()
}
