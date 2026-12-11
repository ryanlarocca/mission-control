// Warm text round (agent funnel phase 5, 2026-12-06) — the pure rules.
//
// Agents on ladder C with no email get one text about every 4 months, drafted
// from their real history, approved on the Relationships tab's Text round
// screen, released once, and sent spread out by the campaign engine on the
// Mac mini. Two rounds in a row with no answer → let go (ladder E).
//
// Everything here is pure (no I/O) so the screen can import it too; the
// database work is in lib/warmTextsRun.ts.
import { normalizeCategory } from "@/lib/crms"

export type WarmStatus = "draft" | "approved" | "skipped" | "scheduled" | "sent" | "failed"
export type WarmRoute = "cell" | "card_line"

/** Days between warm texts. */
export const WARM_TEXT_INTERVAL_DAYS = 120
/** A warm text counts as unanswered only once it is this old. */
export const SHORT_ROPE_WAIT_DAYS = 21
/** At most this many sends a day from each number. */
export const PER_DAY_PER_ROUTE = 3
/** Send window, minutes after midnight Pacific: 9:30 AM to 4:30 PM. */
export const SEND_WINDOW = { start: 9 * 60 + 30, end: 16 * 60 + 30 }
/** The first send is at least this many minutes after Release. */
export const RELEASE_LEAD_MINUTES = 20

export const ROUTE_LABEL: Record<WarmRoute, string> = {
  cell: "from your cell",
  card_line: "from the business-card line",
}

const DAY_MS = 86_400_000
const TZ = "America/Los_Angeles"

// ─── Who is in the pool ─────────────────────────────────────────────────────
export interface PoolCard {
  id: string
  name: string | null
  category: string | null
  ladder: string | null
  status: string | null
  phone: string | null
  email: string | null
  use_card_line?: boolean | null
  last_contacted_at: string | null
}

/** A US number we can text: 10 digits (a leading 1 is fine). */
export function isTextablePhone(phone: string | null | undefined): boolean {
  let d = String(phone ?? "").replace(/\D/g, "")
  if (d.length === 11 && d.startsWith("1")) d = d.slice(1)
  return d.length === 10 && !/^[01]/.test(d)
}

/** Card types in the warm text round: agents, and investors since 2026-12-10. */
export const WARM_TEXT_CATEGORIES: readonly string[] = ["Agent", "Investor"]

/**
 * Agent or investor, ladder C, active, a textable phone, and no email we can
 * use: none on the card, or one that bounced / failed the address check
 * (Ryan 2026-12-10: a bad email means "text them instead"). `deadEmails` holds
 * those addresses, lowercased.
 */
export function inWarmTextPool(card: PoolCard, deadEmails?: ReadonlySet<string>): boolean {
  if (!WARM_TEXT_CATEGORIES.includes(normalizeCategory(card.category ?? ""))) return false
  if (card.ladder !== "C") return false
  if ((card.status ?? "active") !== "active") return false
  if (!isTextablePhone(card.phone)) return false
  const email = String(card.email ?? "").trim().toLowerCase()
  return !email || !!deadEmails?.has(email)
}

// ─── Who is due ─────────────────────────────────────────────────────────────
/** A warm text row as the rules need it. */
export interface WarmTextLite {
  status: string
  sent_at: string | null
  /** relationship_touches.replied_at of the text's touch. */
  replied_at?: string | null
}

function ms(iso: string | null | undefined): number | null {
  if (!iso) return null
  const t = Date.parse(iso)
  return Number.isFinite(t) ? t : null
}

/** When the last warm text went out, or null. */
export function lastWarmTextSentAt(texts: readonly WarmTextLite[]): string | null {
  let best: number | null = null
  let out: string | null = null
  for (const t of texts) {
    const at = t.status === "sent" ? ms(t.sent_at) : null
    if (at !== null && (best === null || at > best)) { best = at; out = t.sent_at }
  }
  return out
}

/**
 * When the card is next due. First round (2026-12-06): someone who has never
 * had a warm text is due now, whatever their last contact date (null). After
 * a warm text has gone out: 120 days after the later of that text and the
 * last contact.
 */
