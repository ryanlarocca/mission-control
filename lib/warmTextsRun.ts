// Warm text round (agent funnel phase 5, 2026-12-06) — the database side.
// Pure rules: lib/warmTexts.ts. Used by app/api/crms/warm-texts (the Text
// round screen: build / edit / approve / skip / redraft / release, never a
// send) and app/api/crms/warm-texts/tick (the campaign engine on the Mac mini:
// sends one due text per tick through the tab's own send + log path).
import type { SupabaseClient } from "@supabase/supabase-js"
import { setLadder } from "@/lib/agentLadder"
import { sendCampaignAlert } from "@/lib/campaignAlerts"
import { draftRelationshipMessage } from "@/lib/crmsDraft"
import { sendRelationshipText } from "@/lib/crmsSend"
import { logRelationshipTouch } from "@/lib/crmsLog"
import { fetchContactThread, type ThreadMessage } from "@/lib/relationship-messages"
import { PROD_BASE } from "@/lib/relationship-calls"
import {
  inWarmTextPool, isWarmTextDue, warmTextDueAt, shouldLetGo, letGoMessage, roundKey, chooseRoute,
  spreadSends, scheduleDays, breaksDraftRules, repeatsEarlier, warmTextPrompt, inSendHours,
  roundNudgeDue, roundNudgeText, roundCounts, ptParts, formatPtDate, formatPtDateTime, isTextablePhone, ROUTE_LABEL,
  STALE_CLAIM_MINUTES, activeRound, defaultStartDay, isDayString, startOfSendDay, contactSince, heldMessage, ptDay, openingOf, type PoolCard, type WarmRoute, type WarmStatus, type WarmTextLite,
} from "@/lib/warmTexts"

export const TEXT_ROUND_LINK = `${PROD_BASE}/relationships?textround=1`
const CARD_COLS = "id, name, category, ladder, tier, status, phone, email, notes, use_card_line, last_contacted_at"
const ROW_COLS = "id, relationship_id, round, draft, final_text, status, route, history, send_at, sent_at, touch_id, error, created_at, updated_at"
const HISTORY_LINES = 6

interface Card extends PoolCard { tier: string | null; notes: string | null }
export interface WarmTextRow {
  id: string
  relationship_id: string
  round: string
  draft: string | null
  final_text: string | null
  status: WarmStatus
  route: WarmRoute
  history: HistoryLine[] | null
  send_at: string | null
  sent_at: string | null
  touch_id: string | null
  error: string | null
  created_at: string
  updated_at: string
}
interface HistoryLine { at: string; fromMe: boolean; text: string; via?: string }

// ─── Reads ──────────────────────────────────────────────────────────────────
async function fetchLadderC(sb: SupabaseClient): Promise<Card[]> {
  const out: Card[] = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from("relationships").select(CARD_COLS).eq("ladder", "C").order("id", { ascending: true }).range(from, from + 999)
    if (error) throw new Error(`cards: ${error.message}`)
    out.push(...((data ?? []) as unknown as Card[]))
    if (!data || data.length < 1000) break
  }
  return out
}

/**
 * Addresses we can't email (2026-12-10): bounced or bad on the cold list, or
 * the warm email's address check said undeliverable / the cold list said
 * bounced. A C card whose email is one of these gets the warm text instead.
 * Opt-outs (unsubscribed) are NOT here: they said stop, not "wrong address".
 */
async function fetchDeadEmails(sb: SupabaseClient): Promise<Set<string>> {
  const out = new Set<string>()
  const add = (e: unknown) => { const v = String(e ?? "").trim().toLowerCase(); if (v) out.add(v) }
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from("campaign_contacts").select("id, email").in("status", ["bounced", "bad_email", "invalid"]).order("id", { ascending: true }).range(from, from + 999)
    if (error) throw new Error(`dead emails: ${error.message}`)
    for (const r of data ?? []) add(r.email)
    if (!data || data.length < 1000) break
  }
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from("warm_emails").select("id, email, note").eq("status", "skipped").order("id", { ascending: true }).range(from, from + 999)
    if (error) throw new Error(`dead warm emails: ${error.message}`)
    for (const r of data ?? []) if (/undeliverable|bounced/i.test(String(r.note ?? ""))) add(r.email)
    if (!data || data.length < 1000) break
  }
  return out
}

