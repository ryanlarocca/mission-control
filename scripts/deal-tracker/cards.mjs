// Deal tracker — Telegram card text and buttons (briefs/BRIEF_deal-tracker-build_2026-11-30.md,
// "Telegram"). Pure. HTML parse mode; every value is escaped. Dates always show the year.
import { daysBetween, pacificDate } from "./clock.mjs"

const PT = "America/Los_Angeles"
export const CARD_MAX = 3500
export const AGENTS_LINE = "+16509104007"

export function esc(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
}

/** 1050000 → "$1.05M", 650000 → "$650k", 652500 → "$652.5k", 900 → "$900". */
export function money(n) {
  const v = Number(n)
  if (n === null || n === undefined || n === "" || !Number.isFinite(v)) return null
  const trim = (x) => String(Number(x.toFixed(2)))
  if (Math.abs(v) >= 1_000_000) return `$${trim(v / 1_000_000)}M`
  if (Math.abs(v) >= 1_000) return `$${trim(v / 1_000)}k`
  return `$${trim(v)}`
}

/** "Nov 13 2026" on the Pacific clock. */
export function dateLabel(at) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: PT, month: "short", day: "numeric", year: "numeric" })
      .formatToParts(new Date(at))
      .map((x) => [x.type, x.value]),
  )
  return `${p.month} ${p.day} ${p.year}`
}

/** "Nov 30 2026, 10:45 AM" on the Pacific clock. */
export function dateTimeLabel(at) {
  const time = new Intl.DateTimeFormat("en-US", { timeZone: PT, hour: "numeric", minute: "2-digit", hour12: true }).format(new Date(at))
  return `${dateLabel(at)}, ${time}`
}

/** "+16509104007" → "(650) 910-4007". */
export function displayPhone(e164) {
  const d = String(e164 || "").replace(/\D/g, "").slice(-10)
  return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : String(e164 || "")
}

const clip = (s, n) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim()
  return t.length > n ? t.slice(0, n - 1) + "…" : t
}

/** "you: $1.05M · ask $1.18M · $650k non-contingent" (nulls omitted). */
export function priceLine(deal) {
  const parts = []
  const mine = money(deal.my_price)
  const ask = money(deal.ask_price)
  if (mine) parts.push(`you: ${mine}`)
  if (ask) parts.push(`ask ${ask}`)
  if (deal.price_note) parts.push(esc(clip(deal.price_note, 120)))
  return parts.join(" · ")
}

/** Where a nudge goes, as the card says it. */
export function nudgeRoute(deal) {
  switch (deal.channel) {
    case "cell_group": return "group text from your cell"
    case "email": return `email from ${esc(deal.mailbox || "your inbox")}`
    case "line": return `text from ${esc(displayPhone(deal.twilio_line))}`
    default: return "text from your cell"
  }
}

/** Keep the whole card under the cap by shortening the raw body (escaped after, so no entity is cut). */
function fitCard(head, tail, rawBody, budget = CARD_MAX - 1) {
  const room = budget - head.length - tail.length
  let raw = String(rawBody ?? "")
  let body = esc(raw)
  while (body.length > room && raw.length) {
    raw = raw.slice(0, Math.max(0, raw.length - Math.max(1, body.length - room) - 1))
    body = esc(raw) + "…"
  }
  return head + body + tail
}

/**
 * Nudge card. opts: { today, last, backFromPause, fallback }.
 *   ⏰ <b>Day 7 — 12 Oak St</b> · Pat Agent
 */
export function nudgeCardText(deal, { today, last = false, backFromPause = false, fallback = false } = {}) {
  const day = daysBetween(pacificDate(deal.clock_at), today)
  const title = backFromPause ? "Back from pause" : last ? `Day ${day}, last card` : `Day ${day}`
  const lines = [`⏰ <b>${title} — ${esc(deal.address)}</b> · ${esc(deal.contact_name)}`]
  const prices = priceLine(deal)
  lines.push(prices ? `Their move · ${prices}` : "Their move")
  if (deal.last_msg_at) {
    const who = deal.last_msg_from === "them" ? "them" : "you"
    lines.push(`Last: ${who}, ${dateLabel(deal.last_msg_at)}${deal.last_msg_text ? ` — "${esc(clip(deal.last_msg_text, 200))}"` : ""}`)
  }
  lines.push(fallback ? `Nudge (${nudgeRoute(deal)}) — fallback wording, the draft call failed:` : `Nudge (${nudgeRoute(deal)}):`)
  const head = lines.join("\n") + "\n<i>"
  const tail = "</i>\nReply to this card to change the wording."
  return fitCard(head, tail, deal.nudge_draft || "")
}

