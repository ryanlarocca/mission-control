#!/usr/bin/env node
// What is on Ryan's Follow Ups list right now (due today, overdue, replied and
// not answered) — the same list the Follow Ups tab shows, read from production.
// Used by the morning flow (Ryan 2026-12-06: a seller who answered an autopilot
// text on a Friday sat on Follow Ups over the weekend and never came up).
//   node scripts/followups-today.mjs          compact list
//   node scripts/followups-today.mjs --json   raw rows
import fs from "node:fs"
import crypto from "node:crypto"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..")
const envFile = process.env.ENV_FILE || [path.join(root, ".env.local"), path.join(root, "../../../.env.local")].find((f) => fs.existsSync(f))
for (const l of fs.readFileSync(envFile, "utf8").split("\n")) {
  const m = l.match(/^([A-Z0-9_]+)=(.*)$/)
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^"|"$/g, "")
}
const base = process.env.MC_BASE_URL || "https://mission-control-three-chi.vercel.app"
const t = Date.now().toString()
const token = `${t}.${crypto.createHmac("sha256", process.env.MC_SESSION_SECRET).update(t).digest("hex")}`
const res = await fetch(`${base}/api/follow-ups`, { headers: { cookie: `mc_session=${token}` } })
if (!res.ok) { console.error(`Follow Ups: HTTP ${res.status} ${await res.text()}`); process.exit(1) }
const { rows = [], failed = [] } = await res.json()
if (process.argv.includes("--json")) { console.log(JSON.stringify(rows, null, 1)); process.exit(0) }

const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(new Date())
const day = (iso) => new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", weekday: "short", month: "short", day: "numeric" }).format(new Date(iso))
console.log(`Follow Ups (${rows.length}) as of ${today}`)
for (const r of rows) {
  const p = r.primary || {}
  const lastIn = (r.history?.items || []).find((h) => h.dir === "in")
  const due = p.due ? (p.due < today ? `OVERDUE since ${p.due}` : p.due === today ? "due today" : `due ${p.due}`) : r.replied ? "replied, not answered" : ""
  console.log(`\n• ${r.name || r.phone || r.email} — ${r.propertyAddress || "no address"} · ${r.source || ""} · ${r.temperature || ""} · ${due}`)
  if (p.reason) console.log(`  why: ${p.reason}`)
  if (lastIn) console.log(`  their last: ${day(lastIn.at)} (${lastIn.kind}) "${String(lastIn.line || "").slice(0, 160)}"`)
}
if (failed.length) console.log(`\n${failed.length} drip(s) failed to send — see the Follow Ups tab.`)