export function warmTextDueAt(card: Pick<PoolCard, "last_contacted_at">, texts: readonly WarmTextLite[]): Date | null {
  const b = ms(lastWarmTextSentAt(texts))
  if (b === null) return null
  const a = ms(card.last_contacted_at)
  const last = a === null ? b : Math.max(a, b)
  return new Date(last + WARM_TEXT_INTERVAL_DAYS * DAY_MS)
}

export function isWarmTextDue(card: Pick<PoolCard, "last_contacted_at">, texts: readonly WarmTextLite[], now: Date): boolean {
  const due = warmTextDueAt(card, texts)
  return due === null || due.getTime() <= now.getTime()
}

// ─── Pacific dates ──────────────────────────────────────────────────────────
interface PtParts { y: number; m: number; d: number; minute: number }
export function ptParts(at: Date): PtParts {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(at)
  const g = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0)
  return { y: g("year"), m: g("month"), d: g("day"), minute: (g("hour") % 24) * 60 + g("minute") }
}

/** "2027-02-03" — the Pacific calendar day. */
export function ptDay(at: Date): string {
  const p = ptParts(at)
  return `${p.y}-${String(p.m).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`
}

/** The round a date belongs to: its Pacific month, "2027-02". */
export function roundKey(at: Date): string {
  return ptDay(at).slice(0, 7)
}

/** How far back an unfinished round still holds the screen. */
export const OPEN_ROUND_MAX_AGE_DAYS = 62

/**
 * The round the screen and the engine work on. Normally this month's. A round
 * released with a later start date (December's round going out in January)
 * stays the working round while it still has texts approved, scheduled or
 * held for him, so they stay on the screen and nobody in it is drafted twice.
 * `openRounds` = rounds that still have approved / scheduled / did-not-send rows.
 */
export function activeRound(now: Date, openRounds: readonly string[]): string {
  const current = roundKey(now)
  const oldest = roundKey(new Date(now.getTime() - OPEN_ROUND_MAX_AGE_DAYS * DAY_MS))
  const open = openRounds.filter((r) => /^\d{4}-\d{2}$/.test(r) && r <= current && r >= oldest).sort()
  return open.length ? open[open.length - 1] : current
}

/** A Pacific wall-clock time (minutes after midnight on y-m-d) as a real instant. */
export function ptWallToUtc(y: number, m: number, d: number, minuteOfDay: number): Date {
  const naive = Date.UTC(y, m - 1, d, 0, minuteOfDay)
  const offsetAt = (t: number) => {
    const p = ptParts(new Date(t))
    return Date.UTC(p.y, p.m - 1, p.d, 0, p.minute) - Math.floor(t / 60_000) * 60_000
  }
  let t = naive - offsetAt(naive)
  t = naive - offsetAt(t)
  return new Date(t)
}

// ─── When a released round starts sending ───────────────────────────────────
/** The first round was approved in December 2026 to start going out on this day (Ryan, 2026-12-06). */
export const FIRST_ROUND_START = "2027-01-05"

/** A real calendar day written "2027-01-05". */
export function isDayString(s: unknown): s is string {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false
  const [y, m, d] = s.split("-").map(Number)
  const t = new Date(Date.UTC(y, m - 1, d))
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d
}

/** The day the Release date field starts on: the first-round date until it has passed, then today. */
export function defaultStartDay(now: Date): string {
  const today = ptDay(now)
  return FIRST_ROUND_START > today ? FIRST_ROUND_START : today
}

/** The opening of the send window (9:30 AM Pacific) on a "2027-01-05" day. */
export function startOfSendDay(day: string): Date {
  const [y, m, d] = day.split("-").map(Number)
  return ptWallToUtc(y, m, d, SEND_WINDOW.start)
}

/** "Feb 3, 2027" (Pacific). */
export function formatPtDate(at: Date | string): string {
  const d = typeof at === "string" ? new Date(at) : at
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: TZ })
}

/** "Wed Feb 3, 2027, 10:47 AM" (Pacific). */
export function formatPtDateTime(at: Date | string): string {
  const d = typeof at === "string" ? new Date(at) : at
  return d.toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", timeZone: TZ })
}