async function fetchCard(sb: SupabaseClient, id: string): Promise<Card | null> {
  const { data, error } = await sb.from("relationships").select(CARD_COLS).eq("id", id).maybeSingle()
  if (error) throw new Error(`card: ${error.message}`)
  return (data as unknown as Card) ?? null
}

interface CardState {
  card: Card
  texts: (WarmTextLite & { final_text: string | null; round: string })[]
  inboundAts: string[]
  dueAt: Date | null
  due: boolean
  letGo: boolean
}

/** Everyone in the pool with their warm-text history, due date and short-rope verdict. */
async function loadPool(sb: SupabaseClient, now: Date): Promise<CardState[]> {
  const dead = await fetchDeadEmails(sb)
  const cards = (await fetchLadderC(sb)).filter((c) => inWarmTextPool(c, dead))
  if (!cards.length) return []
  const ids = cards.map((c) => c.id)
  const [{ data: texts, error: tErr }, { data: inbound, error: iErr }] = await Promise.all([
    sb.from("warm_texts").select("relationship_id, round, status, sent_at, final_text, touch_id").in("relationship_id", ids),
    sb.from("relationship_touches").select("relationship_id, occurred_at").in("relationship_id", ids).eq("action", "inbound"),
  ])
  if (tErr) throw new Error(`warm texts: ${tErr.message}`)
  if (iErr) throw new Error(`inbound touches: ${iErr.message}`)
  const touchIds = (texts ?? []).map((t) => t.touch_id as string | null).filter((x): x is string => !!x)
  const replied = new Map<string, string | null>()
  if (touchIds.length) {
    const { data, error } = await sb.from("relationship_touches").select("id, replied_at").in("id", touchIds)
    if (error) throw new Error(`touch replies: ${error.message}`)
    for (const r of data ?? []) replied.set(r.id as string, (r.replied_at as string | null) ?? null)
  }
  return cards.map((card) => {
    const mine = (texts ?? [])
      .filter((t) => t.relationship_id === card.id)
      .map((t) => ({
        status: t.status as string,
        sent_at: (t.sent_at as string | null) ?? null,
        replied_at: t.touch_id ? replied.get(t.touch_id as string) ?? null : null,
        final_text: (t.final_text as string | null) ?? null,
        round: t.round as string,
      }))
    const inboundAts = (inbound ?? []).filter((r) => r.relationship_id === card.id).map((r) => r.occurred_at as string)
    return {
      card,
      texts: mine,
      inboundAts,
      dueAt: warmTextDueAt(card, mine),
      due: isWarmTextDue(card, mine, now),
      letGo: shouldLetGo(mine, inboundAts, now),
    }
  })
}

async function roundRows(sb: SupabaseClient, round: string): Promise<WarmTextRow[]> {
  const { data, error } = await sb.from("warm_texts").select(ROW_COLS).eq("round", round).order("created_at", { ascending: true })
  if (error) throw new Error(`round rows: ${error.message}`)
  return (data ?? []) as unknown as WarmTextRow[]
}

/**
 * The round being worked on: this month's, unless an earlier round still has
 * texts approved, scheduled or held (a round released to start on a later day).
 */
export async function workingRound(sb: SupabaseClient, now: Date): Promise<string> {
  const { data, error } = await sb.from("warm_texts").select("round").in("status", ["approved", "scheduled", "failed"])
  if (error) throw new Error(`open rounds: ${error.message}`)
  return activeRound(now, Array.from(new Set((data ?? []).map((r) => r.round as string))))
}

