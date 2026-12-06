import { NextResponse } from "next/server"
import { logRelationshipTouch } from "@/lib/crmsLog"

// Logs an outreach touch (one relationship_touches row; a "sent" advances the
// cadence clock, a "skipped" snoozes one cadence period). The logic lives in
// lib/crmsLog.ts (shared with the warm text round since 2026-12-06); this
// route's requests and responses are unchanged.
export const dynamic = "force-dynamic"

export async function POST(request: Request) {
  try {
    const out = await logRelationshipTouch(await request.json())
    return NextResponse.json(out.body, { status: out.status })
  } catch (err) {
    console.error("crms/log error:", err)
    return NextResponse.json({ error: "Failed to log action" }, { status: 500 })
  }
}
