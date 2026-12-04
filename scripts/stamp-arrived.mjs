#!/usr/bin/env node
// Stamp when a direct-mail batch went out / landed. Dry-run by default.
//   node --env-file=.env.local scripts/stamp-arrived.mjs --campaign <uuid> --batch N [--arrived YYYY-MM-DD] [--drop YYYY-MM-DD] [--seed-only] [--commit]
//
// --arrived: Ryan learns the date from the seed piece (one per batch, mailed
//   to his own address); the stamp goes on every row of the batch so segment
//   timing can measure days-from-arrival.
// --drop: the day the batch was mailed. Stamps mail_records.drop_date on the
//   batch and, when the campaign has no first_drop_date yet, sets it
//   (2026-12-03, second list). first_drop_date is what STARTS a list: from
//   that day intake searches it, links to it and credits it (lib/mailMatch
//   startedLists, lib/mailCredit), and a reused line's calls go to it
//   (campaigns.line_label). Before it the list is inert.
// At least one of --arrived / --drop. --campaign is the list's campaign (the
// parent, where mail_records live).
import { createClient } from "@supabase/supabase-js"
const arg = (k) => { const i = process.argv.indexOf(k); return i > -1 ? process.argv[i + 1] : null }
const campaign = arg("--campaign"), batch = Number(arg("--batch")), arrived = arg("--arrived"), drop = arg("--drop")
const seedOnly = process.argv.includes("--seed-only"), commit = process.argv.includes("--commit")
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s ?? "")
if (!campaign || !Number.isInteger(batch) || batch < 1 || (!arrived && !drop) || (arrived && !isDate(arrived)) || (drop && !isDate(drop))) {
  console.error("usage: --campaign <uuid> --batch N [--arrived YYYY-MM-DD] [--drop YYYY-MM-DD] [--seed-only] [--commit]  (at least one of --arrived / --drop)"); process.exit(1)
}
if (seedOnly && drop) { console.error("--drop stamps the whole batch (it starts the mailing); don't combine it with --seed-only"); process.exit(1) }
const sb = createClient(process.env.LRG_SUPABASE_URL, process.env.LRG_SUPABASE_SERVICE_KEY, { auth: { persistSession: false } })

const { data: camp, error: cErr } = await sb.from("campaigns").select("id, name, parent_campaign_id, first_drop_date").eq("id", campaign).maybeSingle()
if (cErr) throw cErr
if (!camp) { console.error(`no campaign ${campaign}`); process.exit(2) }
if (camp.parent_campaign_id) { console.error(`${camp.name} is an A/B child — stamp its parent ${camp.parent_campaign_id} (the list lives there)`); process.exit(2) }

let q = sb.from("mail_records").select("id, record_id, arm, is_seed, arrived_at, drop_date").eq("campaign_id", campaign).eq("batch", batch)
if (seedOnly) q = q.eq("is_seed", true)
const rows = []
for (let from = 0; ; from += 1000) { const { data, error } = await q.order("record_id").range(from, from + 999); if (error) throw error; rows.push(...data); if (data.length < 1000) break }
const already = rows.filter((r) => r.arrived_at).length
const dropped = rows.filter((r) => r.drop_date).length
console.log(`${camp.name} batch ${batch}: ${rows.length} rows${seedOnly ? " (seeds only)" : ""} · ${already} arrival-stamped · ${dropped} drop-stamped · arms ${JSON.stringify(rows.reduce((a, r) => ((a[r.arm] = (a[r.arm] ?? 0) + 1), a), {}))}`)
if (!rows.length) process.exit(2)

// first_drop_date: set once, on the first --drop. Never moved by a later batch.
const setsStart = !!drop && !camp.first_drop_date
if (drop && camp.first_drop_date) {
  console.log(`campaign first_drop_date already ${camp.first_drop_date} — left as is${drop < camp.first_drop_date ? ` (⚠ this batch's drop ${drop} is EARLIER; fix by hand if the first date was wrong)` : ""}`)
}
if (setsStart) console.log(`campaign first_drop_date ${drop}: the list STARTS that day — intake searches, links and credits it from then on`)

const patch = { ...(arrived ? { arrived_at: arrived } : {}), ...(drop ? { drop_date: drop } : {}) }
if (!commit) {
  console.log(`dry run — would set ${Object.entries(patch).map(([k, v]) => `${k} = ${v}`).join(", ")} on ${rows.length} rows${setsStart ? `, and campaigns.first_drop_date = ${drop}` : ""}; add --commit`)
  process.exit(0)
}
let upd = sb.from("mail_records").update(patch).eq("campaign_id", campaign).eq("batch", batch)
if (seedOnly) upd = upd.eq("is_seed", true)
const { data, error } = await upd.select("id")
if (error) throw error
if (data.length !== rows.length) { console.error(`RECONCILE FAIL: updated ${data.length}, expected ${rows.length}`); process.exit(2) }
console.log(`✓ stamped ${data.length} rows of batch ${batch}: ${Object.entries(patch).map(([k, v]) => `${k} ${v}`).join(", ")}`)
if (setsStart) {
  // Only when still unset — a concurrent run can't move an existing start.
  const { data: c2, error: sErr } = await sb.from("campaigns").update({ first_drop_date: drop }).eq("id", campaign).is("first_drop_date", null).select("id")
  if (sErr) { console.error(`first_drop_date update failed: ${sErr.message}`); process.exit(3) }
  console.log(c2?.length ? `✓ ${camp.name} first_drop_date = ${drop}` : "first_drop_date was set by someone else meanwhile — left as is")
}