async function getRow(sb: SupabaseClient, id: string): Promise<WarmTextRow | null> {
  const { data, error } = await sb.from("warm_texts").select(ROW_COLS).eq("id", id).maybeSingle()
  if (error) throw new Error(`row: ${error.message}`)
  return (data as unknown as WarmTextRow) ?? null
}

// ─── GET: the current round ─────────────────────────────────────────────────
export async function getRound(sb: SupabaseClient, now = new Date()) {
  const round = await workingRound(sb, now)
  const [rows, pool] = await Promise.all([roundRows(sb, round), loadPool(sb, now)])
  const names = new Map<string, Card>()
  const missing = rows.map((r) => r.relationship_id).filter((id) => !pool.some((p) => p.card.id === id))
  for (const p of pool) names.set(p.card.id, p.card)
  if (missing.length) {
    const { data } = await sb.from("relationships").select(CARD_COLS).in("id", missing)
    for (const c of (data ?? []) as unknown as Card[]) names.set(c.id, c)
  }
  const earlierByCard = new Map<string, string[]>()
  for (const p of pool) earlierByCard.set(p.card.id, p.texts.filter((t) => t.round !== round && t.final_text).map((t) => t.final_text as string))

  const inRound = new Set(rows.map((r) => r.relationship_id))
  const letGo = pool.filter((p) => p.due && p.letGo && !inRound.has(p.card.id)).map((p) => ({
    id: p.card.id,
    name: p.card.name ?? "(no name)",
    lastTexts: p.texts.filter((t) => t.status === "sent" && t.sent_at).map((t) => formatPtDate(t.sent_at as string)).slice(-2),
  }))
  const waiting = pool.filter((p) => p.due && !p.letGo && !inRound.has(p.card.id)).length
  const upcoming = pool.filter((p) => !p.due && p.dueAt).map((p) => p.dueAt as Date).sort((a, b) => a.getTime() - b.getTime())[0] ?? null

  return {
    round,
    roundLabel: new Date(`${round}-15T12:00:00Z`).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" }),
    rows: rows.map((r) => {
      const c = names.get(r.relationship_id)
      const text = r.final_text ?? r.draft ?? ""
      const mine = (r.history ?? []).filter((h) => h.fromMe).map((h) => h.text)
      return {
        id: r.id,
        relationshipId: r.relationship_id,
        name: c?.name ?? "(card removed)",
        lastContact: c?.last_contacted_at ? formatPtDate(c.last_contacted_at) : "never",
        route: r.route,
        routeLabel: ROUTE_LABEL[r.route],
        status: r.status,
        draft: r.draft ?? "",
        text,
        edited: r.final_text !== null && r.final_text !== r.draft,
        history: (r.history ?? []).map((h) => ({ date: formatPtDate(h.at), who: h.fromMe ? "You" : "Them", text: h.text, businessLine: !!h.via })),
        sendAt: r.send_at,
        sendAtLabel: r.send_at ? formatPtDateTime(r.send_at) : null,
        sentAt: r.sent_at && r.status === "sent" ? formatPtDateTime(r.sent_at) : null,
        error: r.error,
        closeToEarlier: !!text && repeatsEarlier(text, [...(earlierByCard.get(r.relationship_id) ?? []), ...mine]),
      }
    }),
    counts: roundCounts(rows),
    letGo,
    waitingToBuild: waiting,
    nextDue: upcoming ? formatPtDate(upcoming) : null,
    // The Release date field: the day sending starts (never earlier than today).
    today: ptDay(now),
    defaultStart: defaultStartDay(now),
    firstSendLabel: (() => {
      const next = rows.filter((r) => r.status === "scheduled" && r.send_at).map((r) => r.send_at as string).sort()[0]
      return next ? formatPtDateTime(next) : null
    })(),
  }
}

