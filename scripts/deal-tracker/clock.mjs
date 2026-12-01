// Deal tracker — the clock rules (briefs/BRIEF_deal-tracker-build_2026-11-30.md,
// "Clock rules"). Pure functions only: every one returns a patch for a
// tracked_deals row and never touches the database. The TypeScript side
// (lib/dealTracker.ts) implements the same rules; keep the two identical.
//
// "today" is always the Pacific calendar date as "YYYY-MM-DD".

const PT = "America/Los_Angeles"

/** ISO timestamp (or Date) → "YYYY-MM-DD" on the Pacific clock. */
export function pacificDate(at = new Date()) {
  const d = at instanceof Date ? at : new Date(at)
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: PT, year: "numeric", month: "2-digit", day: "2-digit" })
      .formatToParts(d)
      .map((x) => [x.type, x.value]),
  )
  return `${p.year}-${p.month}-${p.day}`
}

/** Pacific hour 0–23. */
export function pacificHour(at = new Date()) {
  const d = at instanceof Date ? at : new Date(at)
  const h = new Intl.DateTimeFormat("en-US", { timeZone: PT, hour: "2-digit", hour12: false }).format(d)
  return Number(h) % 24
}

const dayNum = (ymd) => {
  const [y, m, d] = String(ymd).slice(0, 10).split("-").map(Number)
  return Date.UTC(y, m - 1, d) / 86_400_000
}

/** "YYYY-MM-DD" + n days → "YYYY-MM-DD". */
export function addDays(ymd, n) {
  return new Date((dayNum(ymd) + n) * 86_400_000).toISOString().slice(0, 10)
}

/** Whole calendar days from a to b (b − a). */
export function daysBetween(a, b) {
  return Math.round(dayNum(b) - dayNum(a))
}

export const maxDate = (a, b) => (!a ? b : !b ? a : a > b ? a : b)

/** Whole Pacific days between the deal's clock and today ("Day 65"). */
export function daysQuiet(clockAt, today) {
  return daysBetween(pacificDate(clockAt), today)
}

/** Quiet hours 21:00–07:00 Pacific: reply cards wait for the morning batch. */
export function isQuietHours(now = new Date()) {
  const h = pacificHour(now)
  return h >= 21 || h < 7
}

/** The morning batch runs on the first pass at or after 08:00 Pacific, once per Pacific day. */
export function batchDue(now, lastBatchOn) {
  return pacificHour(now) >= 8 && lastBatchOn !== pacificDate(now)
}

// ------------------------------------------------------------------ state entries

/** He wrote (or the deal was created that way) → their move, fresh clock. */
export function enterTheirMove(atIso) {
  return {
    state: "their_move",
    clock_at: atIso,
    nudge_stage: 0,
    next_nudge_on: addDays(pacificDate(atIso), 3),
    call_hold_until: null,
    reply_card_at: null,
    paused_until: null,
  }
}

/** They wrote → your move. A pause ends. */
export function enterYourMove(atIso) {
  return {
    state: "your_move",
    clock_at: atIso,
    nudge_stage: 0,
    next_nudge_on: null,
    call_hold_until: null,
    reply_card_at: null,
    owed_reminded_on: null,
    paused_until: null,
  }
}

/** A paused deal whose date has come: back to their move, nudge card in this same batch. */
export function unpausePatch(nowIso, today) {
  return { ...enterTheirMove(nowIso), next_nudge_on: today }
}

/** "I'll call" holds every card until today + 2 (state unchanged). */
export function callHoldOk(deal, today) {
  return !deal.call_hold_until || deal.call_hold_until <= today
}

/**
 * The morning step for a deal in their_move. Returns null when nothing is due,
 * else one of:
 *   { action: "card", day, last, patch }   post a nudge card, then apply patch
 *   { action: "auto_pause", patch }        the last card went unanswered
 */
export function advanceNudge(deal, today) {
  if (deal.state !== "their_move") return null
  if (!deal.next_nudge_on || deal.next_nudge_on > today) return null
  if (!callHoldOk(deal, today)) return null
  const clockDate = pacificDate(deal.clock_at)
  const day = daysBetween(clockDate, today)
  const stage = Number(deal.nudge_stage || 0)
  if (stage === 0) return { action: "card", day, last: false, patch: { nudge_stage: 1, next_nudge_on: maxDate(addDays(clockDate, 7), addDays(today, 4)) } }
  if (stage === 1) return { action: "card", day, last: false, patch: { nudge_stage: 2, next_nudge_on: maxDate(addDays(clockDate, 14), addDays(today, 7)) } }
  if (stage === 2) return { action: "card", day, last: true, patch: { nudge_stage: 3, next_nudge_on: addDays(today, 1) } }
  return { action: "auto_pause", patch: { state: "paused", paused_until: addDays(today, 30) } }
}

