// Deal tracker — database helpers (server only; 2026-11-30,
// briefs/BRIEF_deal-tracker-build_2026-11-30.md). Shared types and the pure
// clock rules are in lib/dealTracker.ts. Tables: tracked_deals,
// tracked_deal_events (supabase/migrations/2026-11-30_tracked_deals.sql).
// Never reads or writes `leads`.

import type { SupabaseClient } from "@supabase/supabase-js"
import {
  ACTIVE_STATES,
  CLOSED_STATES,
  DEAL_CHANNELS,
  applyCallHold,
  applyPass,
  applyPause,
  daysQuiet,
  enterTheirMove,
  enterYourMove,
  streetKeyFor,
  type DealActor,
  type DealChannel,
  type DealEventKind,
  type DealListResponse,
  type DealListRow,
  type DealPatch,
  type DealState,
  type PassedMatch,
  type TrackedDeal,
} from "./dealTracker"

const DEALS = "tracked_deals"
const EVENTS = "tracked_deal_events"
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isUuid(s: unknown): s is string {
  return typeof s === "string" && UUID_RE.test(s)
}

/** numeric columns come back as numbers or strings depending on the driver. */
function normalizeRow(r: Record<string, unknown>): TrackedDeal {
  const num = (v: unknown) => (v == null || v === "" ? null : Number(v))
  return {
    ...(r as unknown as TrackedDeal),
    ask_price: num(r.ask_price),
    my_price: num(r.my_price),
    passed_price: num(r.passed_price),
    card_message_id: num(r.card_message_id),
    nudge_stage: Number(r.nudge_stage ?? 0),
  }
}

// ─── Reads ─────────────────────────────────────────────────────────────────

export async function getDeal(sb: SupabaseClient, id: string): Promise<TrackedDeal | null> {
  if (!isUuid(id)) return null
  const { data, error } = await sb.from(DEALS).select("*").eq("id", id).maybeSingle()
  if (error) throw new Error(`deal lookup failed: ${error.message}`)
  return data ? normalizeRow(data as Record<string, unknown>) : null
}

/** The deal whose latest card is Telegram message `messageId` (optionally of one kind). */
export async function getDealByCard(sb: SupabaseClient, messageId: number, kind?: string): Promise<TrackedDeal | null> {
  let q = sb.from(DEALS).select("*").eq("card_message_id", messageId)
  if (kind) q = q.eq("card_kind", kind)
  const { data, error } = await q.limit(1)
  if (error) throw new Error(`deal lookup failed: ${error.message}`)
  const row = (data ?? [])[0]
  return row ? normalizeRow(row as Record<string, unknown>) : null
}

const RECENT_CLOSED_DAYS = 14

/** Everything the Deals section shows, grouped. */
export async function listDeals(sb: SupabaseClient, now: Date = new Date()): Promise<DealListResponse> {
  const since = new Date(now.getTime() - RECENT_CLOSED_DAYS * 86_400_000).toISOString()
  const [active, closed] = await Promise.all([
    sb.from(DEALS).select("*").in("state", ACTIVE_STATES as string[]).order("clock_at", { ascending: true }).limit(500),
    sb.from(DEALS).select("*").in("state", CLOSED_STATES as string[]).gte("updated_at", since).order("updated_at", { ascending: false }).limit(100),
  ])
  if (active.error) throw new Error(`deal list failed: ${active.error.message}`)
  if (closed.error) throw new Error(`deal list failed: ${closed.error.message}`)
  const rows = [...(active.data ?? []), ...(closed.data ?? [])].map((r) => normalizeRow(r as Record<string, unknown>))

  const relIds = Array.from(new Set(rows.map((r) => r.relationship_id).filter((x): x is string => !!x)))
  const names = new Map<string, string | null>()
  if (relIds.length) {
    const { data, error } = await sb.from("relationships").select("id, name").in("id", relIds)
    if (error) console.error("[deal-tracker] relationship names failed:", error.message)
    for (const r of (data ?? []) as { id: string; name: string | null }[]) names.set(r.id, r.name)
  }

  const out: DealListResponse = { yourMove: [], theirMove: [], paused: [], recentClosed: [] }
  for (const r of rows) {
    const row: DealListRow = { ...r, relationship_name: r.relationship_id ? names.get(r.relationship_id) ?? null : null, days: daysQuiet(r.clock_at, now) }
    if (r.state === "your_move") out.yourMove.push(row)
    else if (r.state === "their_move") out.theirMove.push(row)
    else if (r.state === "paused") out.paused.push(row)
    else out.recentClosed.push(row)
  }
  out.paused.sort((a, b) => (a.paused_until ?? "").localeCompare(b.paused_until ?? ""))
  return out
}