// ─── Drafting one text ──────────────────────────────────────────────────────
async function draftFor(card: Card, thread: ThreadMessage[], earlier: string[], note?: string | null, roundOpenings: readonly string[] = []): Promise<{ text: string; error: string | null }> {
  const everContacted = !!card.last_contacted_at || thread.length > 0
  const body = {
    name: card.name ?? "",
    phone: card.phone ?? "",
    notes: card.notes ?? "",
    hasNotes: !!String(card.notes ?? "").trim(),
    everContacted,
    category: card.category === "Investor" ? "Investor" : "Agent",
    intent: "Deal",
    familiarity: everContacted ? "Knows" : "Reintro",
  }
  const sentBefore = [...earlier, ...thread.filter((m) => m.fromMe).map((m) => m.text)]
  let extra = warmTextPrompt({ earlierTexts: earlier, note, roundOpenings })
  for (let attempt = 0; attempt < 2; attempt++) {
    const out = await draftRelationshipMessage(body, { extraPrompt: extra, thread, alwaysUseModel: true, tag: "[warm-texts]" })
    if (out.status !== 200) return { text: "", error: String(out.body.error ?? "the writer could not draft this one") }
    // The fixed fallback template would read the same every round — never use it here.
    if (out.body.isFallback) return { text: "", error: "The writer could not draft this one. Type the text yourself, or tap Redraft." }
    const text = String(out.body.message ?? "").trim()
    const broke = breaksDraftRules(text)
    const repeats = repeatsEarlier(text, sentBefore)
    if (!broke && !repeats) return { text, error: null }
    if (attempt === 1) {
      if (broke) return { text: "", error: `The writer's draft was thrown out (${broke}). Type the text yourself, or tap Redraft.` }
      return { text, error: "This reads close to a text you already sent them. Change it before approving." }
    }
    extra += `\n\nYOUR LAST TRY WAS REJECTED: ${broke ?? "it repeated an earlier text"}. Write a different text.`
  }
  return { text: "", error: "The writer could not draft this one." }
}

function historyOf(thread: ThreadMessage[]): HistoryLine[] {
  return thread.slice(-HISTORY_LINES).map((m) => ({ at: m.at, fromMe: m.fromMe, text: m.text.slice(0, 400), ...(m.via ? { via: m.via } : {}) }))
}

async function cellTouchCount(sb: SupabaseClient, id: string): Promise<number> {
  const { count, error } = await sb
    .from("relationship_touches")
    .select("id", { count: "exact", head: true })
    .eq("relationship_id", id)
    .eq("action", "sent")
    .is("twilio_number", null)
    .neq("modality", "call")
    .neq("modality", "email")
    .not("message", "is", null)
    .not("message", "like", "[%")
  if (error) return 0
  return count ?? 0
}

async function prepare(sb: SupabaseClient, card: Card) {
  const thread = await fetchContactThread(sb, card.phone ?? "", 8000)
  const route = chooseRoute({ useCardLine: card.use_card_line, thread, cellTouches: thread.length ? 0 : await cellTouchCount(sb, card.id) })
  return { thread, route }
}

async function mapLimit<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]) }
  }))
  return out
}

// ─── build ──────────────────────────────────────────────────────────────────
const letGoKey = (round: string) => `warm_text_letgo:${round}`

/**
 * Create this round's drafts for everyone due (idempotent), letting go anyone on the short rope first.
 * dryRun = write the drafts but save nothing, let nobody go, send no Telegram; returns them in `preview`.
 */
