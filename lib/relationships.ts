// Shared Relationships-tab (Book of Business) logic. Backed by the Supabase
// `relationships` table since the 2026-05-22 migration off the BoB Google
// Sheet (briefs/RELATIONSHIPS_SUPABASE_MIGRATION.md). Single source of truth
// for the cadence constants and queue ordering used by app/api/crms/*.
// (The 5/day per-category targets + weighted interleave were retired
// 2026-09-21 — the queue is now the whole due list.)

import type { SupabaseClient } from "@supabase/supabase-js"
import type { RelationshipCategory } from "@/lib/crms"
import { normalizeCategory } from "@/lib/crms"

// Cadence days by tier — how long after the last touch a contact is "due".
export const CADENCE: Record<string, number> = { A: 30, B: 45, C: 60, D: 365 }
// Agents follow the ladder (2026-12-06): only A (monthly) and B (every 60
// days) are his to call, so only they come up in the daily queue. C is warm
// (email, or a text every 4 months), D is cold email, E is let go — none of
// those are queued. Every other contact type keeps the tier cadence above.
export const AGENT_CADENCE: Record<string, number> = { A: 30, B: 60 }
/**
 * Days between touches for this card, or null when it never comes up in the daily queue.
 * Investors (2026-12-09) follow the ladder the same way once Ryan has sorted
 * them (A monthly, B every 60 days, C / let go off the queue); an investor not
 * sorted yet keeps the old tier cadence.
 */
export function cadenceDaysFor(category: string | null | undefined, tier: string | null | undefined, ladder?: string | null): number | null {
  const t = (tier || "C").trim().toUpperCase()
  if (t === "E") return null
  const type = normalizeCategory(category ?? "")
  if (type === "Agent") return AGENT_CADENCE[t] ?? null
  if (type === "Investor" && ladder) return AGENT_CADENCE[ladder.trim().toUpperCase()] ?? null
  return CADENCE[t] ?? 45
}

export const RELATIONSHIP_TYPES: readonly RelationshipCategory[] = [
  "Agent", "Vendor", "Personal", "PM", "Investor", "PrivateMoney",
] as const

// Column list for `select()` against the relationships table.
export const REL_COLUMNS =
  "id, name, phone, email, alt_phones, use_card_line, source, category, tier, notes, enriched_at, last_contacted_at, snooze_until, source_lead_id, status, cleanup_verdict, cleanup_reviewed_at, pinned_at, pin_note, ladder"

// Cleanup-mode triage verdicts (2026-07-16): keep = leave as-is, vague =
// demoted to tier D, never = status set to do_not_contact.
export type CleanupVerdict = "keep" | "vague" | "never"

// A row as stored in Supabase `relationships`.
export interface RelationshipRow {
  id: string
  name: string
  phone: string | null
  email: string | null
  // Other numbers they reach us from (E.164) — matched on inbound, shown as
  // "also:" on the card, never dialed (2026-10-15).
  alt_phones: string[]
  // Card # toggle — calls/texts go from (408) 458-5442 (2026-10-26).
  use_card_line?: boolean | null
  source: string | null
  category: string
  tier: string
  notes: string | null
  enriched_at: string | null
  last_contacted_at: string | null
  snooze_until: string | null
  source_lead_id: string | null
  status: string | null
  cleanup_verdict: string | null
  cleanup_reviewed_at: string | null
  // Pin (2026-11-18): someone with a lead for Ryan, shown at the top of the tab.
  pinned_at?: string | null
  pin_note?: string | null
  // The ladder rung (lib/agentLadder.ts): agents and investors.
  ladder?: string | null
}

// The shape the Relationships-tab UI consumes. Kept identical to the old
// sheet-backed response except `id` is now a UUID and `sheetRow` is gone.
export interface ApiContact {
  id: string
  name: string
  phone: string
  email: string | null
  // 10-digit extras, display only.
  altPhones: string[]
  // Card # toggle: calls + texts go from the business-card line.
  useCardLine: boolean
  tier: string
  type: RelationshipCategory
  category: RelationshipCategory
  lastContact: string
  lastContacted: string
  daysOverdue: number
  status: "due" | "overdue"
  notes: string
  hasNotes: boolean
  notesStale: boolean
  // `status` above is the cadence status (due/overdue) — the removed-from-
  // rotation flag gets its own name to avoid colliding with it.
  dnc: boolean
  cleanupVerdict: CleanupVerdict | null
  cleanupReviewedAt: string | null
  // Pin (2026-11-18): set = in the tab's Pinned section, out of the due queue.
  pinnedAt: string | null
  pinNote: string
}