/** Deals he passed on at the same street (newest first). */
export async function findPassedMatches(sb: SupabaseClient, streetKey: string | null | undefined, excludeId?: string): Promise<PassedMatch[]> {
  if (!streetKey) return []
  let q = sb.from(DEALS).select("id, passed_at, passed_price, contact_name").eq("state", "passed").eq("street_key", streetKey)
  if (excludeId) q = q.neq("id", excludeId)
  const { data, error } = await q.order("passed_at", { ascending: false }).limit(10)
  if (error) {
    console.error("[deal-tracker] passed lookup failed:", error.message)
    return []
  }
  return ((data ?? []) as { passed_at: string | null; passed_price: unknown; contact_name: string }[]).map((r) => ({
    passed_at: r.passed_at,
    passed_price: r.passed_price == null ? null : Number(r.passed_price),
    contact_name: r.contact_name,
  }))
}

// ─── Writes ────────────────────────────────────────────────────────────────

export async function logDealEvent(
  sb: SupabaseClient,
  dealId: string,
  kind: DealEventKind,
  actor: DealActor,
  detail: Record<string, unknown> = {},
): Promise<void> {
  const { error } = await sb.from(EVENTS).insert({ deal_id: dealId, kind, actor, detail })
  if (error) console.error(`[deal-tracker] event ${kind} failed:`, error.message)
}

/** Write a patch (updated_at always set). Returns the new row, or null if the deal is gone. */
export async function updateDeal(sb: SupabaseClient, id: string, patch: DealPatch, now: Date = new Date()): Promise<TrackedDeal | null> {
  const { data, error } = await sb.from(DEALS).update({ ...patch, updated_at: now.toISOString() }).eq("id", id).select("*")
  if (error) throw new Error(`deal update failed: ${error.message}`)
  const row = (data ?? [])[0]
  return row ? normalizeRow(row as Record<string, unknown>) : null
}

// ─── Input cleaning (API create / update) ─────────────────────────────────

function toE164(raw: unknown): string | null | undefined {
  if (raw == null || raw === "") return null
  const t = String(raw).trim()
  if (/^\+\d{10,15}$/.test(t)) return t
  const d = t.replace(/\D/g, "")
  if (d.length === 10) return `+1${d}`
  if (d.length === 11 && d.startsWith("1")) return `+${d}`
  return undefined // invalid
}

/** 650000 · "650,000" · "$650k" · "1.05M" → dollars. undefined = not a price. */
export function parsePrice(raw: unknown): number | null | undefined {
  if (raw == null || raw === "") return null
  if (typeof raw === "number") return Number.isFinite(raw) && raw >= 0 ? raw : undefined
  const m = /^\$?\s*([\d,]*\.?\d+)\s*([kKmM])?$/.exec(String(raw).trim())
  if (!m) return undefined
  const n = Number(m[1].replace(/,/g, ""))
  if (!Number.isFinite(n)) return undefined
  const mult = !m[2] ? 1 : m[2].toLowerCase() === "k" ? 1000 : 1_000_000
  return Math.round(n * mult)
}

function optText(raw: unknown, max = 2000): string | null | undefined {
  if (raw === undefined) return undefined
  if (raw == null) return null
  if (typeof raw !== "string" && typeof raw !== "number") return undefined
  const t = String(raw).trim()
  return t ? t.slice(0, max) : null
}

export type CleanResult = { ok: true; fields: DealPatch; warnings: string[] } | { ok: false; error: string }

const EDITABLE_TEXT = ["chat_key", "chat_guid", "gmail_thread_id", "price_note", "notes"] as const

