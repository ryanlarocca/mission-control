#!/usr/bin/env node
// People credited to a mailing family by its LINE (they dialed / texted / emailed
// the letter's own number or alias) who still have no linked mailed record —
// the daily hand check for a reused-line mailing (briefs/
// BRIEF_MF_JAN27_LIST_AND_SCAN_PAGE_2026-12-03.md, Task 1 step 8). Read-only.
//
//   node --env-file=.env.local scripts/unmatched-callers.mjs --campaign <parent uuid> [--since YYYY-MM-DD] [--json]
//
// One line per person (phone, else email, else Gmail thread — the same keys the
// card groups by): name, phone, the address heard, newest row (date, line,
// row id). Fix each on the card with "Link mailed record".
import { createClient } from "@supabase/supabase-js"
import { isAnonymousCaller } from "../lib/anonymous.ts"

const arg = (k) => { const i = process.argv.indexOf(k); return i > -1 ? process.argv[i + 1] : null }
const parent = arg("--campaign"), since = arg("--since"), asJson = process.argv.includes("--json")
if (!parent || (since && !/^\d{4}-\d{2}-\d{2}$/.test(since))) { console.error("usage: --campaign <parent uuid> [--since YYYY-MM-DD] [--json]"); process.exit(1) }
const sb = createClient(process.env.LRG_SUPABASE_URL, process.env.LRG_SUPABASE_SERVICE_KEY, { auth: { persistSession: false } })

const { data: fam, error: fErr } = await sb.from("campaigns").select("id, name, parent_campaign_id, first_drop_date").or(`id.eq.${parent},parent_campaign_id.eq.${parent}`)
if (fErr) { console.error(fErr.message); process.exit(3) }
const root = (fam ?? []).find((c) => c.id === parent)
if (!root) { console.error(`no campaign ${parent}`); process.exit(2) }
if (root.parent_campaign_id) { console.error(`${root.name} is a child — pass its parent ${root.parent_campaign_id}`); process.exit(2) }
const famIds = fam.map((c) => c.id)
const nameOf = new Map(fam.map((c) => [c.id, c.name]))

// Every row credited to the family by its line. ORDER BY is load-bearing for range paging.
const rows = []
for (let from = 0; ; from += 1000) {
  let q = sb.from("leads")
    .select("id, created_at, name, caller_phone, email, gmail_thread_id, property_address, twilio_number, campaign_id, campaign_via, mail_record_id, is_junk")
    .in("campaign_id", famIds).eq("campaign_via", "line")
  if (since) q = q.gte("created_at", `${since}T00:00:00-08:00`)
  const { data, error } = await q.order("id").range(from, from + 999)
  if (error) { console.error(error.message); process.exit(3) }
  rows.push(...data); if (data.length < 1000) break
}

const key = (r) => (r.caller_phone && !isAnonymousCaller(r.caller_phone) ? `p:${r.caller_phone}` : r.email ? `e:${r.email.toLowerCase()}` : r.gmail_thread_id ? `t:${r.gmail_thread_id}` : `id:${r.id}`)
const people = new Map()
for (const r of rows) { const k = key(r); if (!people.has(k)) people.set(k, []); people.get(k).push(r) }

// A person is matched when ANY of their rows (line-credited or not) carries a link.
const linked = new Set()
for (const [k, rs] of people) if (rs.some((r) => r.mail_record_id)) linked.add(k)
const toCheck = Array.from(people.keys()).filter((k) => !linked.has(k))
for (let i = 0; i < toCheck.length; i += 100) {
  const chunk = toCheck.slice(i, i + 100)
  const ors = chunk.map((k) => k.startsWith("p:") ? `caller_phone.eq.${k.slice(2)}` : k.startsWith("e:") ? `email.eq.${k.slice(2)}` : k.startsWith("t:") ? `gmail_thread_id.eq.${k.slice(2)}` : `id.eq.${k.slice(3)}`)
  const { data, error } = await sb.from("leads").select("caller_phone, email, gmail_thread_id, id, mail_record_id").or(ors.join(",")).not("mail_record_id", "is", null).limit(1000)
  if (error) { console.error(error.message); process.exit(3) }
  for (const r of data ?? []) {
    for (const k of [r.caller_phone && `p:${r.caller_phone}`, r.email && `e:${r.email.toLowerCase()}`, r.gmail_thread_id && `t:${r.gmail_thread_id}`, `id:${r.id}`]) if (k) linked.add(k)
  }
}

const out = []
for (const [k, rs] of people) {
  if (linked.has(k)) continue
  if (rs.every((r) => r.is_junk)) continue
  const newest = [...rs].sort((a, b) => b.created_at.localeCompare(a.created_at))[0]
  out.push({
    name: rs.map((r) => r.name).find((n) => n && n.trim()) ?? null,
    phone: rs.find((r) => r.caller_phone)?.caller_phone ?? null,
    email: rs.find((r) => r.email)?.email ?? null,
    address_heard: [...rs].sort((a, b) => b.created_at.localeCompare(a.created_at)).map((r) => r.property_address).find((a) => a && a.trim()) ?? null,
    newest: { at: newest.created_at, line: newest.twilio_number, campaign: nameOf.get(newest.campaign_id) ?? newest.campaign_id, lead_id: newest.id },
    rows: rs.length,
  })
}
out.sort((a, b) => b.newest.at.localeCompare(a.newest.at))

if (asJson) { console.log(JSON.stringify(out, null, 2)); process.exit(0) }
console.log(`${root.name}: ${people.size} people credited by line${since ? ` since ${since}` : ""} · ${out.length} with no mailed record linked${root.first_drop_date ? "" : " · (mailing not started yet)"}`)
for (const p of out) {
  console.log(`• ${p.name ?? "(no name)"} · ${p.phone ?? p.email ?? "-"} · heard: ${p.address_heard ?? "(no address)"} · newest ${p.newest.at.slice(0, 16).replace("T", " ")} on ${p.newest.line ?? "-"} (${p.newest.campaign}) · lead ${p.newest.lead_id} · ${p.rows} row${p.rows === 1 ? "" : "s"}`)
}
