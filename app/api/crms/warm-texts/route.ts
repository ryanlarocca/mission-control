import { NextResponse } from "next/server"
import { getLeadsClient } from "@/lib/leads"
import { getRound, buildRound, editRow, approveRow, skipRow, redraftRow, releaseRound } from "@/lib/warmTextsRun"

// Warm text round (agent funnel phase 5, 2026-12-06) — the Text round screen
// on the Relationships tab (components/widgets/WarmTextRound.tsx).
//
// GET  → this round: one row per person (name, last contact, the history
//        lines the draft was written from, which number it goes from, the
//        draft, status, send time), counts, and anyone about to be let go.
// POST { action }:
//   build                      create this round's drafts for everyone due (idempotent);
//                              lets go anyone with two unanswered warm texts (one Telegram)
//   edit     { id, text }      save his wording
//   approve  { id, text? }     approve (with his wording when given)
//   skip     { id }            not this round
//   redraft  { id, note? }     a new draft, steered by his typed note
//   release  { startOn? }      approved → scheduled with spread-out send times, the first no earlier
//                              than the startOn day ("2027-01-05"); returns the schedule
// No action sends a text: the campaign engine sends scheduled rows when their
// time comes (app/api/crms/warm-texts/tick).
export const dynamic = "force-dynamic"
export const revalidate = 0
export const maxDuration = 300

export async function GET() {
  try {
    return NextResponse.json(await getRound(getLeadsClient()))
  } catch (err) {
    console.error("crms/warm-texts GET error:", err)
    return NextResponse.json({ error: "Could not load the text round." }, { status: 500 })
  }
}

export async function POST(request: Request) {
  let body: Record<string, unknown>
  try { body = await request.json() } catch { return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 }) }
  const action = typeof body.action === "string" ? body.action : ""
  const id = typeof body.id === "string" ? body.id : ""
  const sb = getLeadsClient()
  try {
    if (action === "build") return NextResponse.json({ ok: true, ...(await buildRound(sb)) })
    if (action === "release") {
      // startOn = the day sending starts ("2027-01-05"); left out → the default day.
      const r = await releaseRound(sb, { startOn: typeof body.startOn === "string" && body.startOn ? body.startOn : null })
      return NextResponse.json(r, { status: r.ok ? 200 : 400 })
    }
    if (!["edit", "approve", "skip", "redraft"].includes(action)) {
      return NextResponse.json({ error: "action must be build, edit, approve, skip, redraft or release" }, { status: 400 })
    }
    if (!id) return NextResponse.json({ error: "id required" }, { status: 400 })
    const text = typeof body.text === "string" ? body.text : null
    const r =
      action === "edit" ? await editRow(sb, id, text ?? "")
      : action === "approve" ? await approveRow(sb, id, text)
      : action === "skip" ? await skipRow(sb, id)
      : await redraftRow(sb, id, typeof body.note === "string" ? body.note : null)
    if (!r.ok) return NextResponse.json({ ok: false, error: r.error }, { status: r.status ?? 400 })
    return NextResponse.json({ ok: true })
  } catch (err) {
    console.error(`crms/warm-texts ${action} error:`, err)
    return NextResponse.json({ error: `Could not ${action || "do that"}: ${err instanceof Error ? err.message : String(err)}` }, { status: 500 })
  }
}