export async function buildRound(sb: SupabaseClient, now = new Date(), opts: { dryRun?: boolean } = {}) {
  const dry = opts.dryRun === true
  const preview: { name: string; route: WarmRoute; historyLines: number; text: string; error: string | null }[] = []
  const round = await workingRound(sb, now)
  const pool = await loadPool(sb, now)
  const existing = new Set((await roundRows(sb, round)).map((r) => r.relationship_id))
  const due = pool.filter((p) => p.due && !existing.has(p.card.id))

  // Short rope: one let-go message per round, on the round's first build that has anyone to let go.
  const letGoNames: string[] = []
  const ropeCards = due.filter((p) => p.letGo)
  if (ropeCards.length && !dry) {
    const { data: marker } = await sb.from("campaign_settings").select("value").eq("key", letGoKey(round)).maybeSingle()
    if (!marker?.value) {
      for (const p of ropeCards) {
        const r = await setLadder(sb, p.card.id, "E")
        if (r.ok) letGoNames.push(p.card.name ?? "(no name)")
      }
      const text = letGoMessage(letGoNames)
      if (text) {
        await sendCampaignAlert(sb, text)
        await sb.from("campaign_settings").upsert({ key: letGoKey(round), value: { at: now.toISOString(), names: letGoNames }, updated_at: new Date().toISOString() })
      }
    }
  }

  const toDraft = due.filter((p) => !p.letGo)
  // How this round's texts open so far (drafts already saved + the ones written in this run),
  // so a batch doesn't all start with the same line. Two at a time keeps that list meaningful.
  const openings: string[] = (await roundRows(sb, round)).map((r) => openingOf(r.final_text ?? r.draft ?? "")).filter(Boolean)
  const results = await mapLimit(toDraft, 2, async (p) => {
    const { thread, route } = await prepare(sb, p.card)
    const earlier = p.texts.filter((t) => t.final_text).map((t) => t.final_text as string)
    const d = await draftFor(p.card, thread, earlier, null, [...openings])
    if (d.text) openings.push(openingOf(d.text))
    if (dry) { preview.push({ name: p.card.name ?? "(no name)", route, historyLines: thread.length, text: d.text, error: d.error }); return null }
    const { error } = await sb.from("warm_texts").upsert({
      relationship_id: p.card.id, round, draft: d.text || null, status: "draft", route,
      history: historyOf(thread), error: d.error,
    }, { onConflict: "relationship_id,round", ignoreDuplicates: true })
    return error ? `${p.card.name ?? p.card.id}: ${error.message}` : null
  })
  const errors = results.filter((x): x is string => !!x)
  return { round, drafted: dry ? 0 : toDraft.length - errors.length, letGo: letGoNames, errors, ...(dry ? { preview } : {}) }
}

// ─── Row actions ────────────────────────────────────────────────────────────
type ActionResult = { ok: true; row?: WarmTextRow } | { ok: false; error: string; status?: number }

async function patchRow(sb: SupabaseClient, id: string, from: WarmStatus[], patch: Record<string, unknown>): Promise<ActionResult> {
  const { data, error } = await sb
    .from("warm_texts")
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq("id", id)
    .in("status", from)
    .is("sent_at", null)
    .select(ROW_COLS)
    .maybeSingle()
  if (error) return { ok: false, error: error.message, status: 500 }
  if (!data) return { ok: false, error: "That text has already moved on (sent, scheduled or gone). Reload the round.", status: 409 }
  return { ok: true, row: data as unknown as WarmTextRow }
}

export async function editRow(sb: SupabaseClient, id: string, text: string): Promise<ActionResult> {
  const t = text.trim()
  if (!t) return { ok: false, error: "The text is empty.", status: 400 }
  return patchRow(sb, id, ["draft", "approved", "failed"], { final_text: t })
}

export async function approveRow(sb: SupabaseClient, id: string, text?: string | null): Promise<ActionResult> {
  const row = await getRow(sb, id)
  if (!row) return { ok: false, error: "not found", status: 404 }
  const t = (typeof text === "string" ? text : row.final_text ?? row.draft ?? "").trim()
  if (!t) return { ok: false, error: "There is no text to approve. Type one first.", status: 400 }
  return patchRow(sb, id, ["draft", "approved", "skipped", "failed"], { final_text: t, status: "approved", error: null, send_at: null })
}

export async function skipRow(sb: SupabaseClient, id: string): Promise<ActionResult> {
  return patchRow(sb, id, ["draft", "approved", "scheduled", "failed"], { status: "skipped", send_at: null })
}