/** Validate API input. `create` requires address, contact_name, channel. */
export function cleanDealFields(raw: Record<string, unknown>, opts: { create: boolean }): CleanResult {
  const f: DealPatch = {}
  const warnings: string[] = []

  if (raw.address !== undefined || opts.create) {
    const a = optText(raw.address, 300)
    if (!a) return { ok: false, error: "address required" }
    f.address = a
    f.street_key = streetKeyFor(a)
  }
  if (raw.contact_name !== undefined || opts.create) {
    const n = optText(raw.contact_name, 200)
    if (!n) return { ok: false, error: "contact_name required" }
    f.contact_name = n
  }
  if (raw.channel !== undefined || opts.create) {
    if (!(DEAL_CHANNELS as readonly unknown[]).includes(raw.channel)) return { ok: false, error: `channel must be one of ${DEAL_CHANNELS.join(", ")}` }
    f.channel = raw.channel as DealChannel
  }
  if (raw.contact_phone !== undefined) {
    const p = toE164(raw.contact_phone)
    if (p === undefined) return { ok: false, error: "contact_phone is not a phone number" }
    f.contact_phone = p
  }
  if (raw.contact_email !== undefined) {
    const e = optText(raw.contact_email, 200)
    if (e === undefined || (e && !e.includes("@"))) return { ok: false, error: "contact_email is not an email address" }
    f.contact_email = e ? e.toLowerCase() : null
  }
  if (raw.mailbox !== undefined) {
    const m = optText(raw.mailbox, 200)
    if (m === undefined || (m && !m.includes("@"))) return { ok: false, error: "mailbox is not an email address" }
    f.mailbox = m ? m.toLowerCase() : null
  }
  if (raw.twilio_line !== undefined) {
    const l = toE164(raw.twilio_line)
    if (l === undefined) return { ok: false, error: "twilio_line is not a phone number" }
    f.twilio_line = l
  }
  for (const k of EDITABLE_TEXT) {
    if (raw[k] === undefined) continue
    const v = optText(raw[k], k === "notes" ? 4000 : 500)
    if (v === undefined) return { ok: false, error: `${k} must be text` }
    f[k] = v
  }
  if (raw.nudge_draft !== undefined) {
    // Verbatim (only outer whitespace trimmed) — it is what gets sent.
    if (raw.nudge_draft !== null && typeof raw.nudge_draft !== "string") return { ok: false, error: "nudge_draft must be text" }
    f.nudge_draft = typeof raw.nudge_draft === "string" && raw.nudge_draft.trim() ? raw.nudge_draft.trim().slice(0, 3000) : null
  }
  for (const k of ["ask_price", "my_price"] as const) {
    if (raw[k] === undefined) continue
    const p = parsePrice(raw[k])
    if (p === undefined) return { ok: false, error: `${k} is not a price` }
    f[k] = p
  }
  if (raw.relationship_id !== undefined) {
    if (raw.relationship_id !== null && raw.relationship_id !== "" && !isUuid(raw.relationship_id)) return { ok: false, error: "relationship_id must be a uuid" }
    f.relationship_id = isUuid(raw.relationship_id) ? raw.relationship_id.toLowerCase() : null
  }

  if (opts.create) {
    const ch = f.channel
    if (ch === "cell" && !f.contact_phone) warnings.push("no phone: the watcher can't follow this text thread and Send can't text it")
    if (ch === "cell_group" && (!f.chat_key || !f.chat_guid)) warnings.push("no group chat key / guid: the watcher can't follow this group and Send can't text it")
    if (ch === "email" && (!f.gmail_thread_id || !f.mailbox)) warnings.push("no Gmail thread / mailbox: the watcher can't follow this email thread and Send can't reply in it")
    if (ch === "line" && (!f.twilio_line || !f.relationship_id)) warnings.push("no business line / Relationships card: the watcher can't follow this and Send can't text it")
  }
  return { ok: true, fields: f, warnings }
}

// ─── Create ────────────────────────────────────────────────────────────────

export interface CreateDealResult {
  ok: boolean
  status: number
  error?: string
  deal?: TrackedDeal
  passedBefore: PassedMatch[]
  warnings: string[]
}

/**
 * Create a deal. Extra create-only input: `state` ("their_move" default |
 * "your_move"), `clock_at` (ISO; default last_msg_at, else now),
 * `last_msg_at` / `last_msg_from` / `last_msg_text`, `source`.
 */
