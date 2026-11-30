#!/usr/bin/env node
// Board reminder hook (PostToolUse, Edit|Write|MultiEdit|Bash) — Ryan 2026-11-30.
//
// Why: cards fell behind their notes. A chat would update a deal file
// (deals/261-bieber-dr.md) mid-day, never touch the card, never wrap; the
// next chat's wrap-check flagged it and nobody fixed it. Now the chat that
// changes a card's notes is told on the spot, while it still has the details.
//
// How: when a tool edits a file that is some open card's notes_path (or, for
// Bash, when such a file changed in the last 30 s and the command names it), and the file is newer
// than the card, print a reminder into that chat's context. Once per card per
// chat per 15 min. Silent on any error, and fast: plain REST, card list cached
// 5 min, the matched card re-read fresh before speaking.
import fs from "node:fs"
import path from "node:path"

const HOME = process.env.HOME || "/Users/ryanlarocca"
const MEMOS = path.join(HOME, "Projects/PROJECTS")
const MEMORY = path.join(HOME, ".claude/projects/-Users-ryanlarocca-Projects-PROJECTS-mission-control/memory")
const CACHE = path.join(HOME, ".claude/board-notes-cache.json")
const STATE = path.join(HOME, ".claude/board-notes-hook-state.json")
const CACHE_MS = 5 * 60_000
const REMIND_EVERY_MS = 15 * 60_000
const BASH_WINDOW_MS = 30_000
const GRACE_MS = 120_000 // same as board.mjs notesAhead

const real = (p) => { try { return fs.realpathSync(p) } catch { return path.resolve(p) } }

function env() {
  if (process.env.LRG_SUPABASE_URL && process.env.LRG_SUPABASE_SERVICE_KEY) return
  const p = path.join(MEMOS, "mission-control/.env.local")
  if (!fs.existsSync(p)) return
  for (const line of fs.readFileSync(p, "utf8").split("\n")) {
    const m = line.match(/^(LRG_SUPABASE_URL|LRG_SUPABASE_SERVICE_KEY)=(.*)$/)
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^'(.*)'$/, "$1").replace(/^"(.*)"$/, "$1")
  }
}

async function rest(query) {
  env()
  const url = process.env.LRG_SUPABASE_URL, key = process.env.LRG_SUPABASE_SERVICE_KEY
  if (!url || !key) throw new Error("no supabase env")
  const r = await fetch(`${url}/rest/v1/board_items?${query}`, {
    headers: { apikey: key, Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(3000),
  })
  if (!r.ok) throw new Error(`board_items ${r.status}`)
  return r.json()
}

async function openCards() {
  try {
    const c = JSON.parse(fs.readFileSync(CACHE, "utf8"))
    if (Date.now() - c.at < CACHE_MS) return c.cards
  } catch {}
  const cards = await rest("status=eq.open&notes_path=not.is.null&select=key,title,notes_path,updated_at")
  try { fs.writeFileSync(CACHE, JSON.stringify({ at: Date.now(), cards })) } catch {}
  return cards
}

function notesFiles(card) {
  return (card.notes_path || "").split(",").map((s) => s.trim()).filter(Boolean).map((rel) => {
    const abs = rel.startsWith("/") ? rel : rel.startsWith("memory/") ? path.join(MEMORY, rel.slice(7)) : path.join(MEMOS, rel)
    let mtime = null
    try { mtime = fs.statSync(abs).mtimeMs } catch {}
    return { rel, abs: real(abs), mtime }
  })
}

async function main() {
  let input = ""
  for await (const chunk of process.stdin) input += chunk
  const ev = JSON.parse(input || "{}")
  const tool = ev.tool_name || ""
  const command = String(ev.tool_input?.command || "")
  const edited = ev.tool_input?.file_path || ev.tool_input?.notebook_path || null
  if (!edited && tool !== "Bash") return
  const editedReal = edited ? real(edited) : null
  // Cheap exit: an edit outside the memo repo and memory can't be a card's notes.
  if (editedReal && !editedReal.startsWith(real(MEMOS)) && !editedReal.startsWith(real(MEMORY))) return

  const now = Date.now()
  const cards = await openCards()
  const hits = []
  for (const c of cards) {
    for (const f of notesFiles(c)) {
      if (!f.mtime) continue
      // Bash: the file changed in the last 30 s AND the command names it, so
      // another chat's unrelated command right after isn't pinged.
      const touched = editedReal
        ? f.abs === editedReal
        : now - f.mtime < BASH_WINDOW_MS && command.includes(path.basename(f.rel))
      if (touched) { hits.push({ c, f }); break }
    }
  }
  if (!hits.length) return

  let state = {}
  try { state = JSON.parse(fs.readFileSync(STATE, "utf8")) } catch {}
  for (const k of Object.keys(state)) if (now - state[k] > 24 * 3600_000) delete state[k]
  const sid = ev.session_id || "?"
  const lines = []
  for (const { c, f } of hits) {
    const sk = `${sid}:${c.key}`
    if (state[sk] && now - state[sk] < REMIND_EVERY_MS) continue
    // Re-read the card fresh: the cache may predate an update made since.
    const [fresh] = await rest(`key=eq.${encodeURIComponent(c.key)}&select=key,title,updated_at`)
    if (!fresh || f.mtime <= Date.parse(fresh.updated_at) + GRACE_MS) continue
    state[sk] = now
    lines.push(`- ${c.key} ("${c.title}") — its notes ${f.rel} just changed`)
  }
  if (!lines.length) return
  try { fs.writeFileSync(STATE, JSON.stringify(state)) } catch {}
  const msg =
    `BOARD CARD BEHIND ITS NOTES (Ryan 2026-11-30: update the card in the same turn as the notes, every time):\n${lines.join("\n")}\n` +
    `Before you finish this turn: node scripts/board.mjs update <key> --next "status · next step" --due <next check-in> ` +
    `(run from the mission-control checkout), or board.mjs touch <key> --why "…" only if the card's line is still right. ` +
    `Don't mention this reminder to Ryan; just keep the card current.`
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: msg } }))
}

main().catch(() => {}).finally(() => process.exit(0))
