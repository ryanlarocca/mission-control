// Deal tracker — shared types + pure logic (2026-11-30,
// briefs/BRIEF_deal-tracker-build_2026-11-30.md).
//
// Property deals that agents, wholesalers and personal contacts bring the owner,
// tracked from the moment HE makes a move. Never mailer or website leads,
// never a `leads` row.
//
// CLIENT-SAFE: no server imports here (the Deals section in the Relationships
// tab imports this file). lib/mailNorm is pure with no imports of its own.
// DB helpers live in lib/dealTrackerDb.ts, sends in lib/dealTrackerSend.ts,
// Telegram taps in lib/dealTrackerTelegram.ts.
//
// The clock rules here are mirrored by the Mac mini watcher
// (scripts/deal-tracker/*.mjs) — change both together.

import { normStreetDir, parseFreeAddress } from "./mailNorm"

export type DealState = "your_move" | "their_move" | "paused" | "passed" | "dead" | "contract"
export type DealChannel = "cell" | "cell_group" | "email" | "line"
export type CardKind = "nudge" | "reply" | "owed"
export type DealActor = "ryan" | "system" | "code"
export type DealEventKind =
  | "created" | "inbound" | "outbound" | "nudge_card" | "reply_card" | "owed_card" | "nudge_sent"
  | "send_failed" | "pause" | "unpause" | "auto_pause" | "pass" | "call_hold" | "draft_edit" | "edit"
  | "dead" | "contract"

export const DEAL_STATES: readonly DealState[] = ["your_move", "their_move", "paused", "passed", "dead", "contract"]
export const DEAL_CHANNELS: readonly DealChannel[] = ["cell", "cell_group", "email", "line"]
export const ACTIVE_STATES: readonly DealState[] = ["your_move", "their_move", "paused"]
export const CLOSED_STATES: readonly DealState[] = ["passed", "dead", "contract"]

/** One tracked_deals row (dates as the DB returns them: timestamptz ISO, date YYYY-MM-DD). */
export interface TrackedDeal {
  id: string
  created_at: string
  updated_at: string
  address: string
  street_key: string | null
  relationship_id: string | null
  contact_name: string
  contact_phone: string | null
  contact_email: string | null
  channel: DealChannel
  chat_key: string | null
  chat_guid: string | null
  gmail_thread_id: string | null
  mailbox: string | null
  twilio_line: string | null
  ask_price: number | null
  my_price: number | null
  price_note: string | null
  state: DealState
  clock_at: string
  last_msg_at: string | null
  last_msg_from: "ryan" | "them" | null
  last_msg_text: string | null
  watch_through: string
  nudge_stage: number
  next_nudge_on: string | null
  nudge_draft: string | null
  card_message_id: number | null
  card_kind: CardKind | null
  reply_card_at: string | null
  owed_reminded_on: string | null
  call_hold_until: string | null
  paused_until: string | null
  passed_at: string | null
  passed_price: number | null
  closed_reason: string | null
  notes: string | null
  source: string
  sending_at?: string | null
}

export type DealPatch = Partial<Omit<TrackedDeal, "id" | "created_at">>

/** A row as GET /api/deal-tracker returns it. */
export interface DealListRow extends TrackedDeal {
  relationship_name: string | null
  /** whole Pacific days since clock_at */
  days: number
}

export interface DealListResponse {
  yourMove: DealListRow[]
  theirMove: DealListRow[]
  paused: DealListRow[]
  recentClosed: DealListRow[]
}

export interface PassedMatch {
  passed_at: string | null
  passed_price: number | null
  contact_name: string
}

// ─── Pacific calendar dates ────────────────────────────────────────────────

const TZ = "America/Los_Angeles"
const DATE_KEY_FMT = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" })

/** The Pacific calendar date (YYYY-MM-DD) of an instant. */
export function pacificDate(at: Date | string | number = new Date()): string {
  const d = at instanceof Date ? at : new Date(at)
  return DATE_KEY_FMT.format(d)
}

/** YYYY-MM-DD + n days. */
export function addDays(dateKey: string, n: number): string {
  const t = Date.parse(`${dateKey.slice(0, 10)}T00:00:00Z`)
  return new Date(t + n * 86_400_000).toISOString().slice(0, 10)
}