export async function createDeal(sb: SupabaseClient, raw: Record<string, unknown>, actor: DealActor, now: Date = new Date()): Promise<CreateDealResult> {
  const clean = cleanDealFields(raw, { create: true })
  if (!clean.ok) return { ok: false, status: 400, error: clean.error, passedBefore: [], warnings: [] }

  const state = raw.state ?? "their_move"
  if (state !== "their_move" && state !== "your_move") return { ok: false, status: 400, error: "state must be their_move or your_move", passedBefore: [], warnings: [] }
  const iso = (v: unknown): string | null => (typeof v === "string" && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : null)
  const lastAt = iso(raw.last_msg_at)
  const clockAt = iso(raw.clock_at) ?? lastAt ?? now.toISOString()
  if (Date.parse(clockAt) > now.getTime() + 60_000) return { ok: false, status: 400, error: "clock_at is in the future", passedBefore: [], warnings: [] }
  const lastFrom = raw.last_msg_from === "ryan" || raw.last_msg_from === "them" ? raw.last_msg_from : null
  const lastText = typeof raw.last_msg_text === "string" ? raw.last_msg_text.trim().slice(0, 500) || null : null

  const clock = state === "their_move" ? enterTheirMove(clockAt) : enterYourMove(clockAt)
  const row = {
    ...clean.fields,
    ...clock,
    last_msg_at: lastAt,
    last_msg_from: lastFrom,
    last_msg_text: lastText,
    watch_through: now.toISOString(),
    source: typeof raw.source === "string" && raw.source.trim() ? raw.source.trim().slice(0, 40) : "manual",
    created_at: now.toISOString(),
    updated_at: now.toISOString(),
  }
  const passedBefore = await findPassedMatches(sb, clean.fields.street_key ?? null)
  const { data, error } = await sb.from(DEALS).insert(row).select("*")
  if (error) return { ok: false, status: 500, error: `create failed: ${error.message}`, passedBefore, warnings: clean.warnings }
  const deal = normalizeRow((data ?? [])[0] as Record<string, unknown>)
  await logDealEvent(sb, deal.id, "created", actor, { state, clock_at: clockAt, source: row.source })
  return { ok: true, status: 200, deal, passedBefore, warnings: clean.warnings }
}

/** Edit fields (address, prices, note, contact, thread ids, draft). */
export async function editDeal(
  sb: SupabaseClient,
  id: string,
  raw: Record<string, unknown>,
  actor: DealActor,
  now: Date = new Date(),
): Promise<{ ok: boolean; status: number; error?: string; deal?: TrackedDeal }> {
  const clean = cleanDealFields(raw, { create: false })
  if (!clean.ok) return { ok: false, status: 400, error: clean.error }
  const keys = Object.keys(clean.fields)
  if (!keys.length) return { ok: false, status: 400, error: "nothing to update" }
  const before = await getDeal(sb, id)
  if (!before) return { ok: false, status: 404, error: "deal not found" }
  const deal = await updateDeal(sb, id, clean.fields, now)
  if (!deal) return { ok: false, status: 404, error: "deal not found" }
  const draftChanged = "nudge_draft" in clean.fields && clean.fields.nudge_draft !== before.nudge_draft
  const other = keys.filter((k) => k !== "nudge_draft")
  if (draftChanged) await logDealEvent(sb, id, "draft_edit", actor, { text: clean.fields.nudge_draft ?? null, via: "dashboard" })
  if (other.length) {
    const changes: Record<string, unknown> = {}
    for (const k of other) changes[k] = { from: (before as unknown as Record<string, unknown>)[k] ?? null, to: (clean.fields as Record<string, unknown>)[k] ?? null }
    await logDealEvent(sb, id, "edit", actor, { changes })
  }
  return { ok: true, status: 200, deal }
}

// ─── State actions (dashboard + Telegram buttons) ─────────────────────────

export type DealAction = "pause" | "pass" | "call" | "dead" | "contract" | "reopen"
export const DEAL_ACTIONS: readonly DealAction[] = ["pause", "pass", "call", "dead", "contract", "reopen"]