// ─── Which number it goes from ──────────────────────────────────────────────
export interface RouteInput {
  useCardLine?: boolean | null
  /** The merged text thread, oldest first; `via` set = a business-line text. */
  thread: readonly { at: string; via?: string }[]
  /** Texts he sent from his cell that the touch log knows about (backs up the thread when the Mac mini can't be read). */
  cellTouches?: number
}

/**
 * The number their history is on: the business-card line when the card has
 * Card # on or the latest text was on a business line; his cell when there is
 * cell history; no history at all → the business-card line, never his cell.
 */
export function chooseRoute(input: RouteInput): WarmRoute {
  if (input.useCardLine) return "card_line"
  const latest = [...input.thread].sort((a, b) => a.at.localeCompare(b.at)).at(-1)
  if (latest) return latest.via ? "card_line" : "cell"
  return (input.cellTouches ?? 0) > 0 ? "cell" : "card_line"
}

// ─── Short rope ─────────────────────────────────────────────────────────────
/** A warm text has an answer when its touch has replied_at or anything came in after it. */
export function wasAnswered(text: WarmTextLite, inboundAts: readonly string[]): boolean {
  if (text.replied_at) return true
  const sent = ms(text.sent_at)
  if (sent === null) return false
  return inboundAts.some((a) => { const t = ms(a); return t !== null && t > sent })
}

/** Let go: the last two warm texts were both sent at least 21 days ago and neither got an answer. */
export function shouldLetGo(texts: readonly WarmTextLite[], inboundAts: readonly string[], now: Date): boolean {
  const sent = texts
    .filter((t) => t.status === "sent" && ms(t.sent_at) !== null)
    .sort((a, b) => (ms(b.sent_at) ?? 0) - (ms(a.sent_at) ?? 0))
  if (sent.length < 2) return false
  return sent.slice(0, 2).every((t) => now.getTime() - (ms(t.sent_at) ?? 0) >= SHORT_ROPE_WAIT_DAYS * DAY_MS && !wasAnswered(t, inboundAts))
}

export function letGoMessage(names: readonly string[]): string | null {
  const clean = names.map((n) => n.trim()).filter(Boolean)
  if (!clean.length) return null
  return `Let go after two unanswered texts: ${clean.join(", ")}. They are on ladder E now (no more texts).`
}

// ─── Spreading the sends ────────────────────────────────────────────────────
export interface ToSchedule { id: string; route: WarmRoute }
export interface Scheduled extends ToSchedule { sendAt: string }

/** A minute that is not on a 5-minute mark (no 10:00, 10:15, 10:30 …). */
function unevenMinute(minute: number, lo: number, hi: number, rand: () => number): number {
  let m = Math.min(Math.max(minute, lo), hi - 1)
  if (m % 5 === 0) m += 1 + Math.floor(rand() * 3)
  if (m >= hi) m = hi - 1
  if (m % 5 === 0) m -= 1
  return m
}

/**
 * Give each approved text a send time: at most 3 a day per number (weekends
 * too), between 9:30 AM and 4:30 PM Pacific, at uneven minutes spread across
 * the day, the first no sooner than 20 minutes after `releaseAt` and never
 * before `notBefore` (the "start sending on" day). `taken` = texts already
 * scheduled (they count against each day's 3). Order within a number is kept.
 */
