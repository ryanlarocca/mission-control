import { NextRequest, NextResponse } from "next/server"
import { getLeadsClient } from "@/lib/leads"
import { tick } from "@/lib/warmTextsRun"

// Warm text round — the sender (2026-12-06). Called by the campaign engine on
// the Mac mini every 20 minutes (scripts/campaign-engine.mjs warmTextPass):
// sends at most one scheduled warm text whose time has come, through the
// Relationships tab's own send + log path, and reports whether the
// round-ready nudge is due. The engine sends the Telegram lines.
// Public path, gated by the shared secret header like /api/reply/drip-draft.
// Body: { dryRun?: boolean } — dry run reads only and writes nothing.
export const dynamic = "force-dynamic"
export const maxDuration = 90

export async function POST(request: NextRequest) {
  const secret = process.env.REPLY_INTERNAL_SECRET || process.env.MC_PASSWORD || ""
  if (!secret || request.headers.get("x-reply-secret") !== secret) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 })
  }
  let body: { dryRun?: unknown }
  // A body we can't read is refused, never taken as a live tick.
  try { body = await request.json() } catch { return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 }) }
  try {
    return NextResponse.json(await tick(getLeadsClient(), { dryRun: body.dryRun === true }))
  } catch (err) {
    console.error("crms/warm-texts/tick error:", err)
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 })
  }
}