export async function redraftRow(sb: SupabaseClient, id: string, note?: string | null): Promise<ActionResult> {
  const row = await getRow(sb, id)
  if (!row) return { ok: false, error: "not found", status: 404 }
  if (!["draft", "approved", "skipped", "failed"].includes(row.status)) return { ok: false, error: "That text is already scheduled or sent.", status: 409 }
  const card = await fetchCard(sb, row.relationship_id)
  if (!card) return { ok: false, error: "The card is gone.", status: 404 }
  const { data: earlierRows } = await sb.from("warm_texts").select("final_text, round").eq("relationship_id", card.id).neq("round", row.round)
  const earlier = (earlierRows ?? []).map((r) => r.final_text as string | null).filter((x): x is string => !!x)
  // The new draft must differ from the one he is replacing too.
  const current = row.final_text ?? row.draft
  const { thread, route } = await prepare(sb, card)
  const d = await draftFor(card, thread, current ? [...earlier, current] : earlier, note)
  return patchRow(sb, id, ["draft", "approved", "skipped", "failed"], {
    draft: d.text || null, final_text: null, status: "draft", route, history: historyOf(thread), error: d.error, send_at: null,
  })
}

// ─── release ────────────────────────────────────────────────────────────────
/**
 * Approved → scheduled, spread out, starting no earlier than `startOn`
 * ("2027-01-05", a Pacific day; default = the first-round date until it has
 * passed, then today). Returns the schedule. Sends nothing.
 */
export async function releaseRound(sb: SupabaseClient, opts: { now?: Date; rand?: () => number; startOn?: string | null } = {}) {
  const now = opts.now ?? new Date()
  const rand = opts.rand ?? Math.random
  const startOn = opts.startOn ?? defaultStartDay(now)
  if (!isDayString(startOn)) return { ok: false as const, error: "Pick the day the texts should start going out." }
  if (startOn < ptDay(now)) return { ok: false as const, error: "That start day has already passed. Pick today or a later day." }
  const round = await workingRound(sb, now)
  const rows = await roundRows(sb, round)
  const approved = rows.filter((r) => r.status === "approved" && (r.final_text ?? r.draft ?? "").trim())
  if (!approved.length) return { ok: false as const, error: "Nothing is approved yet." }
  const { data: taken, error: tErr } = await sb.from("warm_texts").select("route, send_at").eq("status", "scheduled").gte("send_at", now.toISOString())
  if (tErr) throw new Error(`scheduled rows: ${tErr.message}`)
  const plan = spreadSends(approved.map((r) => ({ id: r.id, route: r.route })), now, {
    taken: (taken ?? []).filter((t) => t.send_at).map((t) => ({ route: t.route as WarmRoute, sendAt: t.send_at as string })),
    rand,
    notBefore: startOfSendDay(startOn),
  })
  const byId = new Map(approved.map((r) => [r.id, r]))
  const schedule: { id: string; sendAt: string; label: string }[] = []
  const errors: string[] = []
  for (const p of plan) {
    const r = byId.get(p.id)!
    const res = await patchRow(sb, p.id, ["approved"], { status: "scheduled", send_at: p.sendAt, final_text: (r.final_text ?? r.draft ?? "").trim(), error: null })
    if (res.ok) schedule.push({ id: p.id, sendAt: p.sendAt, label: formatPtDateTime(p.sendAt) })
    else errors.push(res.error)
  }
  const firstAt = schedule.map((x) => x.sendAt).sort()[0] ?? null
  return { ok: true as const, scheduled: schedule.length, days: scheduleDays(schedule), startOn, firstSend: firstAt ? formatPtDateTime(firstAt) : null, schedule, errors }
}

// ─── tick (the engine) ──────────────────────────────────────────────────────
export interface TickResult {
  sent: { name: string; route: WarmRoute }[]
  skipped: { name: string; why: string }[]
  failed: { name: string; error: string; alerted: boolean }[]
  /** Not sent because he has been in touch with them since Release; back on the screen for him. */
  held: { name: string; why: string }[]
  wouldSend: { name: string; route: WarmRoute; text: string }[]
  nudge: { round: string; due: number; text: string } | null
  note: string
}