/** Owed reminder due: your move, their message from before today, not yet reminded today, not on hold,
 *  and the reply card for it was posted on an earlier morning (not in this same batch). */
export function owedDue(deal, today) {
  if (deal.state !== "your_move") return false
  // No card when they write (Ryan 2026-11-30: he already got the text, a card
  // is a double alert). The only reminder is the next morning's, and only if
  // their message is from an earlier day and still unanswered.
  if (pacificDate(deal.clock_at) >= today) return false
  if (deal.owed_reminded_on && deal.owed_reminded_on >= today) return false
  return callHoldOk(deal, today)
}

// ------------------------------------------------------------------ messages

// The feed uses curly quotes and may cut the quoted text off: match the verb + an opening quote.
const TAPBACK_RE = /^(Liked|Loved|Disliked|Laughed at|Emphasized|Questioned|Reacted\s.+?\sto)\s+[“"]/

/** Blank texts and tapback rows ("Liked “…”") never move a deal. */
export function isNoise(text) {
  const t = String(text ?? "").trim()
  if (!t) return true
  if (/^￼+$/.test(t)) return true // attachment placeholder only
  return TAPBACK_RE.test(t)
}

/** Words and phrases that only acknowledge (lowercase, no punctuation). */
export const ACK_WORDS = [
  "ok", "okay", "k", "kk", "will do", "got it", "sounds good", "thanks", "thank you", "thx", "ty", "perfect", "great", "cool",
  "yes", "yep", "yup", "sure", "no problem", "np", "you too", "talk soon", "appreciate it", "much appreciated", "awesome", "nice", "noted",
  "roger", "will let you know", "you bet", "for sure", "of course", "thanks again", "all good", "good", "alright", "all right",
]
const ACK_RE = new RegExp(`^(?:(?:${[...ACK_WORDS].sort((a, b) => b.length - a.length).map((w) => w.replace(/\s+/g, "\\s+")).join("|")})\\s*)+$`)

/**
 * A short acknowledgement from them ("Will do.", "Thank you 🙏", "👍") — not a real reply.
 * ≤ 4 words after stripping emoji/punctuation, no digit, no "?", only ACK_WORDS. A bare "No" is an answer.
 */
export function isAck(text) {
  const t = String(text ?? "").trim()
  if (!t || /\d/.test(t) || t.includes("?")) return false
  const words = t.toLowerCase().replace(/[’']/g, "").replace(/[^\p{L}\s]/gu, " ").replace(/\s+/g, " ").trim()
  if (!words) return true // emoji / punctuation only (👍, 🙏)
  if (words.split(" ").length > 4) return false
  return ACK_RE.test(words)
}

/**
 * Apply thread messages (oldest first) to a deal. `messages` = [{at, from:"ryan"|"them", text}].
 * Returns { patch, events } — patch merges into the row, events are
 * [{kind:"inbound"|"outbound", detail}]. Messages at or before watch_through
 * are skipped; watch_through advances to the newest message seen.
 */
export function applyMessages(deal, messages) {
  const cur = { ...deal }
  const patch = {}
  const events = []
  // Postgres returns "+00:00" offsets, the feeds return "Z": compare as instants, store ISO.
  const wt = cur.watch_through ? Date.parse(cur.watch_through) : -Infinity
  const fresh = messages
    .filter((m) => m && m.at && Number.isFinite(Date.parse(m.at)) && Date.parse(m.at) > wt)
    .map((m) => ({ ...m, at: new Date(m.at).toISOString() }))
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
  if (!fresh.length) return { patch, events }
  const set = (p) => {
    Object.assign(cur, p)
    Object.assign(patch, p)
  }
  for (const m of fresh) {
    if (isNoise(m.text)) continue
    if (["passed", "dead", "contract"].includes(cur.state)) continue
    const text = String(m.text).trim()
    if (m.from === "them" && isAck(text)) {
      // Acknowledgement: recorded, but the deal stays where it is and no card posts.
      events.push({ kind: "inbound", detail: { at: m.at, text: text.slice(0, 500), source: m.source ?? null, ack: true } })
    } else if (m.from === "them") {
      if (cur.state === "your_move") {
        // Still their message waiting on him: keep the original clock, show the new one on a fresh card.
        set({ reply_card_at: null, owed_reminded_on: null })
      } else {
        set(enterYourMove(m.at))
      }
      events.push({ kind: "inbound", detail: { at: m.at, text: text.slice(0, 500), source: m.source ?? null } })
    } else {
      set(enterTheirMove(m.at))
      events.push({ kind: "outbound", detail: { at: m.at, text: text.slice(0, 500), source: m.source ?? null } })
    }
    set({ last_msg_at: m.at, last_msg_from: m.from === "them" ? "them" : "ryan", last_msg_text: text.slice(0, 500) })
  }
  const newest = fresh[fresh.length - 1].at
  set({ watch_through: newest })
  return { patch, events }
}
