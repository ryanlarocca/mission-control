#!/usr/bin/env node
/**
 * Warm owner review — load the January 2027 warm list into `warm_owner_review`
 * for Ryan's one-pass review (Relationships tab → "Warm owners").
 *
 *   node scripts/warm-owner-review-import.mjs                    # dry run: counts + 3 sample rows
 *   node scripts/warm-owner-review-import.mjs --out <file.json>  # also write the rows to a local file
 *   node scripts/warm-owner-review-import.mjs --apply            # upsert (keeps his picks)
 *
 * Reads the campaign files on the Mac mini (real names stay out of the repo):
 *   PROJECTS/marketing-machine/january-2027/
 *     data/warm-2026-12-06/warm-lines.json     the 165 on the 12-6 plan + 53 off the letter
 *     data/warm-2026-12-06/facts.json          history per person (one-line summary comes from here)
 *     data/warm-2026-12-06/ADDRESS_FINDS_2026-12-06.md   mailing addresses found 12-6 + his calls
 *     data/audit-2026-12-07/warm_findings.json  night audit: warm people still in the big list, etc.
 *     data/final-2026-12-03/mailing_master.csv  big-list letters (for the two suite-mates shown for context)
 *
 * Re-running refreshes every column except decision / decided_at.
 */
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, "..")
const CAMPAIGN = process.env.WARM_CAMPAIGN_DIR || "/Users/ryanlarocca/Projects/PROJECTS/marketing-machine/january-2027"
const args = process.argv.slice(2)
const APPLY = args.includes("--apply")
const outArg = args.indexOf("--out")
const OUT = outArg >= 0 ? args[outArg + 1] : null

for (const line of fs.readFileSync(path.join(REPO_ROOT, ".env.local"), "utf-8").split(/\r?\n/)) {
  const eq = line.indexOf("=")
  if (eq < 0 || line.trim().startsWith("#")) continue
  const key = line.slice(0, eq).trim()
  let val = line.slice(eq + 1).trim()
  if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1)
  if (process.env[key] === undefined) process.env[key] = val
}
const { createClient } = await import("@supabase/supabase-js")
const sb = createClient(process.env.LRG_SUPABASE_URL, process.env.LRG_SUPABASE_SERVICE_KEY, { auth: { persistSession: false } })

const read = p => fs.readFileSync(path.join(CAMPAIGN, p), "utf-8")
const lines = JSON.parse(read("data/warm-2026-12-06/warm-lines.json"))
const facts = JSON.parse(read("data/warm-2026-12-06/facts.json"))
const findings = JSON.parse(read("data/audit-2026-12-07/warm_findings.json"))
const finds = read("data/warm-2026-12-06/ADDRESS_FINDS_2026-12-06.md")
// Round 1 of the 12-6 address search: [#, card name, card property, owner on title, mail to, matched property, name check]
const found59 = JSON.parse(read("data/warm-2026-12-06/found59.json"))

// ── His calls on 12-6 / 12-7 that the 12-6 files don't carry yet (numbers only).
const LEAVE_OFF = new Set([40])                 // 12-7: "just delete" him — off both lists, not on the page
const DROPPED_12_6 = new Set([4, 6])            // 12-6: dropped from warm (no address of their own)
const MAIL_TO_PROPERTY = new Set([105, 118, 123]) // 12-6: their own home → mail the property
// 12-6, "owner on title is someone else" (15 checked): removed from warm / kept.
const REMOVED_12_6 = new Set([9, 47, 51, 66, 71, 73, 91, 108, 112, 113])
const KEPT_12_6 = new Set([29, 75, 79, 86, 97])