/**
 * One engine tick: at most one scheduled text whose time has come, re-checked
 * at send time (still ladder C, active, not do-not-contact), sent and logged
 * the way the tab does. On the 1st of the month, reports whether the
 * round-ready nudge is due (the engine sends it, once a month).
 * dryRun = read only: says what it would send, writes nothing.
 */
export async function tick(sb: SupabaseClient, opts: { now?: Date; dryRun?: boolean } = {}): Promise<TickResult> {
  const now = opts.now ?? new Date()
  const dry = opts.dryRun === true
  const out: TickResult = { sent: [], skipped: [], failed: [], held: [], wouldSend: [], nudge: null, note: "" }
  const nameOf = async (id: string) => (await fetchCard(sb, id))?.name ?? "(no name)"

  // A claim that never finished: mark failed, never resend blindly.
  const staleBefore = new Date(now.getTime() - STALE_CLAIM_MINUTES * 60_000).toISOString()
  const { data: stale, error: sErr } = await sb.from("warm_texts").select(ROW_COLS).eq("status", "scheduled").not("sent_at", "is", null).lt("sent_at", staleBefore)
  if (sErr) throw new Error(`stale claims: ${sErr.message}`)
  for (const r of (stale ?? []) as unknown as WarmTextRow[]) {
    const error = "The send was interrupted. Check the thread before trying again."
    if (!dry) await sb.from("warm_texts").update({ status: "failed", error, sent_at: null, updated_at: now.toISOString() }).eq("id", r.id).eq("status", "scheduled")
    out.failed.push({ name: await nameOf(r.relationship_id), error, alerted: false })
  }

  if (!inSendHours(now)) {
    out.note = "outside sending hours"
  } else {
    const { data: next, error: nErr } = await sb.from("warm_texts").select(ROW_COLS).eq("status", "scheduled").is("sent_at", null).lte("send_at", now.toISOString()).order("send_at", { ascending: true }).limit(1)
    if (nErr) throw new Error(`due rows: ${nErr.message}`)
    const row = ((next ?? []) as unknown as WarmTextRow[])[0]
    if (!row) out.note = "nothing due"
    else await sendOne(sb, row, now, dry, out)
  }

  if (ptParts(now).d === 1) {
    const round = await workingRound(sb, now)
    const pool = await loadPool(sb, now)
    const dueCount = pool.filter((p) => p.due).length
    const { count, error: cErr } = await sb.from("warm_texts").select("id", { count: "exact", head: true }).eq("round", round)
    if (cErr) throw new Error(`round check: ${cErr.message}`)
    if (roundNudgeDue({ now, dueCount, roundExists: (count ?? 0) > 0 })) {
      out.nudge = { round, due: dueCount, text: roundNudgeText(dueCount, TEXT_ROUND_LINK) }
    }
  }
  return out
}

/** The latest contact with the card after its text was released: touch log, the card's last contact, and the live thread when it can be read. */
async function contactSinceRelease(sb: SupabaseClient, card: Card, row: WarmTextRow): Promise<string | null> {
  const { data, error } = await sb.from("relationship_touches").select("occurred_at").eq("relationship_id", card.id).gt("occurred_at", row.updated_at).order("occurred_at", { ascending: false }).limit(1)
  if (error) throw new Error(error.message)
  let threadAts: string[] = []
  try {
    threadAts = (await fetchContactThread(sb, card.phone ?? "", 8000)).map((m) => m.at)
  } catch { /* the Mac mini can't be read right now: the touch log and the card still count */ }
  return contactSince(row.updated_at, [...(data ?? []).map((r) => r.occurred_at as string), card.last_contacted_at, ...threadAts])
}

