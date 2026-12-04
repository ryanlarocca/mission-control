#!/usr/bin/env node
// Campaign rows for the MF January 2027 mailing (briefs/
// BRIEF_MF_JAN27_LIST_AND_SCAN_PAGE_2026-12-03.md, Task 1 step 5).
// Dry run by default; --commit writes.
//
//   node --env-file=.env.local scripts/setup-mf-jan27.mjs [--commit]
//
// 1. The existing campaign row (already used by the zip-cut page) becomes the
//    parent: renamed "MF January 2027", channel direct_mail. No drop dates —
//    first_drop_date is set later by stamp-arrived.mjs --drop on the first
//    batch, and that is what starts the list. Its campaign_zips /
//    campaign_list_params rows are not touched (only the campaigns row is
//    updated; the script counts them before and after to prove it).
// 2. Two A/B children, the way 2026-10-12_noo_q4_ab_children.sql made NOO Q4's:
//    "MF January 2027 — A" (piece A, line_label MFM-A) and "— B" (piece B,
//    line_label MFM-B). No source_label (that would win over every MFM-A call
//    at once, before the mailing); no variant (the legacy MFM fallback in
//    lib/campaigns keys on variant + drop_date).
// Idempotent: children are found by parent + piece and only filled in.
import { createClient } from "@supabase/supabase-js"

const PARENT = "e49dfeef-c98a-41fa-a855-6715c22c0973"
const NAME = "MF January 2027"
const CHILDREN = [
  { piece: "A", line_label: "MFM-A", name: `${NAME} — A`, notes: "A/B child of MF January 2027: letter A. Line 650-436-4279 (MFM-A, reused from April). Records live on the parent (mail_records.piece = A)." },
  { piece: "B", line_label: "MFM-B", name: `${NAME} — B`, notes: "A/B child of MF January 2027: letter B (QR code to the letter page). Line 650-680-3671 (MFM-B, reused from April). Records live on the parent (mail_records.piece = B)." },
]
const commit = process.argv.includes("--commit")
const sb = createClient(process.env.LRG_SUPABASE_URL, process.env.LRG_SUPABASE_SERVICE_KEY, { auth: { persistSession: false } })
const die = (msg, code = 2) => { console.error(msg); process.exit(code) }

const { data: parent, error: pErr } = await sb.from("campaigns").select("*").eq("id", PARENT).maybeSingle()
if (pErr) die(`parent read failed: ${pErr.message}`, 3)
if (!parent) die(`REFUSED: campaign ${PARENT} not found`)
if (!("line_label" in parent)) die("REFUSED: campaigns.line_label is missing — apply supabase/migrations/2026-12-03_second_list.sql first")
if (parent.parent_campaign_id) die(`REFUSED: ${PARENT} is itself a child of ${parent.parent_campaign_id}`)
if (parent.first_drop_date) die(`REFUSED: ${parent.name} already has first_drop_date ${parent.first_drop_date} — that would start the list now. Clear it by hand first if it is wrong.`)
console.log(`parent ${PARENT}: "${parent.name}" · channel ${parent.channel ?? "-"} · drop_date ${parent.drop_date ?? "-"} · first_drop_date - · source_label ${parent.source_label ?? "-"} · variant ${parent.variant ?? "-"}`)
if (parent.drop_date) console.warn(`⚠ parent drop_date is ${parent.drop_date} — left as is (the brief says no drop dates; clear it by hand if it is not wanted)`)

// Anything that would make an MFM-A / MFM-B call skip the line_label step.
const { data: clash } = await sb.from("campaigns").select("id, name, source_label").in("source_label", ["MFM-A", "MFM-B"])
if (clash?.length) console.warn(`⚠ ${clash.map((c) => `${c.name} has source_label ${c.source_label}`).join("; ")} — source_label wins before line_label, so January would never get those calls. Fix before the first drop.`)
const { data: others } = await sb.from("campaigns").select("id, name, line_label, parent_campaign_id").in("line_label", ["MFM-A", "MFM-B"])
for (const o of others ?? []) if (o.parent_campaign_id !== PARENT) console.log(`note: ${o.name} also declares line_label ${o.line_label} — the campaign with the latest started first drop wins`)

const count = async (table) => {
  const { count: n, error } = await sb.from(table).select("*", { count: "exact", head: true }).eq("campaign_id", PARENT)
  return error ? `? (${error.message})` : n
}
const before = { zips: await count("campaign_zips"), params: await count("campaign_list_params"), records: await count("mail_records") }
console.log(`parent's rows: campaign_zips ${before.zips} · campaign_list_params ${before.params} · mail_records ${before.records}`)

const { data: kids, error: kErr } = await sb.from("campaigns").select("id, name, piece, line_label, source_label, variant, channel").eq("parent_campaign_id", PARENT)
if (kErr) die(`children read failed: ${kErr.message}`, 3)
const plan = []
if (parent.name !== NAME || parent.channel !== "direct_mail") plan.push({ op: "update parent", patch: { name: NAME, channel: "direct_mail" } })
for (const c of CHILDREN) {
  const have = (kids ?? []).filter((k) => k.piece === c.piece)
  if (have.length > 1) die(`REFUSED: ${have.length} children with piece ${c.piece} under ${PARENT}`)
  if (!have.length) {
    plan.push({ op: `insert child ${c.piece}`, row: { name: c.name, channel: "direct_mail", piece: c.piece, line_label: c.line_label, parent_campaign_id: PARENT, drop_date: parent.drop_date ?? null, notes: c.notes } })
  } else {
    const k = have[0]
    if (k.source_label) console.warn(`⚠ child ${k.name} has source_label ${k.source_label} — left as is`)
    const patch = {}
    if (k.name !== c.name) patch.name = c.name
    if (k.line_label !== c.line_label) patch.line_label = c.line_label
    if (k.channel !== "direct_mail") patch.channel = "direct_mail"
    if (Object.keys(patch).length) plan.push({ op: `update child ${c.piece} (${k.id})`, id: k.id, patch })
  }
}
if (!plan.length) { console.log("✓ already set up — nothing to do"); process.exit(0) }
for (const p of plan) console.log(`${commit ? "→" : "would"} ${p.op}: ${JSON.stringify(p.patch ?? p.row)}`)
if (!commit) { console.log("dry run — add --commit to write"); process.exit(0) }

for (const p of plan) {
  if (p.op === "update parent") {
    const { error } = await sb.from("campaigns").update(p.patch).eq("id", PARENT)
    if (error) die(`parent update failed: ${error.message}`, 3)
  } else if (p.row) {
    const { error } = await sb.from("campaigns").insert(p.row)
    if (error) die(`${p.op} failed: ${error.message}`, 3)
  } else {
    const { error } = await sb.from("campaigns").update(p.patch).eq("id", p.id)
    if (error) die(`${p.op} failed: ${error.message}`, 3)
  }
  console.log(`✓ ${p.op}`)
}
const after = { zips: await count("campaign_zips"), params: await count("campaign_list_params"), records: await count("mail_records") }
if (JSON.stringify(after) !== JSON.stringify(before)) die(`RECONCILE FAIL: parent's rows changed ${JSON.stringify(before)} → ${JSON.stringify(after)}`)
console.log(`✓ parent's rows unchanged: ${JSON.stringify(after)}`)