/** Reply card — their message, right away (or held to the morning batch). */
export function replyCardText(deal) {
  const head = `💬 <b>${esc(deal.address)}</b> · ${esc(deal.contact_name)} — your move\n`
  const at = deal.last_msg_at || deal.clock_at
  const prices = priceLine(deal)
  const tail = prices ? `\n${prices}` : ""
  return fitCard(head, tail, `${dateTimeLabel(at)}: "${clip(deal.last_msg_text, 900)}"`)
}

/** Owed reminder — morning batch, every morning until he answers / passes / pauses. */
export function owedCardText(deal, today) {
  const at = deal.clock_at
  const n = daysBetween(pacificDate(at), today)
  const ago = n === 1 ? "1 day ago" : `${n} days ago`
  const text = deal.last_msg_from === "them" ? deal.last_msg_text : ""
  return (
    `🔔 <b>You owe a reply — ${esc(deal.address)}</b> · ${esc(deal.contact_name)}\n` +
    `They wrote ${dateLabel(at)} (${ago})${text ? `: "${esc(clip(text, 200))}"` : ""}`
  )
}

/** Header line before the morning cards; null when there is nothing. */
export function batchHeader({ owe = 0, nudges = 0, paused = 0 }) {
  const parts = []
  if (owe) parts.push(`${owe} you owe`)
  if (nudges) parts.push(`${nudges} nudge${nudges === 1 ? "" : "s"} ready`)
  if (paused) parts.push(`${paused} paused`)
  return parts.length ? `Deals this morning: ${parts.join(" · ")}` : null
}

/** Buttons in tgSend's {text,data} row format. Row 1 (✅ Send nudge) on nudge cards only. */
export function buttonsFor(kind, id, channel = null) {
  const row2 = [
    { text: "Pause 30 days", data: `dt:p:${id}` },
    { text: "Pass", data: `dt:x:${id}` },
  ]
  const row3 = [
    { text: "📞 Call", data: `dt:c:${id}` },
    { text: "✔️ Handled", data: `dt:h:${id}` },
  ]
  // Your-move cards: ✍️ writes his reply onto the card for approval (lib/dealTrackerTelegram, dt:r).
  const row1 = kind === "nudge" ? { text: "✅ Send nudge", data: `dt:s:${id}` } : { text: channel === "email" ? "✍️ Draft an email" : "✍️ Draft a text", data: `dt:r:${id}` }
  return [[row1], row2, row3]
}

/** telegram_alert_subjects.line for a deal (lib/alertSubject.ts AlertLine). */
export function alertLineFor(deal, ownMailbox) {
  if (deal.channel === "line") return deal.twilio_line === AGENTS_LINE ? "agents" : "office"
  if (deal.channel === "email") return !deal.mailbox || deal.mailbox.toLowerCase() === String(ownMailbox || "").toLowerCase() ? "email" : "campaign"
  // cell / cell_group: AlertLine has no "personal cell" value; "office" is what an unknown line reads as.
  return "office"
}

/** The telegram_alert_subjects row (same columns lib/alertSubject.ts writes), or null without a card. */
export function alertSubjectRow(messageId, deal, ownMailbox) {
  if (typeof messageId !== "number" || !deal.relationship_id) return null
  // Personal-cell threads get NO alert subject: a typed reply to the card would
  // otherwise be sent to this person from the office line. He answers those
  // from his own phone.
  if (deal.channel === "cell" || deal.channel === "cell_group") return null
  return {
    message_id: messageId,
    kind: "relationship",
    relationship_id: deal.relationship_id,
    phone: deal.contact_phone ?? null,
    line: alertLineFor(deal, ownMailbox),
    lead_id: null,
    email: null,
  }
}