async function sendOne(sb: SupabaseClient, row: WarmTextRow, now: Date, dry: boolean, out: TickResult) {
  const card = await fetchCard(sb, row.relationship_id)
  const name = card?.name ?? "(card removed)"
  const skip = async (why: string) => {
    if (!dry) await sb.from("warm_texts").update({ status: "skipped", error: why, updated_at: now.toISOString() }).eq("id", row.id).eq("status", "scheduled").is("sent_at", null)
    out.skipped.push({ name, why })
  }
  if (!card) return skip("the card was removed")
  if (card.status === "do_not_contact") return skip("marked do-not-contact")
  if ((card.status ?? "active") !== "active") return skip(`no longer active (${card.status})`)
  if (card.ladder !== "C") return skip(card.ladder === "E" ? "let go since it was scheduled" : `no longer on ladder C (now ${card.ladder ?? "not sorted"})`)
  if (!isTextablePhone(card.phone)) return skip("no number we can text")
  try {
    const { checkContactDnc } = await import("@/lib/dnc")
    const dnc = await checkContactDnc(sb, { phone: String(card.phone) }, "sms")
    if (dnc.dnc) return skip(`do-not-contact: ${dnc.why}`)
  } catch (e) {
    // Can't confirm they are clear → don't send this tick; try again next tick.
    out.note = `do-not-contact check failed, holding: ${e instanceof Error ? e.message : String(e)}`
    return
  }
  const text = (row.final_text ?? row.draft ?? "").trim()
  if (!text) return skip("the text was empty")

  // In touch since Release (row.updated_at: a scheduled row is only written by
  // Release)? A text approved weeks ago must not land on a fresh conversation:
  // hold it and put it back in front of him.
  let since: string | null
  try {
    since = await contactSinceRelease(sb, card, row)
  } catch (e) {
    out.note = `could not check for recent contact, holding: ${e instanceof Error ? e.message : String(e)}`
    return
  }
  if (since) {
    const why = heldMessage(since)
    if (!dry) await sb.from("warm_texts").update({ status: "failed", error: why, send_at: null, updated_at: now.toISOString() }).eq("id", row.id).eq("status", "scheduled").is("sent_at", null)
    out.held.push({ name, why })
    return
  }
  if (dry) { out.wouldSend.push({ name, route: row.route, text }); return }

  // Claim the row (sent_at stamped) so a second tick or a Skip can't race the send.
  const { data: claimed } = await sb.from("warm_texts").update({ sent_at: now.toISOString(), updated_at: now.toISOString() })
    .eq("id", row.id).eq("status", "scheduled").is("sent_at", null).select("id").maybeSingle()
  if (!claimed) { out.note = "row changed before sending"; return }

  const res = await sendRelationshipText({ id: card.id, phone: card.phone, message: text, route: row.route })
  if (res.status !== 200 || res.body.success === false) {
    const err = String(res.body.error ?? `send failed (${res.status})`)
    if (res.status === 409) {
      await sb.from("warm_texts").update({ status: "skipped", error: err, sent_at: null, updated_at: new Date().toISOString() }).eq("id", row.id)
      out.skipped.push({ name, why: err })
      return
    }
    await sb.from("warm_texts").update({ status: "failed", error: err, sent_at: null, updated_at: new Date().toISOString() }).eq("id", row.id)
    // The business-card line already alerts on its own Twilio failures.
    out.failed.push({ name, error: err, alerted: row.route === "card_line" && res.status === 502 })
    return
  }
  const via = typeof res.body.via === "string" ? res.body.via : null
  const log = await logRelationshipTouch({
    id: card.id, modality: "warm_text", message: text, action: "sent", tier: card.tier ?? "C", category: card.category ?? "Agent",
    generatedMessage: row.draft ?? "", wasEdited: (row.draft ?? "").trim() !== text, twilioNumber: via,
  }, { returnTouchId: true })
  const sentAt = new Date().toISOString()
  await sb.from("warm_texts").update({
    status: "sent", sent_at: sentAt, touch_id: log.touchId ?? null, updated_at: sentAt,
    error: log.status === 200 && log.body.logAppended !== false ? null : "Sent, but logging it on the card failed.",
  }).eq("id", row.id)
  out.sent.push({ name, route: row.route })
}
