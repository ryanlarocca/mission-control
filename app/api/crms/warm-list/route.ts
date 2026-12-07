import { NextResponse } from "next/server"
import { getLeadsClient } from "@/lib/leads"

// Warm list sort (2026-12-07) — the "Warm list" screen on the Relationships
// tab (components/widgets/WarmListSort.tsx). Rows come from
// scripts/warm-list-import.mjs (table warm_candidates): agents found in
// info@ + ryan@, pre-sorted warm / cold / cut / done and cross-checked.
//
// GET  → every row + counts.
// POST { id, decision: "warm" | "cold" | "cut" | null }   his pick for one row (null = undo)
// POST { action: "accept", suggestion: "warm" | "cold" | "cut" }
//        every unsorted row with that suggestion takes it as his pick.
// Nothing here adds anyone to a list or sends anything: picks are recorded,
// then carried into cards / the cold list in a separate step.
export const dynamic = "force-dynamic"
export const revalidate = 0

const PICKS = new Set(["warm", "cold", "cut"])
const COLS = "id, email, name, brokerage, last_exchange, kind, said, confidence, suggestion, reason, flags, card_ladder, cold_status, duplicate_of, decision, decided_at, applied_at"

export async function GET() {
  try {
    const sb = getLeadsClient()
    const rows: Record<string, unknown>[] = []
    for (let from = 0; ; from += 1000) {
      const { data, error } = await sb.from("warm_candidates").select(COLS)
        .order("last_exchange", { ascending: false, nullsFirst: false }).order("id").range(from, from + 999)
      if (error) throw error
      rows.push(...(data ?? []))
      if (!data || data.length < 1000) break
    }
    return NextResponse.json({ rows })
  } catch (err) {
    console.error("crms/warm-list GET error:", err)
    return NextResponse.json({ error: "Could not load the warm list." }, { status: 500 })
  }
}

export async function POST(request: Request) {
  let body: Record<string, unknown>
  try { body = await request.json() } catch { return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 }) }
  const sb = getLeadsClient()
  const now = new Date().toISOString()
  try {
    if (body.action === "accept") {
      const s = String(body.suggestion ?? "")
      if (!PICKS.has(s)) return NextResponse.json({ error: "Bad suggestion" }, { status: 400 })
      const { data, error } = await sb.from("warm_candidates")
        .update({ decision: s, decided_at: now, updated_at: now })
        .eq("suggestion", s).is("decision", null).select("id")
      if (error) throw error
      return NextResponse.json({ ok: true, updated: data?.length ?? 0 })
    }
    const id = typeof body.id === "string" ? body.id : ""
    const decision = body.decision === null ? null : String(body.decision ?? "")
    if (!id || (decision !== null && !PICKS.has(decision))) return NextResponse.json({ error: "Bad request" }, { status: 400 })
    const { error } = await sb.from("warm_candidates")
      .update({ decision, decided_at: decision ? now : null, updated_at: now })
      .eq("id", id).is("applied_at", null)
    if (error) throw error
    return NextResponse.json({ ok: true })
  } catch (err) {
    console.error("crms/warm-list POST error:", err)
    return NextResponse.json({ error: "Could not save." }, { status: 500 })
  }
}