export function daysSince(date: Date | null): number {
  if (!date) return 9999
  return Math.floor((Date.now() - date.getTime()) / 86400000)
}

// E.164 (or anything) → bare 10-digit, matching the phone format the old
// sheet-backed API returned and that the sidecar / modality-prefs expect.
export function to10Digit(phone: string | null): string {
  const d = String(phone ?? "").replace(/\D/g, "")
  return d.length >= 10 ? d.slice(-10) : d
}

// 10 digits → E.164 ("+1" + digits); null when it isn't a 10-digit US number.
export function toE164Phone(phone: string | null | undefined): string | null {
  const d = to10Digit(phone ?? null)
  return d.length === 10 ? `+1${d}` : null
}

// The alt_phones list as stored: E.164, de-duplicated (by last 10 digits),
// never equal to the card's main `phone`. Order is preserved, first wins.
export function normalizeAltPhones(alt: readonly (string | null)[] | null | undefined, mainPhone: string | null): string[] {
  const main = to10Digit(mainPhone)
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of alt ?? []) {
    const e164 = toE164Phone(raw)
    if (!e164) continue
    const d = e164.slice(2)
    if (d === main || seen.has(d)) continue
    seen.add(d)
    out.push(e164)
  }
  return out
}

// A typed-in phone → exactly 10 US digits (a leading "1" country code is
// fine); null for anything else. Stricter than to10Digit on purpose — this
// gates what Ryan types into the card.
export function parseUsPhone10(input: string | null | undefined): string | null {
  let d = String(input ?? "").replace(/\D/g, "")
  if (d.length === 11 && d.startsWith("1")) d = d.slice(1)
  return d.length === 10 ? d : null
}

// Make `newPhone10` the number the Call/Text buttons dial. The old main
// number is kept as an extra so a call from it still lands on this card;
// the new number leaves the extras if it was one ("promote an extra").
export function planPhoneChange(
  row: { phone: string | null; alt_phones: readonly string[] | null },
  newPhone10: string,
): { phone: string; alt_phones: string[] } | null {
  const phone = toE164Phone(newPhone10)
  if (!phone) return null
  return { phone, alt_phones: normalizeAltPhones([...(row.alt_phones ?? []), row.phone], phone) }
}

// Relationships rows that know a number — as `phone` OR in `alt_phones`.
// Phones are stored E.164, so a last-10 LIKE covers any legacy formatting;
// the array containment needs the exact "+1…" form. Active rows sort before
// do_not_contact ("active" < "do_not_contact") so a live card always wins.
// Every inbound phone → card lookup goes through here (2026-10-15).
export async function relationshipsByAnyPhone<T = Record<string, unknown>>(
  sb: SupabaseClient,
  phone10: string,
  cols: string,
  limit = 5,
): Promise<T[]> {
  const d = to10Digit(phone10)
  if (d.length !== 10) return []
  const { data, error } = await sb
    .from("relationships")
    .select(cols)
    .or(`phone.like.%${d},alt_phones.cs.{+1${d}}`)
    .order("status", { ascending: true })
    .limit(limit)
  if (error) throw error
  return (data ?? []) as unknown as T[]
}

// Two webhooks for one person at the same instant (an agent's deal text +
// its photo link, 2026-11-09) both miss the lookup and both insert a card.
// Call right after inserting `newId`: the oldest card for the number wins,
// a newer one deletes itself. Every interleaving ends with one card, since
// each insert lands before its own re-check. Returns the surviving id.
export async function settleNewRelationship(sb: SupabaseClient, newId: string, phone10: string): Promise<string> {
  const d = to10Digit(phone10)
  if (d.length !== 10) return newId
  const { data, error } = await sb
    .from("relationships")
    .select("id, created_at")
    .like("phone", `%${d}`)
    .order("created_at", { ascending: true })
    .order("id", { ascending: true })
    .limit(1)
  const keep = data?.[0]?.id as string | undefined
  if (error || !keep || keep === newId) return newId
  const { error: delErr } = await sb.from("relationships").delete().eq("id", newId)
  if (delErr) {
    console.error("[relationships] duplicate card cleanup failed:", delErr.message)
    return newId
  }
  return keep
}