// ── Mailing addresses found 12-6 (both tables in ADDRESS_FINDS): # → { mail, title }
const found = new Map()
for (const line of finds.split(/\r?\n/)) {
  const cells = line.split("|").map(c => c.trim())
  if (cells.length < 7 || !/^\d+$/.test(cells[1])) continue
  const mail = cells[5].replace(/\*\*/g, "")
  if (!mail || /^\(?none/i.test(mail)) continue
  found.set(Number(cells[1]), { mail, title: cells[4].replace(/\*\*/g, "") })
}

// ── Night-audit findings: # → { tag, ids[], note }
const audit = new Map()
const add = (num, tag, id, note) => {
  const a = audit.get(num) || { tags: new Set(), ids: [], notes: [] }
  a.tags.add(tag); if (id) a.ids.push(id); if (note) a.notes.push(note)
  audit.set(num, a)
}
const numOf = s => Number((String(s).match(/#(\d+)/) || [])[1])
for (const [who, id, detail] of findings.still_in_big_list_pull_these || [])
  add(numOf(who), "Also in the big list", id, `Big-list letter ${id}: ${detail}. Gets both unless one is pulled.`)
for (const [who, id, detail] of findings.open || [])
  add(numOf(who), "Open question", id, `Big-list letter ${id}: ${detail}`)
for (const [who, id, detail] of findings.taken_off_warm_12_6_but_never_put_back_in_big_list || []) {
  const n = numOf(who)
  if (/listed for sale/i.test(detail)) add(n, "Listed for sale", id, `Big-list letter ${id}: ${detail}`)
  else add(n, "Taken off warm 12-6", id, `You took this one off warm on 12-6 (owner on title is someone else). Its big-list letter ${id} (${detail}) was pulled on 12-2 and never put back, so today nobody there gets a letter.`)
}

// ── One-line history from facts.json
const SPOKE = { yes: "Talked with you", "texted only": "Texted only", no: "Never talked live", unclear: "Unclear if you talked" }
const money = n => (n >= 1e6 ? `$${(n / 1e6).toFixed(2).replace(/\.?0+$/, "")}M` : `$${Math.round(n / 1000)}K`)
const when = src => (String(src || "").match(/^\d{4}-\d{2}/) || [""])[0]
function summarize(f) {
  if (!f) return null
  const parts = [SPOKE[f.spoke_with_owner?.answer] || null]
  const lp = f.last_position?.text
  if (lp) parts.push(`${lp}${when(f.last_position.src) ? ` (${when(f.last_position.src)})` : ""}`)
  // Offers repeat (one row per re-send); show each price once, with its latest date.
  const byPrice = new Map()
  for (const o of f.offers_recorded || []) {
    if (!Array.isArray(o) || !o[0]) continue
    const d = o[1] || ""
    if (!byPrice.has(o[0]) || d > byPrice.get(o[0])) byPrice.set(o[0], d)
  }
  const offers = [...byPrice].map(([p, d]) => (d ? `${money(p)} (${d})` : money(p)))
  if (offers.length) parts.push(`Your offer: ${offers.join(", ")}`)
  if ((f.listing || []).some(l => l.status && l.status !== "not_listed")) parts.push("Shows as listed for sale")
  if (f.last_contact) parts.push(`last contact ${f.last_contact}`)
  return parts.filter(Boolean).join(" · ")
}
const factsByRef = new Map(facts.filter(f => f.ref).map(f => [f.ref, f]))
// People found missing from his sheet carry no ref in facts.json; warm-lines
// numbers them M1, M2… in the same order.
facts.filter(f => f.missing_from_sheet).forEach((f, i) => factsByRef.set(`M${i + 1}`, f))

// ── Mailing address, best source first (rule for the rebuild, Ryan 12-7):
//   1. the address the letter that reached them was mailed to (lead → mail record)
//   2. the 12-2 scrub's match to the January list (warm_matches → building's Full Mail Address)
//   3. the 12-6 address finds (ADDRESS_FINDS tables, then found59)
//   4. the property
const fmtRec = r => `${r.mail_address}, ${r.mail_city}${r.mail_state && r.mail_state !== "CA" ? ` ${r.mail_state}` : ""} ${r.mail_zip || ""}`.trim()
const letterByPhone = new Map(), candByPhone = new Map()
{
  const phones = [...new Set(facts.flatMap(f => f.phones || []))]
  const leads = []
  for (let i = 0; i < phones.length; i += 100) {
    const { data, error } = await sb.from("leads").select("caller_phone, mail_record_id, credit_record_id, mail_match_candidates").in("caller_phone", phones.slice(i, i + 100))
    if (error) throw new Error(`leads: ${error.message}`)
    leads.push(...data)
  }
  const ids = [...new Set(leads.flatMap(l => [l.mail_record_id, l.credit_record_id, ...(Array.isArray(l.mail_match_candidates) ? l.mail_match_candidates : [])]).filter(x => typeof x === "string"))]
  const recs = new Map()
  for (let i = 0; i < ids.length; i += 100) {
    const { data, error } = await sb.from("mail_records").select("id, owner_name, site_address, site_city, mail_address, mail_city, mail_state, mail_zip").in("id", ids.slice(i, i + 100))
    if (error) throw new Error(`mail_records: ${error.message}`)
    for (const r of data) recs.set(r.id, r)
  }
  for (const l of leads) {
    const rec = recs.get(l.mail_record_id) || recs.get(l.credit_record_id)
    if (rec && rec.mail_address) letterByPhone.set(l.caller_phone, rec)
    else if (Array.isArray(l.mail_match_candidates) && l.mail_match_candidates.length)
      candByPhone.set(l.caller_phone, l.mail_match_candidates.map(id => recs.get(id)).filter(r => r && r.mail_address))
  }
}
const scrubMatch = new Map()
{
  const B = new Map(); const bc = parseCsv(read("data/scrub-2026-12-02/scrubbed_buildings.csv")); const bh = bc[0]
  const bi = n => bh.indexOf(n)
  for (const r of bc.slice(1)) B.set(r[0], r)
  const wm = parseCsv(read("data/scrub-2026-12-02/warm_matches.csv")); const wh = wm[0]
  for (const r of wm.slice(1)) {
    const ref = r[wh.indexOf("ref")]; const ids = String(r[wh.indexOf("rec_ids")] || "").split(/[ ;|]+/).filter(Boolean)
    const b = ids.map(id => B.get(id)).find(Boolean)
    if (!ref || !b || r[wh.indexOf("confidence")] !== "high") continue
    const st = b[bi("Mail Address State")]
    scrubMatch.set(ref, { mail: `${b[bi("Full Mail Address")]}, ${b[bi("Mail Address City")]}${st && st !== "CA" ? ` ${st}` : ""} ${b[bi("Mail Address Zip")]}`, title: b[bi("Owner Name")].trim() })
  }
}

const rows = []
const people = [...lines.people.map(p => ({ ...p, off: false })), ...lines.off_the_letter.map(p => ({ ...p, off: true }))]
for (const p of people) {
  const num = Number(p.number)
  if (LEAVE_OFF.has(num)) continue
  const f = factsByRef.get(p.ref)
  const sheet = f?.sheet_row || {}
  const key = String(sheet.phone_or_key || "")
  const phone = (f?.phones || [])[0] || (key.startsWith("+") ? key : null)
  const email = key.startsWith("e:") ? key.slice(2) : (f?.emails || [])[0] || null
  const section = p.off ? "off" : p.section
  const tags = new Set()
  const notes = []
  const a = audit.get(num)
  if (a) { a.tags.forEach(t => tags.add(t)); notes.push(...a.notes) }

  let mails = p.off ? (f?.mailing_address || null) : p.mails_to || null
  let onTitle = null
  const r1 = found59.find(x => Number(x[0]) === num)
  if (r1 && r1[4]) { mails = `${r1[4]} (found 12-6 in our past lists)`; onTitle = String(r1[3] || "").trim() || null }
  const fd = found.get(num)
  if (fd) { mails = `${fd.mail} (found 12-6)`; onTitle = fd.title || onTitle }
  // Ryan 12-7: letters ALWAYS go to the owner's mailing address, NEVER the
  // subject property. A property-only address counts as no address.
  const propertyOnly = (MAIL_TO_PROPERTY.has(num) || /^property address only|^the property/i.test(mails || "")) && !fd
  if (propertyOnly) mails = `NO MAILING ADDRESS (only the property is on file, and letters never go to the property)`
  const sm = scrubMatch.get(p.ref)
  if (sm) { mails = `${sm.mail} (January list match)`; onTitle = sm.title || onTitle }
  const letter = phone ? letterByPhone.get(phone) : null
  let reachedByLetter = false
  if (letter) {
    mails = `${fmtRec(letter)} (the letter that got their call went here)`
    onTitle = letter.owner_name || onTitle; reachedByLetter = true
  }
  const noOwnAddress = !mails || /NO MAILING ADDRESS|property address only|^no |no address|no usable|address unsure|no confirmed address/i.test(mails)
  const cands = !letter && noOwnAddress && phone ? candByPhone.get(phone) : null
  if (cands?.length) {
    notes.push(`Possible letters (never confirmed which one they got): ${cands.map(c => `${fmtRec(c)} → ${c.owner_name} about ${c.site_address}, ${c.site_city}`).join(" · ")}.`)
    tags.add("Pick the address")
  }

  // Suggestion = what the 12-6 plan does today, with his own calls on top.
  // `why` says which rule set it, in plain words (the yellow line is the
  // 12-6 drafting question, not the reason).
  let suggestion, why
  if (section === "vip") { suggestion = "vip"; why = "VIP on your sheet." }
  else if (section === "off") {
    const back = /regular mailing pool/i.test(p.send || "")
    suggestion = back ? "cold" : "cut"
    why = back ? `Off the warm letter on your sheet ("${p.group}"), back to the regular big-list letter.`
      : /do-not-contact/i.test(p.send || "") ? "Marked do-not-contact." : `Off the warm letter on your sheet ("${p.group}").`
  } else if (p.status === "RED") { suggestion = "cut"; why = "The 12-6 letter check said don't mail it as is (reason in yellow)." }
  else { suggestion = "warm"; why = section === "missing" ? "Answered a mailer but wasn't on your sheet; a warm letter is drafted." : "On your sheet for a warm letter." }
  if (DROPPED_12_6.has(num)) {
    tags.add("Dropped 12-6")
    if (num === 6 && reachedByLetter) { suggestion = "warm"; why = "You dropped him on 12-6 for no address. The letter that got his call went to this address, and he's on title (you checked), so it reaches him." }
    else { suggestion = "cut"; why = "You dropped this one on 12-6." }
  }
  if (REMOVED_12_6.has(num)) {
    suggestion = a?.tags.has("Taken off warm 12-6") ? "cold" : "cut"
    why = `You took this one off warm on 12-6: the owner on title is someone else${onTitle ? ` (${onTitle})` : ""}.` +
      (suggestion === "cold" ? " Its big-list letter goes back in." : "")
    tags.add("Not on title?")
  }
  if (KEPT_12_6.has(num)) { suggestion = "warm"; why = `You kept this one on 12-6 although the title shows ${onTitle || "another name"}.`; tags.add("Not on title?") }
  if (a?.tags.has("Listed for sale")) { suggestion = "cut"; why = "Listed for sale." }
  if (p.off && p.flag) tags.add("Group looks wrong")
  if (!p.off && p.status === "RED") tags.add("Don't mail as is")
  if (!p.off && p.status === "YELLOW") tags.add("One question")
  if (section === "missing") tags.add("Missing from your sheet")

  rows.push({
    ref: p.ref,
    num,
    name: p.name && p.name !== "(no name)" ? p.name : null,
    section,
    phone,
    email,
    property: p.street || sheet.property_on_card || null,
    mails_to: mails,
    on_title: onTitle,
    summary: summarize(f),
    said: f?.quotes?.[0]?.quote || null,
    question: p.question || null,
    flag: p.flag || null,
    note: [p.note, ...notes].filter(Boolean).join(" ") || null,
    tags: [...tags],
    big_list_ids: a?.ids || [],
    group_name: p.group || null,
    status: p.status || null,
    suggestion,
    why,
  })
}

// ── The two suite-mates of the AJE office (warm #93), shown for context only.
const suite = (findings.pulled_only_for_sharing_a_suite || []).filter(x => Array.isArray(x))
if (suite.length) {
  const master = parseCsv(read("data/final-2026-12-03/mailing_master.csv"))
  const head = master[0]
  const col = n => head.indexOf(n)
  const byId = new Map(master.slice(1).map(r => [r[0], r]))
  // The master's mail_address drops the suite; the audit line carries it.
  const suiteText = (findings.pulled_only_for_sharing_a_suite || []).find(x => typeof x === "string") || ""
  const suiteAddr = (suiteText.match(/mail to ([^,]+?), the same suite/i) || [])[1]
  for (const [id] of suite) {
    const r = byId.get(id)
    if (!r) continue
    rows.push({
      ref: id, num: null, name: r[col("owner_name")], section: "extra", phone: null, email: null,
      property: `${r[col("property_address")]}, ${r[col("property_city")]}`,
      mails_to: `${suiteAddr || r[col("mail_address")]}, ${r[col("mail_city")]} ${r[col("mail_zip")]}`,
      on_title: null, summary: "Big-list owner, never answered a mailer.", said: null, question: null, flag: null,
      note: `Big-list letter ${id}. Pulled on 12-6 only because it shares a suite with warm #93's office. If they're the same family/office, leave them out (Cut); if they're a separate client of that office, put the big-list letter back (Cold).`,
      tags: ["Suite-mate of #93"], big_list_ids: [id], group_name: null, status: null, suggestion: null,
      why: "No suggestion: depends on whether they're the same office as #93.",
    })
  }
}

function parseCsv(text) {
  const out = []; let row = []; let cell = ""; let q = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (q) {
      if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++ } else q = false }
      else cell += ch
    } else if (ch === '"') q = true
    else if (ch === ",") { row.push(cell); cell = "" }
    else if (ch === "\n") { row.push(cell.replace(/\r$/, "")); out.push(row); row = []; cell = "" }
    else cell += ch
  }
  if (cell || row.length) { row.push(cell); out.push(row) }
  return out
}

// ── Report
const count = k => rows.reduce((m, r) => ((m[r[k]] = (m[r[k]] || 0) + 1), m), {})
console.log(`rows: ${rows.length}`)
console.log("section:", count("section"))
console.log("suggestion:", count("suggestion"))
const tagCount = {}
for (const r of rows) for (const t of r.tags) tagCount[t] = (tagCount[t] || 0) + 1
console.log("tags:", tagCount)
console.log("address source:", rows.reduce((m, r) => { const k = /letter that got/.test(r.mails_to || "") ? "letter" : /January list/.test(r.mails_to || "") ? "january" : /found 12-6/.test(r.mails_to || "") ? "12-6" : "other"; m[k] = (m[k] || 0) + 1; return m }, {}), "· pick the address:", rows.filter(r => r.tags.includes("Pick the address")).length)
console.log("NO MAILING ADDRESS (property only):", rows.filter(r => /^NO MAILING ADDRESS/.test(r.mails_to || "")).map(r => `#${r.num}`).join(" "))
console.log("with phone:", rows.filter(r => r.phone).length, "· email only:", rows.filter(r => !r.phone && r.email).length, "· no mailing address:", rows.filter(r => !r.mails_to || /^no (usable )?address/i.test(r.mails_to)).length)
if (!APPLY && !OUT) for (const r of rows.slice(0, 3)) console.log(JSON.stringify({ ...r, name: "…" }))
if (OUT) { fs.writeFileSync(OUT, JSON.stringify({ rows }, null, 1)); console.log(`wrote ${OUT}`) }

if (APPLY) {
  const now = new Date().toISOString()
  const { error } = await sb.from("warm_owner_review").upsert(rows.map(r => ({ ...r, updated_at: now })), { onConflict: "ref" })
  if (error) throw new Error(`upsert: ${error.message}`)
  console.log(`upserted ${rows.length} rows`)
}