export interface ActionResult {
  ok: boolean
  status: number
  error?: string
  deal?: TrackedDeal
  before?: TrackedDeal
}

/** The patch + event for an action on a deal in its current state; an error when it doesn't apply. */
export function planDealAction(
  deal: TrackedDeal,
  action: DealAction,
  now: Date = new Date(),
  opts: { reason?: string | null } = {},
): { patch: DealPatch; event: DealEventKind; detail: Record<string, unknown> } | { error: string } {
  const closed = (CLOSED_STATES as readonly DealState[]).includes(deal.state)
  switch (action) {
    case "pause":
      if (closed) return { error: `already ${deal.state}` }
      { const p = applyPause(now); return { patch: p, event: "pause", detail: { from: deal.state, until: p.paused_until } } }
    case "pass":
      if (closed) return { error: `already ${deal.state}` }
      { const p = applyPass(deal, now); return { patch: p, event: "pass", detail: { from: deal.state, price: p.passed_price } } }
    case "call":
      if (deal.state !== "their_move" && deal.state !== "your_move") return { error: `deal is ${deal.state}` }
      { const p = applyCallHold(deal, now); return { patch: p, event: "call_hold", detail: { until: p.call_hold_until } } }
    case "dead":
    case "contract":
      if (deal.state === action) return { error: `already ${action}` }
      return { patch: { state: action, closed_reason: opts.reason?.trim() || deal.closed_reason || null }, event: action, detail: { from: deal.state, reason: opts.reason ?? null } }
    case "reopen":
      if (deal.state === "their_move" || deal.state === "your_move") return { error: "deal is already open" }
      return {
        patch: { ...enterTheirMove(now), closed_reason: null },
        event: deal.state === "paused" ? "unpause" : "edit",
        detail: { action: "reopen", from: deal.state },
      }
  }
}

export async function applyDealAction(
  sb: SupabaseClient,
  id: string,
  action: DealAction,
  actor: DealActor,
  now: Date = new Date(),
  opts: { reason?: string | null } = {},
): Promise<ActionResult> {
  const before = await getDeal(sb, id)
  if (!before) return { ok: false, status: 404, error: "deal not found" }
  const plan = planDealAction(before, action, now, opts)
  if ("error" in plan) return { ok: false, status: 409, error: plan.error, before }
  const deal = await updateDeal(sb, id, plan.patch, now)
  if (!deal) return { ok: false, status: 404, error: "deal not found" }
  await logDealEvent(sb, id, plan.event, actor, plan.detail)
  return { ok: true, status: 200, deal, before }
}

// ─── Send guard (lib/dealTrackerSend) ─────────────────────────────────────

const SEND_CLAIM_STALE_MS = 2 * 60_000

/** Claim the right to send for this deal: one conditional update, so two taps can't both win. */
export async function claimSend(sb: SupabaseClient, id: string, now: Date = new Date()): Promise<boolean> {
  const stale = new Date(now.getTime() - SEND_CLAIM_STALE_MS).toISOString()
  const { data, error } = await sb
    .from(DEALS)
    .update({ sending_at: now.toISOString() })
    .eq("id", id)
    .or(`sending_at.is.null,sending_at.lt.${stale}`)
    .select("id")
  if (error) throw new Error(`send claim failed: ${error.message}`)
  return (data ?? []).length === 1
}

export async function releaseSend(sb: SupabaseClient, id: string): Promise<void> {
  const { error } = await sb.from(DEALS).update({ sending_at: null }).eq("id", id)
  if (error) console.error("[deal-tracker] send release failed:", error.message)
}

/** True when a nudge already went out for the current card / wording (newest of nudge_sent · nudge_card · draft_edit is a send). */
export async function nudgeAlreadySent(sb: SupabaseClient, id: string): Promise<boolean> {
  const { data, error } = await sb
    .from(EVENTS)
    .select("kind, at")
    .eq("deal_id", id)
    .in("kind", ["nudge_sent", "nudge_card", "draft_edit"])
    .order("at", { ascending: false })
    .limit(1)
  if (error) throw new Error(`send history lookup failed: ${error.message}`)
  return ((data ?? [])[0] as { kind?: string } | undefined)?.kind === "nudge_sent"
}
