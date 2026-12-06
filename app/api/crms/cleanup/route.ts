import { NextResponse } from "next/server"
import type { SupabaseClient } from "@supabase/supabase-js"
import { getLeadsClient } from "@/lib/leads"
import { fetchAllRelationships, toApiContact } from "@/lib/relationships"
import type { CleanupVerdict } from "@/lib/relationships"

// Cleanup mode — bulk triage of the full Book of Business.
//
// GET  → every contact + "avoidance" counts from relationship_touches
//        (skips + Mark-Done-without-sending), sorted unreviewed-first then
//        most-avoided-first so the worst offenders surface immediately.
// POST → record a verdict for one contact:
//        keep  = leave as-is           (stamps reviewed)
//        vague = demote to tier D + snooze 365d — WITHOUT the snooze a vague
//                contact whose last touch predates the tier-D cadence (most
//                of them) would be due again immediately, defeating the
//                one-time-triage intent. The clock starts at the verdict.
//        never = status do_not_contact (out of the queue for good)
//        undo  = back to active, verdict + snooze cleared (queue Undo toast)
//        OR a ladder pick (2026-12-05 sorter): { id, ladder: "A".."E" | null }
//        A/B = phone, C = warm email, D = cold email, E = let go. Recorded
//        only — the queue still runs on `tier`. A pick on a do-not-contact
//        card also brings it back to active (Ryan chose a rung for them).
export const dynamic = "force-dynamic"
export const revalidate = 0

// Mark Done writes this literal message when no iMessage was actually sent
// (see CRMSTab handleMarkDone) — it's the fingerprint for pseudo-skips.
const MANUAL_DONE_MESSAGE = "[marked contacted manually]"

interface TouchRow {
  relationship_id: string | null
  action: string | null
  message: string | null
}

// Page through relationship_touches (PostgREST caps responses at 1000 rows).
async function fetchAllTouches(supabase: SupabaseClient): Promise<TouchRow[]> {
  const PAGE = 1000
  const out: TouchRow[] = []
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase
      .from("relationship_touches")
      .select("relationship_id, action, message")
      .order("id", { ascending: true })
      .range(from, from + PAGE - 1)
    if (error) throw error
    const rows = (data ?? []) as TouchRow[]
    out.push(...rows)
    if (rows.length < PAGE) break
  }
  return out
}

const LADDER = new Set<string>(["A", "B", "C", "D", "E"])

// The ladder columns are read here only (kept out of REL_COLUMNS so nothing
// else depends on them yet).
async function fetchLadder(supabase: SupabaseClient): Promise<Map<string, string>> {
  const PAGE = 1000
  const out = new Map<string, string>()
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase
      .from("relationships")
      .select("id, ladder")
      .order("id", { ascending: true })
      .range(from, from + PAGE - 1)
    if (error) throw error
    const rows = (data ?? []) as { id: string; ladder: string | null }[]
    for (const r of rows) if (r.ladder && LADDER.has(r.ladder)) out.set(r.id, r.ladder)
    if (rows.length < PAGE) break
  }
  return out
}

// Emails the campaign list knows are no good (2026-12-06): bounced, failed
// the address check, or on the block list. Shown on the sorter so he can fix
// the address or let the person go; the engine already refuses to send to them.
const BAD_EMAIL_STATUS: Record<string, string> = { bounced: "bounced", invalid: "bad address", bad_email: "bad address", suppressed: "blocked" }
async function fetchBadEmails(supabase: ReturnType<typeof getLeadsClient>): Promise<{ byEmail: Map<string, string> }> {
  const byEmail = new Map<string, string>()
  try {
    const { data } = await supabase.from("campaign_contacts").select("relationship_id, email, status").in("status", Object.keys(BAD_EMAIL_STATUS)).limit(2000)
    for (const r of (data ?? []) as { relationship_id: string | null; email: string | null; status: string }[]) {
      const why = BAD_EMAIL_STATUS[r.status]
      // Matched on the address itself, so a card whose email was since
      // corrected is not flagged for the old one.
      if (r.email) byEmail.set(r.email.trim().toLowerCase(), why)
    }
  } catch {
    // the flag is a nicety; the sorter still loads without it
  }
  return { byEmail }
}

