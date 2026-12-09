// The Relationships ladder (2026-12-05/06). One letter on the card decides how
// an agent is reached:
//   A  his call or text, about monthly        B  his call, about every 60 days
//   C  warm (monthly warm email, or a text every 4 months when there is no email)
//   D  cold email from the burner             E  let go: no contact at all
// Do-not-contact (status) sits above the ladder: they asked to be removed.
// The campaign engine reads the same letter (scripts/campaign-lanes.mjs).
import type { SupabaseClient } from "@supabase/supabase-js"

export type Ladder = "A" | "B" | "C" | "D" | "E"
export const LADDER: readonly Ladder[] = ["A", "B", "C", "D", "E"]
/** Where a card created by an inbound (reply, call, text) starts. */
export const NEW_AGENT_LADDER: Ladder = "C"
/** Days between his own touches for the two phone rungs. */
export const LADDER_CADENCE_DAYS: Partial<Record<Ladder, number>> = { A: 30, B: 60 }
/** Agents appear in the daily Relationships queue only on these rungs. */
export const QUEUE_LADDERS: readonly Ladder[] = ["A", "B"]

export const LADDER_LABEL: Record<Ladder, string> = {
  A: "A (your call, monthly)",
  B: "B (your call, every 60 days)",
  C: "C (warm)",
  D: "D (cold email)",
  E: "let go",
}

/**
 * Contact types sorted on the ladder: agents (2026-12-05) and investors
 * (2026-12-09). Every other type keeps the old tier cadence.
 */
export const LADDER_CATEGORIES: readonly string[] = ["Agent", "Investor"]
export function usesLadder(category: string | null | undefined): boolean {
  return LADDER_CATEGORIES.includes(String(category ?? "").trim())
}
/**
 * Investors have no cold email (the cold list is bought agents), so their
 * rungs are A, B, C (warm: email when we have one, else a text) and let go.
 * Nothing goes out to a C investor until Ryan approves the investor wording:
 * the warm email build and the text round both take agents only.
 */
export const INVESTOR_LADDER: readonly Ladder[] = ["A", "B", "C", "E"]

export function isLadder(v: unknown): v is Ladder {
  return typeof v === "string" && (LADDER as readonly string[]).includes(v)
}

// ─── Telegram buttons on an alert ──────────────────────────────────────────
export const LADDER_CB_PREFIX = "lad:"
/** One row: A · B · C warm · Let go. callback_data = "lad:<letter>:<card uuid>" (42 bytes). */
export function ladderButtons(relationshipId: string, current?: string | null): Array<{ text: string; data: string }> {
  const mark = (l: Ladder, text: string) => ({ text: current === l ? `● ${text}` : text, data: `${LADDER_CB_PREFIX}${l}:${relationshipId}` })
  return [mark("A", "A"), mark("B", "B"), mark("C", "C warm"), mark("E", "Let go")]
}
export function parseLadderCallback(data: string | null | undefined): { ladder: Ladder; id: string } | null {
  const m = /^lad:([A-E]):([0-9a-f-]{36})$/i.exec(String(data ?? ""))
  return m && isLadder(m[1].toUpperCase()) ? { ladder: m[1].toUpperCase() as Ladder, id: m[2].toLowerCase() } : null
}

// ─── Writes ────────────────────────────────────────────────────────────────
/** Set the rung. A–D also make the card active again (same rule as the Cleanup page); E leaves status alone. */
export async function setLadder(sb: SupabaseClient, relationshipId: string, ladder: Ladder): Promise<{ ok: boolean; name?: string; error?: string }> {
  // tier follows the ladder so the tab's badge, queue and cadence read the same rung
  const patch: Record<string, unknown> = { ladder, tier: ladder, ladder_at: new Date().toISOString() }
  if (ladder !== "E") { patch.status = "active"; patch.cleanup_verdict = null }
  const { data, error } = await sb.from("relationships").update(patch).eq("id", relationshipId).select("name").maybeSingle<{ name: string | null }>()
  if (error) return { ok: false, error: error.message }
  if (!data) return { ok: false, error: "card not found" }
  return { ok: true, name: data.name ?? undefined }
}

/**
 * A genuine reply warms the card: not sorted yet or cold (D) → C. A and B stay
 * (his pick, never demoted by a reply); let go stays let go (he chose that; the
 * alert still reaches him with the buttons). Never throws.
 * Returns the rung before and after.
 */
export async function warmOnReply(sb: SupabaseClient, relationshipId: string): Promise<{ from: string | null; to: string | null }> {
  try {
    const { data } = await sb.from("relationships").select("ladder, status").eq("id", relationshipId).maybeSingle<{ ladder: string | null; status: string | null }>()
    const from = data?.ladder ?? null
    if (!data || data.status === "do_not_contact") return { from, to: from }
    if (from !== null && from !== "D") return { from, to: from }
    const { error } = await sb.from("relationships").update({ ladder: "C", tier: "C", ladder_at: new Date().toISOString() }).eq("id", relationshipId)
    return { from, to: error ? from : "C" }
  } catch {
    return { from: null, to: null }
  }
}
