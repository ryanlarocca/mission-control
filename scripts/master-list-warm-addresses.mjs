#!/usr/bin/env node
/**
 * Master owner list — put the warm owners' confirmed mailing addresses on the
 * master (2026-12-07), so a warm mailing reads ONE place and the research is
 * never lost again.
 *
 *   node scripts/master-list-warm-addresses.mjs --report <file.json>           dry run
 *   … --apply                                                                   write
 *   node scripts/master-list-load.mjs --remove added-by-us-warm-2026-12-07     backs the added rows out
 *
 * Source: warm_owner_review.mails_to (the letter that reached them → the
 * January list match → the 12-6 address finds; never the subject property).
 * Rows with no address ("NO MAILING ADDRESS", "Pick the address", blank) are
 * left alone.
 *
 *   Owner's building on the master → that row's `notes` gets
 *     "Confirmed mailing: <address> (<source>, 2026-12-07)". Dominic's columns
 *     are never touched.
 *   Not on the master (owner-occupied homes, condos, out of the counties…) →
 *     a row of our own, source 'added-by-us-warm-2026-12-07', parcel_key
 *     'ADDED:<street>|<city>', holding the property, owner and mailing address.
 */
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { normStreet, normText, normCity, parseFreeAddress } from "../lib/mailNorm.ts"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const REPORT = args[args.indexOf("--report") + 1]
const APPLY = args.includes("--apply")
if (!args.includes("--report")) { console.error("usage: --report <file.json> [--apply]"); process.exit(1) }
const SOURCE = "added-by-us-warm-2026-12-07", TODAY = "2026-12-07"

