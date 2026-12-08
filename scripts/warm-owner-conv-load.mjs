#!/usr/bin/env node
/**
 * Load the conversation-review picks (helpers' out/shard*.json) into
 * warm_owner_conv_review — the separate "Conversation review" list
 * (2026-12-07). Never touches warm_owner_review or Ryan's picks, and skips
 * rows locked as the final January list (locked_at set, 2026-12-08).
 *
 *   node scripts/warm-owner-conv-load.mjs <dir-with-out/>  [--apply]
 */
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DIR = process.argv[2]; const APPLY = process.argv.includes("--apply")
if (!DIR) { console.error("usage: <dir> [--apply]"); process.exit(1) }
for (const line of fs.readFileSync(path.join(__dirname, "..", ".env.local"), "utf-8").split(/\r?\n/)) {
  const eq = line.indexOf("="); if (eq < 0 || line.trim().startsWith("#")) continue
  let val = line.slice(eq + 1).trim(); if (/^['"]/.test(val)) val = val.slice(1, -1)
  process.env[line.slice(0, eq).trim()] ??= val
}
const rows = []
for (const f of fs.readdirSync(path.join(DIR, "out")).filter(f => /^shard\d\.json$/.test(f)).sort())
  rows.push(...JSON.parse(fs.readFileSync(path.join(DIR, "out", f), "utf-8")))
const PICKS = new Set(["vip", "warm", "cold", "cut"])
const bad = rows.filter(r => !r.ref || !PICKS.has(String(r.pick).toLowerCase()))
const byRef = new Map(rows.filter(r => !bad.includes(r)).map(r => [r.ref, {
  ref: r.ref, num: Number.isFinite(Number(r.num)) ? Number(r.num) : null, pick: String(r.pick).toLowerCase(),
  reason: r.reason ?? null, quote: r.quote ?? null, quote_src: r.quote_src ?? null, unsure: !!r.unsure, needs_address: !!r.needs_address,
}]))
const c = {}; for (const r of byRef.values()) c[r.pick] = (c[r.pick] ?? 0) + 1
console.log({ rows: rows.length, unique: byRef.size, bad: bad.length, ...c, unsure: [...byRef.values()].filter(r => r.unsure).length })
if (APPLY) {
  const { createClient } = await import("@supabase/supabase-js")
  const sb = createClient(process.env.LRG_SUPABASE_URL, process.env.LRG_SUPABASE_SERVICE_KEY, { auth: { persistSession: false } })
  const { data: locked, error: le } = await sb.from("warm_owner_conv_review").select("ref").not("locked_at", "is", null)
  if (le) throw le
  for (const { ref } of locked ?? []) byRef.delete(ref)
  console.log(`skipping ${locked?.length ?? 0} locked rows`)
  const { error } = await sb.from("warm_owner_conv_review").upsert([...byRef.values()].map(r => ({ ...r, reviewed_at: new Date().toISOString() })), { onConflict: "ref" })
  if (error) throw error
  console.log(`loaded ${byRef.size}`)
}