export function spreadSends(
  items: readonly ToSchedule[],
  releaseAt: Date,
  opts: { taken?: readonly { route: WarmRoute; sendAt: string }[]; rand?: () => number; notBefore?: Date | null } = {},
): Scheduled[] {
  const rand = opts.rand ?? Math.random
  const queues: Record<WarmRoute, ToSchedule[]> = {
    cell: items.filter((i) => i.route === "cell"),
    card_line: items.filter((i) => i.route === "card_line"),
  }
  const takenByDay = new Map<string, number>() // `${day}|${route}` → count
  for (const t of opts.taken ?? []) {
    const k = `${ptDay(new Date(t.sendAt))}|${t.route}`
    takenByDay.set(k, (takenByDay.get(k) ?? 0) + 1)
  }
  const lead = releaseAt.getTime() + RELEASE_LEAD_MINUTES * 60_000
  const earliest = new Date(Math.max(lead, opts.notBefore ? opts.notBefore.getTime() : lead))
  const first = ptParts(earliest)
  const out: Scheduled[] = []
  // Walk Pacific calendar days from the release day (noon UTC of that date keeps the arithmetic off DST edges).
  const base = Date.UTC(first.y, first.m - 1, first.d, 12)
  for (let i = 0; i < 1000 && (queues.cell.length || queues.card_line.length); i++) {
    const day = new Date(base + i * DAY_MS)
    const y = day.getUTCFullYear(), m = day.getUTCMonth() + 1, d = day.getUTCDate()
    const dayKey = `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`
    const lo = i === 0 ? Math.max(SEND_WINDOW.start, first.minute + (earliest.getTime() % 60_000 > 0 ? 1 : 0)) : SEND_WINDOW.start
    const hi = SEND_WINDOW.end
    if (hi - lo < 60) continue // too little of the window left today → start tomorrow
    const picks: ToSchedule[] = []
    const take: Record<WarmRoute, ToSchedule[]> = { cell: [], card_line: [] }
    for (const route of ["cell", "card_line"] as const) {
      const room = Math.max(0, PER_DAY_PER_ROUTE - (takenByDay.get(`${dayKey}|${route}`) ?? 0))
      take[route] = queues[route].splice(0, room)
    }
    // Interleave the two numbers through the day.
    for (let k = 0; k < PER_DAY_PER_ROUTE; k++) {
      if (take.cell[k]) picks.push(take.cell[k])
      if (take.card_line[k]) picks.push(take.card_line[k])
    }
    if (!picks.length) continue
    const seg = (hi - lo) / picks.length
    picks.forEach((p, k) => {
      const segLo = Math.ceil(lo + k * seg)
      const segHi = Math.floor(lo + (k + 1) * seg)
      const raw = segLo + Math.floor(rand() * Math.max(1, segHi - segLo))
      const minute = unevenMinute(raw, segLo, Math.max(segLo + 1, segHi), rand)
      out.push({ ...p, sendAt: ptWallToUtc(y, m, d, minute).toISOString() })
    })
  }
  return out
}

/** How many different Pacific days a schedule covers. */
export function scheduleDays(schedule: readonly { sendAt: string }[]): number {
  return new Set(schedule.map((s) => ptDay(new Date(s.sendAt)))).size
}

// ─── Draft checks ───────────────────────────────────────────────────────────
const PHONE_RE = /(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}/
const LINK_RE = /\bhttps?:\/\/|\bwww\./i

/** The model must never write a phone number (or a link) into a text. */
export function breaksDraftRules(text: string): string | null {
  if (PHONE_RE.test(text)) return "it had a phone number in it"
  if (LINK_RE.test(text)) return "it had a link in it"
  return null
}