/** Whole days from date a to date b (b − a). */
export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b.slice(0, 10)}T00:00:00Z`) - Date.parse(`${a.slice(0, 10)}T00:00:00Z`)) / 86_400_000)
}

function maxDate(a: string | null | undefined, b: string): string {
  return a && a.slice(0, 10) > b ? a.slice(0, 10) : b
}

/** Whole Pacific days between clock_at's date and today ("Day N"). */
export function daysQuiet(clockAt: string, now: Date = new Date()): number {
  return Math.max(0, daysBetween(pacificDate(clockAt), pacificDate(now)))
}

// ─── Clock rules ───────────────────────────────────────────────────────────
// Every function returns a patch; callers add updated_at and write it.

/** He replied (or the deal was created as their move): fresh clock. */
export function enterTheirMove(msgAt: string | Date): DealPatch {
  const at = new Date(msgAt).toISOString()
  return {
    state: "their_move",
    clock_at: at,
    nudge_stage: 0,
    next_nudge_on: addDays(pacificDate(at), 3),
    call_hold_until: null,
    reply_card_at: null,
    paused_until: null,
  }
}

/** They wrote: his move. */
export function enterYourMove(msgAt: string | Date): DealPatch {
  const at = new Date(msgAt).toISOString()
  return {
    state: "your_move",
    clock_at: at,
    nudge_stage: 0,
    next_nudge_on: null,
    call_hold_until: null,
    reply_card_at: null,
    owed_reminded_on: null,
    paused_until: null,
  }
}

export type NudgeStep =
  | { action: "none" }
  | { action: "card"; day: number; last: boolean; patch: DealPatch }
  | { action: "auto_pause"; patch: DealPatch }

type ClockFields = Pick<TrackedDeal, "state" | "clock_at" | "nudge_stage" | "next_nudge_on" | "call_hold_until">

/** Morning batch step for one deal. "card" = post a nudge card (day N, last?) and write the patch. */
export function advanceNudge(deal: ClockFields, now: Date = new Date()): NudgeStep {
  if (deal.state !== "their_move" || !deal.next_nudge_on) return { action: "none" }
  const today = pacificDate(now)
  if (deal.next_nudge_on.slice(0, 10) > today) return { action: "none" }
  if (deal.call_hold_until && deal.call_hold_until.slice(0, 10) > today) return { action: "none" }
  const clockDate = pacificDate(deal.clock_at)
  const day = Math.max(0, daysBetween(clockDate, today))
  switch (deal.nudge_stage) {
    case 0:
      return { action: "card", day, last: false, patch: { nudge_stage: 1, next_nudge_on: maxDate(addDays(clockDate, 7), addDays(today, 4)) } }
    case 1:
      return { action: "card", day, last: false, patch: { nudge_stage: 2, next_nudge_on: maxDate(addDays(clockDate, 14), addDays(today, 7)) } }
    case 2:
      return { action: "card", day, last: true, patch: { nudge_stage: 3, next_nudge_on: addDays(today, 1) } }
    default:
      return { action: "auto_pause", patch: { state: "paused", paused_until: addDays(today, 30) } }
  }
}

/** Paused deal whose paused_until has come: back to their move with a card due today. null = stays paused. */
export function returnFromPause(deal: Pick<TrackedDeal, "state" | "paused_until">, now: Date = new Date()): DealPatch | null {
  if (deal.state !== "paused") return null
  const today = pacificDate(now)
  if (!deal.paused_until || deal.paused_until.slice(0, 10) > today) return null
  return {
    state: "their_move",
    clock_at: now.toISOString(),
    nudge_stage: 0,
    next_nudge_on: today,
    call_hold_until: null,
    reply_card_at: null,
    paused_until: null,
  }
}

/** Pause 30 days. */
export function applyPause(now: Date = new Date()): DealPatch {
  return { state: "paused", paused_until: addDays(pacificDate(now), 30) }
}

/** Pass: gone, price remembered. */
export function applyPass(deal: Pick<TrackedDeal, "my_price" | "ask_price">, now: Date = new Date()): DealPatch {
  return { state: "passed", passed_at: now.toISOString(), passed_price: deal.my_price ?? deal.ask_price ?? null }
}

/** I'll call: no cards for two days; state unchanged. */
export function applyCallHold(deal: Pick<TrackedDeal, "state" | "next_nudge_on">, now: Date = new Date()): DealPatch {
  const hold = addDays(pacificDate(now), 2)
  const patch: DealPatch = { call_hold_until: hold }
  if (deal.state === "their_move") patch.next_nudge_on = maxDate(deal.next_nudge_on, hold)
  return patch
}

/** A message seen in the thread → the state patch (null = ignored: closed deal, or no change of hands). */
export function applyMessage(
  deal: Pick<TrackedDeal, "state">,
  msg: { from: "ryan" | "them"; at: string | Date },
): DealPatch | null {
  if (CLOSED_STATES.includes(deal.state)) return null
  // Them → your move (also ends a pause). Him, any route → their move, fresh clock.
  return msg.from === "them" ? enterYourMove(msg.at) : enterTheirMove(msg.at)
}

// ─── Address key ───────────────────────────────────────────────────────────

/** Normalized street for matching passed deals; null when the address has no street number. */
export function streetKeyFor(address: string | null | undefined): string | null {
  const p = parseFreeAddress(address ?? "")
  if (!p.hasNumber) return null
  const key = normStreetDir(p.street)
  return key || null
}

// ─── Display helpers ───────────────────────────────────────────────────────

export function escHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

/** "Nov 13 2026" for a calendar date (YYYY-MM-DD). */
export function fmtDateKey(dateKey: string): string {
  const [y, m, d] = dateKey.slice(0, 10).split("-").map(Number)
  return `${MONTHS[m - 1]} ${d} ${y}`
}

/** "Nov 13 2026" for an instant, in Pacific time. */
export function fmtDate(at: string | Date): string {
  return fmtDateKey(pacificDate(at))
}

/** "10:45 AM" Pacific. */
export function fmtTime(at: string | Date): string {
  return new Date(at).toLocaleTimeString("en-US", { timeZone: TZ, hour: "numeric", minute: "2-digit" })
}

/** $650k · $1.05M · $1M · $900 */
export function fmtPrice(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(Number(n))) return ""
  const v = Number(n)
  const k = Math.round(v / 1000)
  if (Math.abs(v) >= 1_000_000 || Math.abs(k) >= 1000) {
    const m = Math.round(v / 10_000) / 100
    return `$${String(m)}M`
  }
  if (Math.abs(v) >= 1000) return `$${k}k`
  return `$${Math.round(v)}`
}

/** "(408) 458-5442" */
export function fmtLine(e164: string | null | undefined): string {
  const d = String(e164 ?? "").replace(/\D/g, "").slice(-10)
  return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : String(e164 ?? "your business line")
}

function clip(s: string | null | undefined, n: number): string {
  const t = (s ?? "").replace(/\s+/g, " ").trim()
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t
}

/** "you: $1.05M · ask $1.18M · $650k non-contingent" — "" when nothing is set. */
export function priceLine(deal: Pick<TrackedDeal, "my_price" | "ask_price" | "price_note">): string {
  const parts: string[] = []
  if (deal.my_price != null) parts.push(`you: ${fmtPrice(deal.my_price)}`)
  if (deal.ask_price != null) parts.push(`ask ${fmtPrice(deal.ask_price)}`)
  if (deal.price_note?.trim()) parts.push(deal.price_note.trim())
  return parts.join(" · ")
}

/** Where a nudge goes, in words: "text from your cell" · "email from ryan@…" … */
export function nudgeRouteLabel(deal: Pick<TrackedDeal, "channel" | "mailbox" | "twilio_line">): string {
  switch (deal.channel) {
    case "cell": return "text from your cell"
    case "cell_group": return "group text from your cell"
    case "email": return `email from ${deal.mailbox || "your mailbox"}`
    case "line": return `text from ${fmtLine(deal.twilio_line)}`
  }
}

// ─── Cards ─────────────────────────────────────────────────────────────────

export const CARD_MAX = 3500

export interface NudgeCardOpts {
  /** "Day N"; defaults to daysQuiet(clock_at, now) */
  day?: number
  /** the day-14 card */
  last?: boolean
  /** first card after a pause ran out */
  backFromPause?: boolean
  /** the drafter failed; the draft is the plain fallback */
  fallback?: boolean
  now?: Date
}

type CardDeal = Pick<
  TrackedDeal,
  "address" | "contact_name" | "my_price" | "ask_price" | "price_note" | "last_msg_at" | "last_msg_from" | "last_msg_text"
  | "nudge_draft" | "channel" | "mailbox" | "twilio_line" | "clock_at" | "state"
>

/** Nudge card (Telegram HTML). */
export function nudgeCardText(deal: CardDeal, opts: NudgeCardOpts = {}): string {
  const now = opts.now ?? new Date()
  const day = opts.day ?? daysQuiet(deal.clock_at, now)
  const addr = escHtml(clip(deal.address, 120))
  const who = escHtml(clip(deal.contact_name, 80))
  if (deal.state === "your_move") {
    // His reply to their message, drafted after ✍️ (same card shape, same ✅).
    const lines: string[] = [`💬 <b>${addr}</b> · ${who} — your move`]
    if (deal.last_msg_at) {
      const text = clip(deal.last_msg_text, 600)
      lines.push(escHtml(`${fmtDate(deal.last_msg_at)}${text ? `: "${text}"` : ""}`))
    }
    const price = priceLine(deal)
    if (price) lines.push(escHtml(price))
    lines.push(escHtml(`Your reply (${nudgeRouteLabel(deal)})${opts.fallback ? " — the drafter failed, write it yourself" : ""}:`))
    const fixed = lines.join("\n").length + 60
    const draft = clip(deal.nudge_draft, Math.max(200, CARD_MAX - fixed))
    lines.push(`<i>${escHtml(draft || "(no draft yet — reply to this card with the wording)")}</i>`)
    lines.push("Reply to this card to change the wording.")
    return lines.join("\n")
  }
  const title = opts.backFromPause
    ? `Back from pause — ${addr}`
    : opts.last
      ? `Day ${day}, last card — ${addr}`
      : `Day ${day} — ${addr}`
  const lines: string[] = [`⏰ <b>${title}</b> · ${who}`]
  const price = priceLine(deal)
  lines.push(escHtml(price ? `Their move · ${price}` : "Their move"))
  if (deal.last_msg_at) {
    const from = deal.last_msg_from === "ryan" ? "you" : clip(deal.contact_name, 60) || "them"
    const text = clip(deal.last_msg_text, 200)
    lines.push(escHtml(`Last: ${from}, ${fmtDate(deal.last_msg_at)}${text ? ` — "${text}"` : ""}`))
  }
  lines.push(escHtml(`Nudge (${nudgeRouteLabel(deal)})${opts.fallback ? " — plain fallback, the drafter failed" : ""}:`))
  const fixed = lines.join("\n").length + 60
  const draft = clip(deal.nudge_draft, Math.max(200, CARD_MAX - fixed))
  lines.push(`<i>${escHtml(draft || "(no draft yet — reply to this card with the wording)")}</i>`)
  lines.push("Reply to this card to change the wording.")
  return lines.join("\n")
}

/** Your-move card: their new message. */
export function replyCardText(
  deal: Pick<TrackedDeal, "address" | "contact_name" | "my_price" | "ask_price" | "price_note">,
  msg: { at: string | Date; text: string },
): string {
  const lines = [
    `💬 <b>${escHtml(clip(deal.address, 120))}</b> · ${escHtml(clip(deal.contact_name, 80))} — your move`,
    escHtml(`${fmtDate(msg.at)}, ${fmtTime(msg.at)}: "${clip(msg.text, 900)}"`),
  ]
  const price = priceLine(deal)
  if (price) lines.push(escHtml(price))
  return lines.join("\n")
}

/** Morning reminder: he still owes a reply. */
export function owedCardText(
  deal: Pick<TrackedDeal, "address" | "contact_name" | "clock_at" | "last_msg_at" | "last_msg_text">,
  now: Date = new Date(),
): string {
  const at = deal.last_msg_at ?? deal.clock_at
  const n = Math.max(0, daysBetween(pacificDate(at), pacificDate(now)))
  const ago = n === 0 ? "today" : n === 1 ? "1 day ago" : `${n} days ago`
  const text = clip(deal.last_msg_text, 200)
  return [
    `🔔 <b>You owe a reply — ${escHtml(clip(deal.address, 120))}</b> · ${escHtml(clip(deal.contact_name, 80))}`,
    escHtml(`They wrote ${fmtDate(at)} (${ago})${text ? `: "${text}"` : ""}`),
  ].join("\n")
}

// ─── Buttons ───────────────────────────────────────────────────────────────

export const DEAL_CB_PREFIX = "dt:"
export type DealCbAction = "s" | "p" | "x" | "c" | "r" | "h"

export interface InlineButton {
  text: string
  callback_data: string
}

/** "✍️ Draft a text" / "✍️ Draft an email" — the your-move button that writes his reply for approval. */
export function draftButtonLabel(channel: DealChannel | null | undefined): string {
  return channel === "email" ? "✍️ Draft an email" : "✍️ Draft a text"
}

/**
 * Inline keyboard for a card. Row 1: ✅ Send on a card that shows a draft
 * (nudge, or a your-move card after ✍️), else ✍️ Draft on your-move cards.
 * Row 2: Pause · Pass · 📞 Call.
 */
export function buttonsFor(kind: CardKind, id: string, opts: { withoutCall?: boolean; channel?: DealChannel | null; replyDraft?: boolean } = {}): InlineButton[][] {
  const rows: InlineButton[][] = []
  if (kind === "nudge") rows.push([{ text: opts.replyDraft ? "✅ Send" : "✅ Send nudge", callback_data: `${DEAL_CB_PREFIX}s:${id}` }])
  else rows.push([{ text: draftButtonLabel(opts.channel), callback_data: `${DEAL_CB_PREFIX}r:${id}` }])
  const row2: InlineButton[] = [
    { text: "Pause 30 days", callback_data: `${DEAL_CB_PREFIX}p:${id}` },
    { text: "Pass", callback_data: `${DEAL_CB_PREFIX}x:${id}` },
  ]
  rows.push(row2)
  // Row 3: 📞 Call · ✔️ Handled ("I dealt with it elsewhere": their move, fresh clock, nothing sent).
  const row3: InlineButton[] = []
  if (!opts.withoutCall) row3.push({ text: "📞 Call", callback_data: `${DEAL_CB_PREFIX}c:${id}` })
  row3.push({ text: "✔️ Handled", callback_data: `${DEAL_CB_PREFIX}h:${id}` })
  rows.push(row3)
  return rows
}

/** "dt:s:<uuid>" → { action, id }; null for anything else. */
export function parseDealCallback(data: string | null | undefined): { action: DealCbAction; id: string } | null {
  const m = /^dt:([spxcrh]):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(data ?? "")
  return m ? { action: m[1] as DealCbAction, id: m[2].toLowerCase() } : null
}

/** The one line appended to a card after a tap. */
export function tapResultLine(
  r:
    | { kind: "sent"; how: string; at: Date; nowTheirMove?: boolean }
    | { kind: "paused"; until: string }
    | { kind: "passed" }
    | { kind: "handled" }
    | { kind: "calling"; until: string },
): string {
  switch (r.kind) {
    case "sent": return `✅ Sent as ${r.how} · ${fmtTime(r.at)}${r.nowTheirMove ? " · now their move" : ""}`
    case "paused": return `⏸ Paused to ${fmtDateKey(r.until)}`
    case "passed": return "🚫 Passed"
    case "handled": return "✔️ Handled — their move now, the 3-day clock starts today"
    case "calling": return `📞 You're calling — back on the list ${fmtDateKey(r.until)} if nothing moves`
  }
}

/** Read the original nudge card's header back (for an in-place redraw). */
export function parseNudgeHeader(text: string | null | undefined): { day?: number; last: boolean; backFromPause: boolean } {
  const t = text ?? ""
  const m = /Day (\d+)/.exec(t.split("\n")[0] ?? "")
  return { day: m ? Number(m[1]) : undefined, last: /last card/i.test(t.split("\n")[0] ?? ""), backFromPause: /^⏰\s*Back from pause/.test(t) }
}
