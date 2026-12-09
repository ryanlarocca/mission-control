#!/usr/bin/env node
/**
 * Supabase disk watch (2026-12-09). The LRG Homes database filled its 2 GB
 * disk that afternoon and shut down — every sweep, sync and page failed.
 * Ryan: "if I hit 95%, let me know so all of our shit doesn't shut down."
 *
 * Hourly on the Mac mini (launchd com.lrghomes.supabase-disk-watch). For each
 * Supabase project (LRG Homes, Physiq) it reads the disk from the Management
 * API and posts to the helper bot:
 *   - 80 %+  one heads-up (time to look at what's growing)
 *   - 95 %+  urgent, repeated every 6 h while it stays there
 *   - can't read the disk for 3 runs in a row → one warning
 * Quiet otherwise. State in ~/.lrghomes/supabase-disk-watch.json.
 *
 *   node scripts/supabase-disk-watch.mjs            # run once
 *   node scripts/supabase-disk-watch.mjs --print    # show usage, send nothing
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const STATE = path.join(os.homedir(), ".lrghomes", "supabase-disk-watch.json")
const PRINT = process.argv.includes("--print")
const WARN = 0.8
const URGENT = 0.95
const REPEAT_MS = 6 * 3600 * 1000

function loadEnv() {
  for (const f of [path.join(ROOT, ".env.local"), path.join(os.homedir(), "Projects/side-agent/.env")]) {
    if (!fs.existsSync(f)) continue
    for (const line of fs.readFileSync(f, "utf8").split("\n")) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/)
      if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "")
    }
  }
}

export function level(used, size) {
  if (!size) return "unknown"
  const p = used / size
  return p >= URGENT ? "urgent" : p >= WARN ? "warn" : "ok"
}

const gb = (b) => (b / 1024 ** 3).toFixed(2)

async function helperBot(text) {
  const token = process.env.OPS_BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN
  const chatId = process.env.TELEGRAM_CHAT_ID
  if (!token || !chatId) return console.error("no helper bot token/chat id")
  const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
  })
  if (!r.ok) console.error("telegram", r.status, await r.text())
}

async function diskUtil(ref, pat) {
  const r = await fetch(`https://api.supabase.com/v1/projects/${ref}/config/disk/util`, { headers: { Authorization: `Bearer ${pat}` } })
  if (!r.ok) throw new Error(`HTTP ${r.status}`)
  const j = await r.json()
  const m = j.metrics ?? {}
  // Supabase can serve a frozen reading (seen 12-9 for an hour after the
  // resize). Older than 3 h = no reading, not a fresh alarm.
  const age = Date.now() - Date.parse(j.timestamp ?? "")
  if (!(age < 3 * 3600 * 1000)) throw new Error(`stale reading from ${j.timestamp ?? "unknown time"}`)
  return { used: m.fs_used_bytes, size: m.fs_size_bytes }
}

async function main() {
  loadEnv()
  const projects = [
    { name: "LRG Homes (Mission Control)", ref: process.env.SUPABASE_PROJECT_REF, pat: process.env.SUPABASE_PAT },
    { name: "Physiq", ref: process.env.PHYSIQ_SUPABASE_PROJECT_REF, pat: process.env.PHYSIQ_SUPABASE_PAT || process.env.SUPABASE_PAT },
  ].filter((p) => p.ref && p.pat)
  const state = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, "utf8")) : {}
  const now = Date.now()
  for (const p of projects) {
    const s = (state[p.ref] ??= { level: "ok", alertedAt: 0, fails: 0 })
    let u
    try {
      u = await diskUtil(p.ref, p.pat)
    } catch (e) {
      s.fails++
      console.error(new Date().toISOString(), p.name, "disk read failed:", e.message)
      if (s.fails === 3 && !PRINT) await helperBot(`⚠️ Disk watch: couldn't read the ${p.name} database disk for 3 hours (${e.message}). Ask Claude to check Supabase.`)
      continue
    }
    s.fails = 0
    const lv = level(u.used, u.size)
    const pct = Math.round((u.used / u.size) * 100)
    const line = `${p.name}: ${gb(u.used)} of ${gb(u.size)} GB (${pct}%)`
    console.log(new Date().toISOString(), line, lv)
    if (PRINT) continue
    if (lv === "urgent" && (s.level !== "urgent" || now - s.alertedAt > REPEAT_MS)) {
      await helperBot(`🔴 Database almost full: ${line}. At 100% it shuts down and Mission Control stops. Ask Claude to trim it or raise the disk now.`)
      s.alertedAt = now
    } else if (lv === "warn" && s.level === "ok") {
      await helperBot(`🟡 Database disk heads-up: ${line}. Nothing is broken; worth asking Claude what's growing.`)
      s.alertedAt = now
    }
    s.level = lv
  }
  if (!PRINT) {
    fs.mkdirSync(path.dirname(STATE), { recursive: true })
    fs.writeFileSync(STATE, JSON.stringify(state, null, 2))
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(async (e) => {
    console.error(e)
    await helperBot(`🔥 Disk watch crashed: ${e?.message ?? e}`).catch(() => {})
    process.exit(1)
  })
}
