#!/usr/bin/env node
/**
 * Master owner list — tie every CRMS lead and Relationships owner card to its
 * master_list row (one-time backfill, 2026-12-07; the live matcher is wired
 * separately later).
 *
 *   node scripts/master-list-match.mjs --report <file.json>            dry run
 *   node scripts/master-list-match.mjs --report <file.json> --apply    write master_list
 *
 * Match order per caller (one caller = one phone; hidden numbers = one lead):
 *   1. the letter their call was already matched to (leads.mail_record_id → parcel)
 *   2. the property address on the lead (property_address + property_details labels)
 *   3. name — only an exact first + last name that fits exactly ONE current row
 * Owner cards on Relationships: through their source lead, else their phone's leads.
 *
 * Writes ONLY master_list (our columns): lead_id (the caller's latest lead),
 * status ('warm', 'hot' when a lead is hot; DNC callers get the link only),
 * talked_to_on (date of their latest contact), notes. Every other current row
 * of the same owner (same name + same full mailing address) goes warm with
 * them. Junk leads are skipped (Ryan junks non-owners himself). Unmatched
 * callers are NOT added as rows; they're listed in the report with a reason.
 * April-only rows (the Gilroy / Morgan Hill / San Martin area the November
 * pull cut off) get status 'hold' until Ryan decides.
 */
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { normStreet, normCity, normText, parseFreeAddress } from "../lib/mailNorm.ts"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const REPORT = args[args.indexOf("--report") + 1]
const APPLY = args.includes("--apply")
if (!args.includes("--report") || !REPORT) { console.error("usage: --report <file.json> [--apply]"); process.exit(1) }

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

// ── master rows ────────────────────────────────────────────────────────────
const master = await all("master_list",
  "id, parcel_key, source, site_address, site_address_city, site_address_zip, full_mail_address, mail_address, mail_address_zip, owner_name, owner1_first_name, owner1_last_name, owner2_first_name, owner2_last_name, notes, other_addresses",
  q => q.eq("is_current", true))
const DIR = { NORTH: "N", SOUTH: "S", EAST: "E", WEST: "W" }
const ns = a => normStreet(a).split(" ").map(w => DIR[w] ?? w).join(" ")
const zip5 = z => String(z ?? "").match(/\d{5}/)?.[0] ?? ""
const byStreet = new Map(), byStreetZip = new Map(), byStreetCity = new Map(), byName = new Map(), byOwner = new Map()
const push = (m, k, v) => { if (!k) return; (m.get(k) ?? m.set(k, []).get(k)).push(v) }
const ownerKey = r => `${normText(r.owner_name)}|${ns(r.full_mail_address || r.mail_address)}|${zip5(r.mail_address_zip)}`
const masterCities = new Set()
for (const r of master) {
  // The property's own address + the addresses of its other pieces (2026-12-09 fold).
  for (const st of new Set([r.site_address, ...(r.other_addresses ?? [])].map(a => ns(a)).filter(Boolean))) {
    push(byStreet, st, r)
    push(byStreetZip, zip5(r.site_address_zip) ? `${st}|${zip5(r.site_address_zip)}` : "", r)
    push(byStreetCity, `${st}|${normCity(r.site_address_city)}`, r)
  }
  masterCities.add(normCity(r.site_address_city))
  for (const [f, l] of [[r.owner1_first_name, r.owner1_last_name], [r.owner2_first_name, r.owner2_last_name]])
    if (f && l) push(byName, `${normText(f).split(" ")[0]} ${normText(l)}`, r)
  push(byOwner, normText(r.owner_name) ? ownerKey(r) : "", r)
}
const byId = new Map(master.map(r => [r.id, r]))
console.log(`master: ${master.length} current rows`)