// Pacific day, not the server's (Vercel runs in UTC — an evening touch read
// as the next day on the card until 2026-11-10).
function humanDate(d: Date): string {
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "America/Los_Angeles" })
}

// Map a DB row → the UI contact shape, computing cadence-derived fields.
export function toApiContact(row: RelationshipRow): ApiContact {
  const type = normalizeCategory(row.category)
  const tier = (row.tier || "C").trim().toUpperCase()
  const lastDate = row.last_contacted_at ? new Date(row.last_contacted_at) : null
  const daysSinceLast = daysSince(lastDate)
  const cadenceDays = cadenceDaysFor(row.category, tier, row.ladder)
  const daysOverdue = cadenceDays === null ? 0 : Math.max(0, daysSinceLast - cadenceDays)
  const notes = (row.notes ?? "").trim()
  const hasNotes = notes.length > 0
  // Staleness mirrors the old [enriched: DATE] behavior: only a contact that
  // WAS enriched, >90 days ago, is stale. Hand-typed notes (no enriched_at)
  // are never flagged.
  const enrichedAt = row.enriched_at ? new Date(row.enriched_at) : null
  const notesStale = hasNotes && !!enrichedAt && daysSince(enrichedAt) > 90
  return {
    id: row.id,
    name: row.name,
    phone: to10Digit(row.phone),
    email: row.email,
    altPhones: (row.alt_phones ?? []).map(to10Digit).filter((p) => p.length === 10),
    useCardLine: row.use_card_line === true,
    tier,
    type,
    category: type,
    lastContact: lastDate ? `${daysSinceLast}d ago` : "never",
    lastContacted: lastDate ? humanDate(lastDate) : "",
    daysOverdue,
    status: daysOverdue > 0 ? "overdue" : "due",
    notes,
    hasNotes,
    notesStale,
    dnc: row.status === "do_not_contact",
    cleanupVerdict:
      row.cleanup_verdict === "keep" || row.cleanup_verdict === "vague" || row.cleanup_verdict === "never"
        ? row.cleanup_verdict
        : null,
    cleanupReviewedAt: row.cleanup_reviewed_at,
    pinnedAt: row.pinned_at ?? null,
    pinNote: (row.pin_note ?? "").trim(),
  }
}

// Queue priority (2026-08-21, Ryan: "favor people I've been talking to and
// favor their tier above all else"): tier A > B > C > D first; then people
// with a real contact history before never-contacted imports; then the
// most recently talked-to (smallest overdue within the tier — same cadence,
// so that IS recency); notes as the final tiebreak.
const TIER_ORDER: Record<string, number> = { A: 0, B: 1, C: 2, D: 3 }
export function queueOrder(a: ApiContact, b: ApiContact): number {
  const t = (TIER_ORDER[a.tier] ?? 3) - (TIER_ORDER[b.tier] ?? 3)
  if (t !== 0) return t
  const aNever = a.lastContact === "never", bNever = b.lastContact === "never"
  if (aNever !== bNever) return aNever ? 1 : -1
  if (a.daysOverdue !== b.daysOverdue) return a.daysOverdue - b.daysOverdue
  if (a.hasNotes !== b.hasNotes) return a.hasNotes ? -1 : 1
  return 0
}

// Fetch every relationships row. Supabase's PostgREST caps a single response
// at 1000 rows (db-max-rows) — `.limit()` can't raise that ceiling — so the
// full ~1k+ Book of Business must be paged in 1000-row windows, ordered by
// the unique id so page boundaries are stable.
export async function fetchAllRelationships(
  supabase: SupabaseClient,
): Promise<RelationshipRow[]> {
  const PAGE = 1000
  // Three pages per round trip (2026-11-10): ~2,100 rows used to be three
  // requests one after another. A page past the end comes back empty.
  const WAVE = 3
  const page = (from: number) => supabase
    .from("relationships")
    .select(REL_COLUMNS)
    .order("id", { ascending: true })
    .range(from, from + PAGE - 1)
  const out: RelationshipRow[] = []
  for (let from = 0; ; from += PAGE * WAVE) {
    const results = await Promise.all(Array.from({ length: WAVE }, (_, i) => page(from + i * PAGE)))
    let short = false
    for (const { data, error } of results) {
      if (error) throw error
      const rows = (data ?? []) as unknown as RelationshipRow[]
      out.push(...rows)
      if (rows.length < PAGE) { short = true; break }
    }
    if (short) break
  }
  return out
}