function words(s: string): string[] {
  return s.toLowerCase().replace(/[^a-z0-9' ]+/g, " ").split(/\s+/).filter(Boolean)
}
function trigrams(s: string): Set<string> {
  const w = words(s)
  const out = new Set<string>()
  for (let i = 0; i + 2 < w.length; i++) out.add(`${w[i]} ${w[i + 1]} ${w[i + 2]}`)
  return out
}

/** The draft reads too close to something he already sent them (shared 3-word runs over half of the shorter text). */
export function repeatsEarlier(draft: string, earlier: readonly string[]): boolean {
  const a = trigrams(draft)
  if (a.size === 0) return false
  for (const e of earlier) {
    const b = trigrams(e)
    if (b.size === 0) continue
    let shared = 0
    a.forEach((t) => { if (b.has(t)) shared++ })
    if (shared / Math.min(a.size, b.size) > 0.5) return true
  }
  return false
}

/** How a text opens: its first sentence with the name taken out ("Hey Bob, how's everything going?" → "how's everything going?"). */
export function openingOf(text: string): string {
  const first = text.replace(/\s+/g, " ").trim().split(/(?<=[.?!])\s/)[0] ?? ""
  return first.replace(/^(hey|hi|hello)\s+[^,]{1,30},\s*/i, "").slice(0, 120)
}

/** The extra instructions the warm text round adds to the normal drafting prompt. */
export function warmTextPrompt(input: { earlierTexts: readonly string[]; note?: string | null; roundOpenings?: readonly string[] }): string {
  const lines = [
    "WARM TEXT: this is the one text he sends this person every few months to stay in touch. Write it from what the history and notes actually say about this person. Keep it short and natural, like a text he would type himself.",
    "Do NOT write any phone number or link.",
    "Do NOT state news about his own projects or deals unless the notes or the recent history say it. Do NOT answer an old question as if it was just asked.",
  ]
  const openings = (input.roundOpenings ?? []).map((t) => t.replace(/\s+/g, " ").trim()).filter(Boolean).slice(-12)
  if (openings.length) {
    lines.push(
      "Other people are getting a text in this same round. Their texts open like this. Yours must open differently (a different first sentence, not the same stock greeting question):",
      ...openings.map((t) => `- "${t}"`),
    )
  }
  const earlier = input.earlierTexts.map((t) => t.replace(/\s+/g, " ").trim()).filter(Boolean).slice(-5)
  if (earlier.length) {
    lines.push(
      "He has already sent them these texts. Do NOT repeat them, reuse their opening, or reuse their wording. Write something clearly different:",
      ...earlier.map((t) => `- "${t.slice(0, 300)}"`),
    )
  }
  const note = String(input.note ?? "").trim()
  if (note) lines.push(`HIS NOTE for this text (follow it over everything above except the no-phone-number rule): ${note.slice(0, 500)}`)
  return lines.join("\n")
}

// ─── In touch since it was released ─────────────────────────────────────────
/**
 * The latest contact with the person after `sinceIso` (when the text was
 * released), or null. A text written weeks ago must not go out on top of a
 * fresh conversation. `contactAts` = touch-log times, the card's last contact
 * and thread message times, whatever the caller can see.
 */
export function contactSince(sinceIso: string | null | undefined, contactAts: readonly (string | null | undefined)[]): string | null {
  const since = ms(sinceIso)
  if (since === null) return null
  let best: number | null = null
  let out: string | null = null
  for (const at of contactAts) {
    const t = ms(at)
    if (t !== null && t > since && (best === null || t > best)) { best = t; out = at as string }
  }
  return out
}

export function heldMessage(contactAt: string): string {
  return `Held, not sent: you have been in touch with them since you approved this (${formatPtDate(contactAt)}). Read it again, then Approve or Skip.`
}

// ─── Sending ────────────────────────────────────────────────────────────────
/** Latest a late send may still go out: 5:00 PM Pacific (a 4:29 slot picked up on the next 20-minute tick). */
export const SEND_GRACE_END = 17 * 60
/** The engine sends only in daytime hours; anything later waits for the next morning. */
export function inSendHours(now: Date): boolean {
  const m = ptParts(now).minute
  return m >= SEND_WINDOW.start && m < SEND_GRACE_END
}
/** A row the engine claimed (sent_at stamped) but never finished: after this long it is marked failed, never resent blindly. */
export const STALE_CLAIM_MINUTES = 10

// ─── Round-ready nudge ──────────────────────────────────────────────────────
/** On the 1st of a Pacific month, when someone is due and no round has been built. */
export function roundNudgeDue(input: { now: Date; dueCount: number; roundExists: boolean }): boolean {
  return ptParts(input.now).d === 1 && input.dueCount > 0 && !input.roundExists
}

export function roundNudgeText(dueCount: number, link: string): string {
  const who = dueCount === 1 ? "1 person is" : `${dueCount} people are`
  return `💬 Warm texts: ${who} due this month. Nothing goes out until you approve and release them: ${link} (Relationships, Text round).`
}

// ─── Screen counts ──────────────────────────────────────────────────────────
export function roundCounts(rows: readonly { status: string }[]): Record<"due" | "approved" | "skipped" | "scheduled" | "sent" | "failed", number> {
  const c = { due: rows.length, approved: 0, skipped: 0, scheduled: 0, sent: 0, failed: 0 }
  for (const r of rows) if (r.status in c && r.status !== "due") c[r.status as keyof typeof c]++
  return c
}