const SUFFIXES = ["ST", "AVE", "DR", "RD", "WAY", "CT", "LN", "PL", "CIR", "BLVD", "TER", "LOOP", "SQ"]
function matchAddress(addr) {
  // "502 Laverne St (and 117 Beth Dr)" → each address on its own.
  const parts = String(addr ?? "").split(/\(\s*and\b|\band\b|&|;|\+/i).map(a => a.replace(/[()]/g, "").trim()).filter(a => /\d/.test(a))
  if (parts.length > 1) {
    const rows = parts.flatMap(a => matchOne(a, addr).rows)
    return rows.length ? { rows } : matchOne(parts[0], addr)
  }
  return matchOne(addr, addr)
}
function matchOne(addr, full) {
  const p = parseFreeAddress(addr)
  if (!p.hasNumber) return { rows: [], why: "address has no street number" }
  // Callers' addresses often run street + city together with no commas
  // ("956 Paula Street San Jose CA 95126"): try the longest street prefix that
  // exists, checked against the zip, the city, or the city words in the text.
  // A street said without its suffix ("314 Trescony, Santa Cruz") tries each.
  const whole = normText(full)
  const toks = ns(p.street).split(" ").filter(Boolean)
  const look = (st, rest) => (p.zip && byStreetZip.get(`${st}|${p.zip}`)) || (p.city && byStreetCity.get(`${st}|${p.city}`))
    || (rest && byStreetCity.get(`${st}|${rest.replace(/\b(CA|CALIFORNIA)\b.*$/, "").trim()}`))
    || (byStreet.get(st) ?? []).filter(r => normCity(r.site_address_city) && whole.includes(normCity(r.site_address_city)))
  // Never drop a suffix the caller said ("180 Villa St" must not become Villa Ave).
  const sufAt = toks.findIndex((t, i) => i > 0 && SUFFIXES.includes(t))
  for (let n = toks.length; n >= (sufAt > 0 ? sufAt + 1 : 2); n--) {
    const st = toks.slice(0, n).join(" "), rest = toks.slice(n).join(" ")
    let hit = look(st, rest)
    if (!hit?.length && sufAt < 0) hit = SUFFIXES.flatMap(s => look(`${st} ${s}`, rest) ?? [])
    if (hit?.length) return { rows: hit }
  }
  const outside = /\b(?!CA\b)[A-Z]{2}\s+\d{5}/.test(String(addr).toUpperCase()) || (p.city && !masterCities.has(p.city))
  return { rows: [], why: outside ? "outside the three counties" : "address not on the 2026 lists (owner-occupied, condo, under 11 yrs owned, or older list)" }
}

// ── leads, grouped by caller ───────────────────────────────────────────────
const leads = await all("leads", "id, created_at, caller_phone, name, property_address, property_details, is_junk, is_dnc, temperature, mail_record_id, source, source_type")
const letters = new Map()
{
  const ids = [...new Set(leads.map(l => l.mail_record_id).filter(Boolean))]
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await sb.from("mail_records").select("id, parcel_number, county").in("id", ids.slice(i, i + 200))
    if (error) throw error
    for (const r of data) letters.set(r.id, `${String(r.county).trim().toUpperCase()}:${String(r.parcel_number).trim().replace(/\s+/g, " ")}`)
  }
}
const byParcel = new Map(master.map(r => [r.parcel_key, r]))
const callerKey = l => { const d = String(l.caller_phone ?? "").replace(/\D/g, "").slice(-10); return d.length === 10 ? d : `lead:${l.id}` }
const callers = new Map()
for (const l of leads) push(callers, callerKey(l), l)

const hits = new Map()   // master row id → { lead, method, hot, dnc, last }
const unmatched = [], skipped = { junk: 0 }, methods = {}
const ambiguous = [], matchLog = []
for (const [key, ls] of callers) {
  ls.sort((a, b) => b.created_at.localeCompare(a.created_at))
  const real = ls.filter(l => !l.is_junk)
  if (!real.length) { skipped.junk++; continue }
  const latest = real[0], info = { lead: latest.id, hot: real.some(l => l.temperature === "hot"), dnc: real.some(l => l.is_dnc), last: latest.created_at.slice(0, 10) }
  const found = new Map(); let method = null, why = null
  for (const l of real) { const k = l.mail_record_id && letters.get(l.mail_record_id); const r = k && byParcel.get(k); if (r) { found.set(r.id, r); method = "letter" } }
  if (!found.size) {
    const addrs = [...new Set(real.flatMap(l => [l.property_address, ...(Array.isArray(l.property_details) ? l.property_details.map(d => d?.label) : [])]).filter(Boolean))]
    for (const a of addrs) {
      const m = matchAddress(a)
      if (m.rows.length > 3) { ambiguous.push({ caller: key, address: a, rows: m.rows.length }); why ??= "address fits several parcels"; continue }
      for (const r of m.rows) { found.set(r.id, r); method = "address"; matchLog.push({ given: a, site: `${r.site_address}, ${r.site_address_city}` }) }
      if (!m.rows.length) why ??= m.why
    }
    if (!addrs.length) why = "no property address on the lead"
  }
  if (!found.size) {
    const nm = real.map(l => normText(l.name).split(" ").filter(Boolean)).find(t => t.length >= 2)
    const cand = nm ? byName.get(`${nm[0]} ${nm[nm.length - 1]}`) ?? [] : []
    if (cand.length === 1) { found.set(cand[0].id, cand[0]); method = "name"; matchLog.push({ given: real[0].name, owner: cand[0].owner_name, site: `${cand[0].site_address}, ${cand[0].site_address_city}` }) }
  }
  if (!found.size) { unmatched.push({ caller: key, lead: latest.id, name: latest.name, address: latest.property_address, source: latest.source, why: why ?? "no address, name didn't fit one owner" }); continue }
  methods[method] = (methods[method] ?? 0) + 1
  for (const r of found.values()) { const prev = hits.get(r.id); if (!prev || prev.last < info.last) hits.set(r.id, { ...info, method, why: `matched by ${method}` }) }
}
const callerMatched = Object.values(methods).reduce((a, b) => a + b, 0)

