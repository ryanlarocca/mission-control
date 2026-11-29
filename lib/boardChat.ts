import { getLeadsClient } from "@/lib/leads"
import {
  BOARD_COLS,
  BOARD_DONE_DAYS,
  BOARD_LANE_LABEL,
  BOARD_LANES,
  BOARD_LOG_COLS,
  type BoardItem,
  type BoardLogEntry,
  isBackFromHold,
  isBoardLane,
  isHeld,
  pacificToday,
  sortOpen,
} from "@/lib/boardItems"

// The Board as the Claude chat app sees it through the Mission Control
// connector (app/api/mcp/[secret]). Reads return plain text for a voice or
// chat reply; writes are stamped updated_by "Chat" and follow the same rules
// as scripts/board.mjs (2026-11-29):
//   SAME-CARD GUARD — a card changed by someone else (Code, or Ryan on the
//   page) in the last 30 min is not overwritten: the write returns NOT SAVED
//   plus the card as it is now; Chat merges both updates and retries with
//   confirm. Every save also requires updated_at unchanged since the read.

export const CHAT_WRITER = "Chat"
const GUARD_MIN = 30
const DATE = /^\d{4}-\d{2}-\d{2}$/

const writer = (w: string | null) => (w === "Claude" ? "Code" : w) // pre-11-29 stamps

function clean(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null
  const t = v.trim()
  return t ? t.slice(0, max) : null
}

export function cardText(c: BoardItem, today = pacificToday()): string {
  const bits = [`• ${c.title}${c.tag ? ` [${c.tag}]` : ""} — ${BOARD_LANE_LABEL[c.lane] ?? c.lane}`]
  if (c.next_step) bits.push(`  status: ${c.next_step}`)
  if (c.waiting_on) bits.push(`  waiting on: ${c.waiting_on}`)
  if (c.due_date) {
    const when = c.on_hold
      ? `on hold until ${c.due_date}`
      : `next check-in ${c.due_date}${c.due_date < today ? " (PASSED)" : c.due_date === today ? " (today)" : ""}`
    bits.push(`  ${when}${c.due_note ? ` ${c.due_note}` : ""}`)
  } else bits.push("  needs a date")
  if (isBackFromHold(c, today)) bits.push("  BACK FROM HOLD — needs a refresh")
  const by = writer(c.updated_by)
  bits.push(`  last changed ${c.updated_at.slice(0, 10)}${by ? ` by ${by}` : ""} · key: ${c.key ?? c.id}`)
  return bits.join("\n")
}

export async function boardText(): Promise<string> {
  const sb = getLeadsClient()
  const since = new Date(Date.now() - BOARD_DONE_DAYS * 86_400_000).toISOString()
  const [open, done] = await Promise.all([
    sb.from("board_items").select(BOARD_COLS).eq("status", "open").limit(1000),
    sb.from("board_items").select(BOARD_COLS).eq("status", "done").gte("done_at", since).order("done_at", { ascending: false }).limit(50),
  ])
  const err = open.error ?? done.error
  if (err) throw new Error(err.message)
  const today = pacificToday()
  const cards = ((open.data ?? []) as BoardItem[]).sort(sortOpen)
  const held = cards.filter((c) => isHeld(c, today))
  const active = cards.filter((c) => !isHeld(c, today))
  const out = [`The Board — ${active.length} open · ${held.length} on hold (today ${today}, Pacific)`]
  for (const lane of BOARD_LANES) {
    const inLane = active.filter((c) => c.lane === lane)
    if (!inLane.length) continue
    out.push("", `${BOARD_LANE_LABEL[lane]} (${inLane.length})`, ...inLane.map((c) => cardText(c, today)))
  }
  if (held.length) out.push("", `On hold (${held.length})`, ...held.map((c) => cardText(c, today)))
  const doneCards = (done.data ?? []) as BoardItem[]
  if (doneCards.length) out.push("", `Done this week (${doneCards.length})`, ...doneCards.map((c) => `• ${c.title} (done ${String(c.done_at).slice(0, 10)}) · key: ${c.key ?? c.id}`))
  return out.join("\n")
}

async function findCard(key: string): Promise<BoardItem | null> {
  const q = getLeadsClient().from("board_items").select(BOARD_COLS)
  const { data, error } = /^[0-9a-f-]{36}$/i.test(key) ? await q.eq("id", key).maybeSingle() : await q.eq("key", key).maybeSingle()
  if (error) throw new Error(error.message)
  return (data as BoardItem | null) ?? null
}