export async function GET() {
  try {
    const supabase = getLeadsClient()
    const [rows, touches, ladder, badEmails] = await Promise.all([
      fetchAllRelationships(supabase),
      fetchAllTouches(supabase),
      fetchLadder(supabase),
      fetchBadEmails(supabase),
    ])

    const skips: Record<string, number> = {}
    const manualDones: Record<string, number> = {}
    for (const t of touches) {
      if (!t.relationship_id) continue
      if (t.action === "skipped") {
        skips[t.relationship_id] = (skips[t.relationship_id] ?? 0) + 1
      } else if (t.action === "sent" && t.message === MANUAL_DONE_MESSAGE) {
        manualDones[t.relationship_id] = (manualDones[t.relationship_id] ?? 0) + 1
      }
    }

    const contacts = rows
      .map(row => {
        const c = toApiContact(row)
        const s = skips[row.id] ?? 0
        const d = manualDones[row.id] ?? 0
        const last = row.last_contacted_at ? Date.parse(row.last_contacted_at) : 0
        const emailProblem = (row.email ? badEmails.byEmail.get(row.email.trim().toLowerCase()) : undefined) ?? null
        return { ...c, skips: s, manualDones: d, avoidance: s + d, ladder: ladder.get(row.id) ?? null, lastAt: Number.isFinite(last) ? last : 0, emailProblem }
      })
      // Sorter order: people he talked to most recently first (the ones he
      // will recognise), never-contacted last, then by name.
      .sort((a, b) => (b.lastAt - a.lastAt) || a.name.localeCompare(b.name))

    const reviewed = contacts.filter(c => c.cleanupReviewedAt).length
    return NextResponse.json({ contacts, total: contacts.length, reviewed })
  } catch (err) {
    console.error("crms/cleanup GET error:", err)
    return NextResponse.json({ error: "Failed to fetch cleanup list" }, { status: 500 })
  }
}

const VERDICTS = new Set<string>(["keep", "vague", "never", "undo"])

export async function POST(request: Request) {
  try {
    const body = await request.json()
    const { id, verdict } = body
    if (!id || typeof id !== "string") {
      return NextResponse.json({ error: "id required" }, { status: 400 })
    }
    if ("ladder" in body) {
      const ladder = body.ladder
      if (ladder !== null && !(typeof ladder === "string" && LADDER.has(ladder))) {
        return NextResponse.json({ error: "ladder must be A, B, C, D, E or null" }, { status: 400 })
      }
      const supabase = getLeadsClient()
      const { error } = await supabase
        .from("relationships")
        .update({
          ladder,
          ladder_at: ladder ? new Date().toISOString() : null,
          // The tier letter follows the ladder (2026-12-06) so the tab's badge,
          // queue and cadence all read the same rung.
          ...(ladder ? { tier: ladder } : {}),
          // Choosing a contact rung (A–D) un-blocks a do-not-contact card;
          // let go (E) and clearing leave the status alone.
          ...(ladder && ladder !== "E" ? { status: "active", cleanup_verdict: null } : {}),
        })
        .eq("id", id)
      if (error) throw error
      return NextResponse.json({ ok: true, ladder })
    }
    if (typeof verdict !== "string" || !VERDICTS.has(verdict)) {
      return NextResponse.json({ error: "verdict must be keep, vague, never, or undo" }, { status: 400 })
    }

    const patch: Record<string, unknown> =
      verdict === "undo"
        ? { status: "active", cleanup_verdict: null, cleanup_reviewed_at: null, snooze_until: null }
        : {
            status: verdict === "never" ? "do_not_contact" : "active",
            cleanup_verdict: verdict as CleanupVerdict,
            cleanup_reviewed_at: new Date().toISOString(),
            ...(verdict === "vague"
              ? { tier: "D", snooze_until: new Date(Date.now() + 365 * 86400000).toISOString() }
              : {}),
            // Do-not-contact has no rung.
            ...(verdict === "never" ? { ladder: null, ladder_at: null } : {}),
          }

    const supabase = getLeadsClient()
    const { error } = await supabase.from("relationships").update(patch).eq("id", id)
    if (error) throw error

    return NextResponse.json({ ok: true, verdict })
  } catch (err) {
    console.error("crms/cleanup POST error:", err)
    return NextResponse.json({ error: "Failed to save verdict" }, { status: 500 })
  }
}