// ── warm owners (the January warm list, /relationships?warmowners=1) ───────
// The Relationships tab's own cards are agents / investors with no property;
// the owners live on the warm owner review list (one row per owner).
const cards = await all("warm_owner_review", "ref, num, name, phone, property, section", q => q.neq("section", "extra"), "ref")
const leadToRows = new Map()
for (const [id, h] of hits) push(leadToRows, h.lead, id)
const callerLatest = new Map([...callers].map(([k, ls]) => [k, ls.filter(l => !l.is_junk)[0]?.id]))
let cardsMatched = 0; const cardsUnmatched = []
for (const c of cards) {
  const k = String(c.phone ?? "").replace(/\D/g, "").slice(-10)
  const lead = k.length === 10 ? callerLatest.get(k) : null
  if (lead && leadToRows.has(lead)) { cardsMatched++; continue }
  const m = c.property ? matchAddress(c.property) : { rows: [], why: "no property on the row" }
  if (m.rows.length && m.rows.length <= 3) {
    cardsMatched++
    for (const r of m.rows) if (!hits.has(r.id)) hits.set(r.id, { lead: lead ?? null, hot: false, dnc: false, last: null, method: "warm list", why: `January warm list #${c.num ?? c.ref}` })
  } else cardsUnmatched.push({ ref: c.ref, num: c.num, name: c.name, property: c.property, why: m.rows.length ? "address fits several parcels" : m.why })
}

// ── same owner, other buildings ────────────────────────────────────────────
const spread = new Map()
for (const [id, h] of hits) {
  const r = byId.get(id); if (!normText(r.owner_name)) continue
  for (const o of byOwner.get(ownerKey(r)) ?? []) if (!hits.has(o.id) && !spread.has(o.id)) spread.set(o.id, { ...h, why: `same owner as ${r.site_address}` })
}
const hold = master.filter(r => /-2026-04-15$/.test(r.source))

const report = {
  callers: callers.size, skippedJunkCallers: skipped.junk, callersMatched: callerMatched, byMethod: methods,
  rowsMatched: hits.size, rowsSameOwner: spread.size, holdRows: hold.length,
  cards: cards.length, cardsMatched, cardsUnmatched: cardsUnmatched.length,
  unmatchedCallers: unmatched.length,
  unmatchedByReason: unmatched.reduce((m, u) => (m[u.why] = (m[u.why] ?? 0) + 1, m), {}),
  cardsUnmatchedByReason: cardsUnmatched.reduce((m, u) => (m[u.why] = (m[u.why] ?? 0) + 1, m), {}),
  ambiguous, matchLog, unmatched, cardsUnmatched,
}
fs.writeFileSync(REPORT, JSON.stringify(report, null, 1))
const { unmatched: _u, cardsUnmatched: _c, ambiguous: _a, matchLog: _m, ...summary } = report
console.log(JSON.stringify(summary, null, 1))

if (APPLY) {
  const now = new Date().toISOString()
  const note = (r, s) => (r.notes ? (r.notes.includes(s) ? r.notes : `${r.notes} · ${s}`) : s)
  // --only-source <prefix>: write only rows of newly loaded lists (re-runs after
  // a load must not redo earlier writes, e.g. the April-only rows Ryan released).
  const ONLY = args.includes("--only-source") ? args[args.indexOf("--only-source") + 1] : null
  const writes = []
  if (!ONLY) for (const r of hold) writes.push([r.id, { status: "hold", notes: note(r, "April-only row (area the Nov pull cut off) — not mailable until Ryan decides") }])
  for (const [id, h] of [...hits, ...spread]) {
    const r = byId.get(id)
    if (ONLY && !String(r.source).startsWith(ONLY)) continue
    writes.push([id, { ...(h.lead ? { lead_id: h.lead } : {}), ...(h.last ? { talked_to_on: h.last } : {}), ...(h.dnc ? {} : { status: h.hot ? "hot" : "warm" }), notes: note(r, h.dnc ? `${h.why}; on our DNC list` : h.why) }])
  }
  for (let i = 0; i < writes.length; i += 25) {
    await Promise.all(writes.slice(i, i + 25).map(async ([id, patch]) => {
      const { error } = await sb.from("master_list").update({ ...patch, updated_at: now }).eq("id", id)
      if (error) throw new Error(`update ${id}: ${error.message}`)
    }))
  }
  console.log(`wrote ${writes.length} master rows`)
}
