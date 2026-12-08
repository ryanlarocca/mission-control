#!/usr/bin/env node
/**
 * Warm owners page — pre-sort every row into three piles (2026-12-07, after
 * Ryan burned out going row by row through 219 people):
 *
 *   cut   — card marked dead / junk / do-not-contact; the county shows the
 *           building sold after they first called; listed for sale; they said
 *           they're a tenant / not the owner; no mailing address AND no street.
 *   warm  — still the owner on the master list (or lives in the building), a
 *           confirmed mailing address, card not dead, and a real two-way
 *           conversation (talked, or texted back and forth). The page applies
 *           the "within N months" cutoff (a setting) to `last_talk`.
 *   call  — everything else ("Your call", suggested Cold).
 *
 * A name that doesn't match the title is NEVER a reason (Rule A, 12-7).
 * Suggestions only: `decision` (his pick) is never touched here.
 *
 *   node scripts/warm-owner-presort.mjs            dry run (counts + examples)
 *   node scripts/warm-owner-presort.mjs --apply    write presort / presort_why / last_talk
 *
 * Inputs: warm_owner_review (+ master_ids), the 12-6 facts.json (history per
 * person), live lead cards (status / junk / DNC by phone), master_list rows.
 */
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const APPLY = process.argv.includes("--apply")
const CAMPAIGN = process.env.WARM_CAMPAIGN_DIR || "/Users/ryanlarocca/Projects/PROJECTS/marketing-machine/january-2027"
for (const line of fs.readFileSync(path.join(__dirname, "..", ".env.local"), "utf-8").split(/\r?\n/)) {
  const eq = line.indexOf("="); if (eq < 0 || line.trim().startsWith("#")) continue
  let val = line.slice(eq + 1).trim(); if (/^['"]/.test(val)) val = val.slice(1, -1)
  process.env[line.slice(0, eq).trim()] ??= val
}
const { createClient } = await import("@supabase/supabase-js")
const sb = createClient(process.env.LRG_SUPABASE_URL, process.env.LRG_SUPABASE_SERVICE_KEY, { auth: { persistSession: false } })

const facts = JSON.parse(fs.readFileSync(path.join(CAMPAIGN, "data/warm-2026-12-06/facts.json"), "utf-8"))
const factsByRef = new Map(facts.filter(f => f.ref).map(f => [f.ref, f]))
facts.filter(f => f.missing_from_sheet).forEach((f, i) => factsByRef.set(`M${i + 1}`, f))

const { data: rows, error } = await sb.from("warm_owner_review")
  .select("ref, num, name, section, phone, property, mails_to, tags, master_ids, decision").order("num")
if (error) throw error

// Live lead cards by phone (Ryan marks dead / junk by hand; today's taps count).
const phones = [...new Set(rows.flatMap(r => [r.phone, ...(factsByRef.get(r.ref)?.phones ?? [])]).filter(Boolean))]
const cards = new Map()
for (let i = 0; i < phones.length; i += 100) {
  const { data, error: e } = await sb.from("leads").select("caller_phone, status, status_set_by, is_junk, is_dnc, created_at").in("caller_phone", phones.slice(i, i + 100))
  if (e) throw e
  for (const l of data) (cards.get(l.caller_phone) ?? cards.set(l.caller_phone, []).get(l.caller_phone)).push(l)
}
const masterIds = [...new Set(rows.flatMap(r => r.master_ids ?? []))]
const master = new Map()
for (let i = 0; i < masterIds.length; i += 200) {
  const { data, error: e } = await sb.from("master_list").select("id, source, owner_name, sale_date, sales_price, full_mail_address, site_address, owner_occupied").in("id", masterIds.slice(i, i + 200))
  if (e) throw e
  for (const m of data) master.set(m.id, m)
}

const mdy = s => { const m = String(s ?? "").match(/^(\d{2})\/(\d{2})\/(\d{4})$/); return m ? `${m[3]}-${m[1]}-${m[2]}` : null }
const confirmedMail = s => /^(\d+\s|po box)/i.test(String(s ?? "")) && !/unverified/i.test(String(s))
const hasStreet = s => /\d+\s+\S/.test(String(s ?? ""))
const LIVES_THERE = new Set([105, 118, 123])
// Said they're not the owner / rent the place. Facts text only, first person.
const TENANT_RE = /\b(is|was|they're|he's|she's|caller is) (a |the )?(tenant|renter)\b|\bnot the owner\b|\brents? (the|this) (unit|place|apartment)\b/i

// Old-list lookup (12-7, lookup only — nothing loaded into the master): the
// warm owners with no mailing address whose property is on no 2026 county pull,
// searched in every list file on the Mac mini (144 CSV/XLSX: _tmp_iti_audit/pdf
// mailing files 2022-2026, _tmp_dm2026 lists, January 2027 data) + a Drive
// full-text search. Shown as "from <list>, not confirmed current"; the row
// goes to Your call.
// The hints (owner, mailing address, list, date per row #) live with the campaign
// data, not in the repo: data/audit-2026-12-07/old_list_hints.json.
const OLD_HINTS = JSON.parse(fs.readFileSync(path.join(CAMPAIGN, "data/audit-2026-12-07/old_list_hints.json"), "utf-8"))
// Out of area = the PROPERTY is outside Santa Clara / San Mateo / Santa Cruz.
// Where the owner lives never matters (Ryan 12-7), nor owner-occupied.
const cityKnown = new Map()
async function inArea(city) {
  if (city === "OUT-OF-STATE") return false
  // "San Jose 95125 (Willow Glen)" → SAN JOSE; vague ("unknown", "Bay Area", "CA") = assume in area.
  const c = String(city ?? "").replace(/\(.*?\)/g, "").split(/[,;/]/)[0].replace(/\bCA\b|\d{5}.*$/gi, "").trim().toUpperCase()
  if (!c || /UNKNOWN|BAY AREA|LOOKS LIKE|NOT STATED/.test(c) || c.length < 3) return true
  if (!cityKnown.has(c)) {
    const { data } = await sb.from("master_list").select("id").ilike("site_address_city", c).neq("source", "added-by-us-warm-2026-12-07").limit(1)
    cityKnown.set(c, !!data?.length)
  }
  return cityKnown.get(c)
}
const propCity = (r, f) => {
  if (/\b(?!CA\b)[A-Z]{2}\s+\d{5}\b/.test(String(r.property ?? ""))) return "OUT-OF-STATE"
  return f?.property?.city || (String(r.property ?? "").replace(/\(.*?\)/g, "").split(",")[1] ?? "").replace(/\b(CA)?\s*\d{5}.*$/i, "").trim()
}

const out = []
for (const r of rows) {
  const f = factsByRef.get(r.ref)
  const fPhones = [...new Set([r.phone, ...(f?.phones ?? [])].filter(Boolean))]
  const leadRows = fPhones.flatMap(p => cards.get(p) ?? [])
  const ms = (r.master_ids ?? []).map(id => master.get(id)).filter(Boolean)
  const firstContact = f?.first_contact || leadRows.map(l => String(l.created_at).slice(0, 10)).sort()[0] || null
  const tags = r.tags ?? []
  const text = [...(f?.facts ?? []).map(x => x.fact), f?.last_position?.text ?? ""].join(" · ")

  // Last real two-way conversation: a logged talk, else their last inbound
  // when they texted back (not autopilot replies we sent).
  const spoke = f?.spoke_with_owner?.answer
  const whens = (f?.spoke_with_owner?.when ?? []).map(w => String(w).slice(0, 10)).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort()
  const twoWay = spoke === "yes" || (spoke === "texted only" && (f?.inbound_touches ?? 0) > 0)
  const lastTalk = twoWay ? (whens.at(-1) || f?.last_inbound || f?.last_contact || null) : null

  let pile = null, why = null
  // ── Cut
  // The card's CURRENT state = its newest row (older rows of a revived lead can say dead).
  const latest = [...leadRows].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))[0]
  // Only YOUR dead counts as a cut; "dead" set by the system / old imports is a hint for Your call.
  const dead = latest?.status === "dead" && latest?.status_set_by === "ryan"
  const autoDead = latest?.status === "dead" && !dead
  const junk = latest?.is_junk, dnc = leadRows.some(l => l.is_dnc) || f?.do_not_contact_or_hostile?.flag
  const sold = ms.map(m => ({ m, d: mdy(m.sale_date) })).find(x => x.d && Number(String(x.m.sales_price ?? "").replace(/\D/g, "")) > 0 && firstContact && x.d > firstContact)
  const listed = tags.includes("Listed for sale") || (f?.listing ?? []).some(l => l.status && !["not_listed", "off_market", "unknown"].includes(l.status))
  const noAddrNoStreet = tags.includes("No mailing address") && !ms.length && !hasStreet(r.property)
  if (dnc) { pile = "cut"; why = "Do-not-contact on the card." }
  else if (dead) { pile = "cut"; why = "You marked the lead card dead." }
  else if (junk) { pile = "cut"; why = "The lead card is junk." }
  else if (sold) { pile = "cut"; why = `County shows the building sold on ${sold.m.sale_date}${sold.m.owner_name ? ` (now ${sold.m.owner_name.replace(/\s+/g, " ").trim()})` : ""}, after they first called (${firstContact}).` }
  else if (listed) { pile = "cut"; why = "Listed for sale." }
  else if (TENANT_RE.test(text)) { pile = "cut"; why = `Not the owner: ${(text.match(new RegExp(`[^·]*${TENANT_RE.source}[^·]*`, "i")) || [text])[0].trim().slice(0, 140)}` }
  else if (/\btest\b/i.test(r.name ?? "") || /mailer test/i.test(r.property ?? "")) { pile = "cut"; why = "A test row, not a person." }
  else if (!(await inArea(propCity(r, f)))) { const c = propCity(r, f); pile = "cut"; why = `The property is outside our three counties (${c === "OUT-OF-STATE" ? String(r.property).split(",").slice(-1)[0].trim() : c}).` }
  else if (noAddrNoStreet) { pile = "cut"; why = "No mailing address and no street on file, so nothing to mail." }

  // ── Warm (the page applies the months cutoff to last_talk)
  if (!pile) {
    const ownerOk = ms.length > 0 || LIVES_THERE.has(r.num)
    const mailOk = ms.some(m => m.full_mail_address) || (confirmedMail(r.mails_to) && !tags.includes("No mailing address") && !tags.includes("Pick the address"))
    const misses = []
    if (!twoWay) misses.push(spoke === "no" ? "you never had a real conversation" : spoke === "unclear" ? "unclear if you ever talked" : "no reply from them")
    if (!ownerOk) misses.push("the building isn't on the 2026 county lists, so I can't confirm they still own it")
    if (!mailOk) misses.push(tags.includes("Pick the address") ? "several possible mailing addresses" : "no confirmed mailing address")
    if (tags.includes("Missing from your sheet") && r.section === "missing" && !twoWay) misses.push("answered a mailer but wasn't on your sheet")
    if (OLD_HINTS[r.num] && !ms.length) misses.unshift(`old list: ${OLD_HINTS[r.num]}, not confirmed current`)
    if (autoDead) misses.unshift("the card says dead (set automatically, not by you)")
    if (!misses.length && !(OLD_HINTS[r.num] && !ms.length)) { pile = "warm"; why = `${spoke === "yes" ? "You talked" : "Texted back and forth"}${lastTalk ? ` (last ${lastTalk})` : ""}; still the owner; mailing address confirmed.` }
    else { pile = "call"; why = `Cold unless you say otherwise: ${misses.join("; ")}.` }
  }
  out.push({ ref: r.ref, num: r.num, name: r.name, decision: r.decision, presort: pile, presort_why: why, last_talk: lastTalk })
}

const open = out.filter(o => !o.decision)
const count = k => open.filter(o => o.presort === k).length
console.log({ rows: out.length, unpicked: open.length, cut: count("cut"), warm: count("warm"), call: count("call") })
const months = 18, cutoff = new Date(Date.now() - months * 30.44 * 864e5).toISOString().slice(0, 10)
console.log(`warm with last talk within ${months} months: ${open.filter(o => o.presort === "warm" && o.last_talk && o.last_talk >= cutoff).length}`)
const reasons = {}; for (const o of open) { const k = `${o.presort}: ${o.presort_why.replace(/\(.*?\)|\d.*$/g, "").slice(0, 70)}`; reasons[k] = (reasons[k] ?? 0) + 1 }
console.log(Object.entries(reasons).sort((a, b) => b[1] - a[1]).slice(0, 30))
fs.writeFileSync(path.join(CAMPAIGN, "data/audit-2026-12-07/presort.json"), JSON.stringify(out, null, 1))

if (APPLY) {
  for (const o of out) {
    const { error: e } = await sb.from("warm_owner_review").update({ presort: o.presort, presort_why: o.presort_why, last_talk: o.last_talk }).eq("ref", o.ref)
    if (e) throw e
  }
  console.log(`wrote ${out.length} rows (picks untouched)`)
}