for (const line of fs.readFileSync(path.join(__dirname, "..", ".env.local"), "utf-8").split(/\r?\n/)) {
  const eq = line.indexOf("="); if (eq < 0 || line.trim().startsWith("#")) continue
  let val = line.slice(eq + 1).trim(); if (/^['"]/.test(val)) val = val.slice(1, -1)
  process.env[line.slice(0, eq).trim()] ??= val
}
const { createClient } = await import("@supabase/supabase-js")
const sb = createClient(process.env.LRG_SUPABASE_URL, process.env.LRG_SUPABASE_SERVICE_KEY, { auth: { persistSession: false } })
async function all(table, cols, f = q => q, order = "id") {
  const out = []
  for (let i = 0; ; i += 1000) {
    const { data, error } = await f(sb.from(table).select(cols)).order(order).range(i, i + 999)
    if (error) throw new Error(`${table}: ${error.message}`)
    out.push(...data); if (data.length < 1000) break
  }
  return out
}
const DIR = { NORTH: "N", SOUTH: "S", EAST: "E", WEST: "W" }
const ns = a => normStreet(a).split(" ").map(w => DIR[w] ?? w).join(" ")
const digits = p => String(p ?? "").replace(/\D/g, "").slice(-10)

const warm = await all("warm_owner_review", "ref, num, name, phone, property, mails_to, on_title, tags, section", q => q.neq("section", "extra"), "ref")
const master = await all("master_list", "id, site_address, site_address_city, full_mail_address, mail_address_city, lead_id, notes", q => q.eq("is_current", true))
const leads = await all("leads", "id, caller_phone")
const leadPhone = new Map(leads.map(l => [l.id, digits(l.caller_phone)]))
const byStreet = new Map()
for (const r of master) { const k = ns(r.site_address); if (k) (byStreet.get(k) ?? byStreet.set(k, []).get(k)).push(r) }

function splitMail(s) {
  // "1843 Seville Dr, Napa 94559 (found 12-6)" · "63 Convent Rd, Syosset NY 11791 (…)" · "525 Seventh Ave, Menlo Park (his home…)"
  const m = String(s).match(/^(.+?),\s*([^,(]+?)(?:,?\s+([A-Z]{2}))?(?:,?\s+(\d{5}))?\s*(?:\((.*?)\).*)?$/)
  if (!m) return null
  const [, street, city, state, zip, source] = m
  return { street: street.trim(), city: city.trim(), state: state || "CA", zip: zip || "", source: source?.trim() || "12-6 address finds",
    full: `${street.trim()}, ${city.trim()}${state ? ` ${state}` : ""}${zip ? ` ${zip}` : ""}` }
}
// A real, confirmed address starts with a street number or a PO box; "unverified" ones are not confirmed.
const confirmed = s => /^(\d+\s|po box)/i.test(String(s ?? "")) && !/unverified/i.test(String(s))

const onMaster = [], added = [], skipped = []
for (const w of warm) {
  const mt = String(w.mails_to ?? "")
  const mail = confirmed(mt) && !(w.tags ?? []).includes("Pick the address") ? splitMail(mt) : null
  if (!mail) { skipped.push({ num: w.num, name: w.name, why: mt || "no mailing address" }); continue }
  const ph = digits(w.phone)
  // 1. rows already tied to this person's lead; 2. the property's street (+ city in the text)
  let rows = ph.length === 10 ? master.filter(r => r.lead_id && leadPhone.get(r.lead_id) === ph) : []
  if (!rows.length) {
    const p = parseFreeAddress(String(w.property ?? "").replace(/\(.*?\)/g, ""))
    const whole = normText(w.property)
    rows = (byStreet.get(ns(p.street)) ?? []).filter(r => !normCity(r.site_address_city) || whole.includes(normCity(r.site_address_city)) || !p.city)
    if (rows.length > 3) rows = []
  }
  if (rows.length) { for (const r of rows) onMaster.push({ id: r.id, num: w.num, mail, listMail: `${r.full_mail_address}, ${r.mail_address_city}`, notes: r.notes }); continue }
  const p = parseFreeAddress(String(w.property ?? "").replace(/\(.*?\)/g, ""))
  const propStreet = String(w.property ?? "").replace(/\(.*?\)/g, "").split(",")[0].trim()
  added.push({
    source: SOURCE, list_date: TODAY, parcel_key: `ADDED:${ns(propStreet) || normText(w.property)}|${p.city}`,
    owner_name: w.on_title || w.name, site_address: propStreet || w.property, site_address_city: p.city || null, site_address_zip: p.zip || null,
    full_mail_address: mail.street, mail_address: mail.street.replace(/\s+(apt|unit|ste|#)\s*\S+$/i, ""), mail_address_city: mail.city, mail_address_state: mail.state, mail_address_zip: mail.zip || null,
    status: "warm", notes: `Added by us: January warm list #${w.num ?? w.ref} (${w.name ?? "no name"}). Confirmed mailing: ${mail.full} (${mail.source}, ${TODAY})`,
  })
}
// One added row per property key.
const addedRows = [...new Map(added.map(r => [r.parcel_key, r])).values()]
const differs = onMaster.filter(o => ns(o.mail.street) !== ns(o.listMail.split(",")[0]))
const report = { warm: warm.length, withAddress: warm.length - skipped.length, onMaster: new Set(onMaster.map(o => o.num)).size, masterRows: onMaster.length, addedRows: addedRows.length, mailDiffersFromList: differs.length, differs, skipped, added: addedRows }
fs.writeFileSync(REPORT, JSON.stringify(report, null, 1))
console.log(JSON.stringify({ ...report, differs: differs.map(d => `#${d.num}: ${d.mail.full} vs list ${d.listMail}`), skipped: skipped.length, added: undefined }, null, 1))

if (APPLY) {
  const now = new Date().toISOString()
  for (const o of onMaster) {
    const line = `Confirmed mailing: ${o.mail.full} (${o.mail.source}, ${TODAY})`
    if (String(o.notes ?? "").includes("Confirmed mailing:")) continue
    const { error } = await sb.from("master_list").update({ notes: o.notes ? `${o.notes} · ${line}` : line, updated_at: now }).eq("id", o.id)
    if (error) throw new Error(`notes ${o.id}: ${error.message}`)
  }
  const { error } = await sb.from("master_list").upsert(addedRows.map(r => ({ ...r, updated_at: now })), { onConflict: "source,parcel_key" })
  if (error) throw new Error(`added rows: ${error.message}`)
  const { data, error: rErr } = await sb.rpc("master_list_refresh_current")
  if (rErr) throw new Error(rErr.message)
  console.log(`wrote notes on ${onMaster.length} rows, upserted ${addedRows.length} added rows, refresh changed ${data}`)
}