export async function historyText(key: string): Promise<string> {
  const c = await findCard(key)
  if (!c) return `No card with key "${key}". Use board_list to see the keys.`
  const { data, error } = await getLeadsClient().from("board_item_log").select(BOARD_LOG_COLS).eq("item_id", c.id).order("at", { ascending: false }).limit(20)
  if (error) throw new Error(error.message)
  const rows = (data ?? []) as BoardLogEntry[]
  const lines = rows.map((h) => {
    const when = new Date(h.at).toLocaleString("en-US", { timeZone: "America/Los_Angeles", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
    return `• ${when} · ${writer(h.by_who) ?? "?"} · ${h.kind}${h.note ? ` (${h.note})` : ""}\n  ${h.next_step ?? ""}`
  })
  return [`History — ${c.title} (newest first)`, cardText(c), "", ...lines].join("\n")
}

/** Someone else changed this card in the last 30 min → refuse (unless confirm). */
function guardText(c: BoardItem, confirm: boolean): string | null {
  if (confirm) return null
  const by = writer(c.updated_by)
  if (!by || by === CHAT_WRITER) return null
  const mins = (Date.now() - Date.parse(c.updated_at)) / 60_000
  if (mins >= GUARD_MIN) return null
  return (
    `NOT SAVED — ${by} changed "${c.title}" ${Math.max(0, Math.round(mins))} min ago. The card right now:\n${cardText(c)}\n\n` +
    `Keep ${by}'s news: write one status line that has both updates, then call again with confirm: true.`
  )
}

async function save(c: BoardItem, patch: Record<string, unknown>): Promise<BoardItem | string> {
  const { data, error } = await getLeadsClient()
    .from("board_items")
    .update({ ...patch, updated_at: new Date().toISOString(), updated_by: CHAT_WRITER })
    .eq("id", c.id)
    .eq("updated_at", c.updated_at)
    .select(BOARD_COLS)
    .maybeSingle()
  if (error) throw new Error(error.message)
  if (!data) return `NOT SAVED — "${c.title}" changed a moment ago. Call board_list (or board_history) and try again.`
  return data as BoardItem
}

type Args = Record<string, unknown>

/** Fields shared by add + update. Returns the patch or an error message. */
function patchFrom(a: Args, today: string): Record<string, unknown> | string {
  const p: Record<string, unknown> = {}
  if (a.title !== undefined) {
    const t = clean(a.title, 200)
    if (!t) return "Title can't be empty."
    p.title = t
  }
  if (a.status_line !== undefined) p.next_step = clean(a.status_line, 500)
  if (a.lane !== undefined) {
    if (!isBoardLane(a.lane)) return `lane must be one of: ${BOARD_LANES.join(", ")} (you = Ryan's move, waiting = waiting on someone, me = Claude handling it).`
    p.lane = a.lane
  }
  if (a.waiting_on !== undefined) p.waiting_on = clean(a.waiting_on, 120)
  if (a.tag !== undefined) p.tag = clean(a.tag, 24)
  if (a.check_in !== undefined) {
    if (a.check_in === null || a.check_in === "" || a.check_in === "none") p.due_date = null
    else if (typeof a.check_in === "string" && DATE.test(a.check_in)) p.due_date = a.check_in
    else return "check_in must be YYYY-MM-DD."
  }
  if (a.hold_until !== undefined) {
    if (typeof a.hold_until !== "string" || !DATE.test(a.hold_until)) return "hold_until must be YYYY-MM-DD."
    if (a.hold_until <= today) return `hold_until must be after today (${today}).`
    p.on_hold = true
    p.due_date = a.hold_until
  }
  if (a.unhold === true) p.on_hold = false
  if ("due_date" in p && p.due_date === null) p.on_hold = false
  return p
}

export async function updateCard(a: Args): Promise<string> {
  const key = clean(a.key, 120)
  if (!key) return "key is required (from board_list)."
  const c = await findCard(key)
  if (!c) return `No card with key "${key}". Use board_list to see the keys.`
  const p = patchFrom(a, pacificToday())
  if (typeof p === "string") return p
  if (!Object.keys(p).length) return "Nothing to change."
  if (p.on_hold === true && !(p.due_date ?? c.due_date)) return "On hold needs a date to come back (hold_until)."
  const blocked = guardText(c, a.confirm === true)
  if (blocked) return blocked
  const saved = await save(c, p)
  if (typeof saved === "string") return saved
  return `Saved.\n${cardText(saved)}`
}

export async function addCard(a: Args): Promise<string> {
  const key = clean(a.key, 60)?.toLowerCase()
  if (!key || !/^[a-z0-9][a-z0-9-]*$/.test(key)) return "key is required: a short slug like amex-swap (letters, numbers, dashes)."
  const existing = await findCard(key)
  if (existing) return `A card with key "${key}" already exists — use board_update instead.\n${cardText(existing)}`
  const today = pacificToday()
  const p = patchFrom(a, today)
  if (typeof p === "string") return p
  if (!p.title) return "title is required."
  if (!("due_date" in p) || !p.due_date) return "A new card needs a next check-in date (check_in) or hold_until."
  const { data, error } = await getLeadsClient()
    .from("board_items")
    .insert({ key, lane: "you", source: "chat app", ...p, updated_by: CHAT_WRITER })
    .select(BOARD_COLS)
    .single()
  if (error) throw new Error(error.message)
  return `Added.\n${cardText(data as BoardItem)}`
}

export async function setDone(a: Args, done: boolean): Promise<string> {
  const key = clean(a.key, 120)
  if (!key) return "key is required (from board_list)."
  const c = await findCard(key)
  if (!c) return `No card with key "${key}".`
  if ((c.status === "done") === done) return `"${c.title}" is already ${done ? "done" : "open"}.`
  const saved = await save(c, { status: done ? "done" : "open", done_at: done ? new Date().toISOString() : null })
  if (typeof saved === "string") return saved
  return done ? `Marked done: ${saved.title} (shows under Done this week; board_reopen undoes it).` : `Reopened: ${saved.title}`
}
