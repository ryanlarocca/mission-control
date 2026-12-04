import { NextRequest, NextResponse } from "next/server"
import { getLeadsClient } from "@/lib/leads"
import { supabaseScanStore, sweepColdFeet } from "@/lib/scanServer"
import { liveEffects } from "../effects"

// Cold-feet sweep — "tapped Call, no call came in" (MF January 2027 scan
// page, addendum 2026-12-03). Every Call tap on the letter page that is
// 10–90 minutes old, with no inbound call on the tapped line in the 10
// minutes after it, gets one cold_feet event (timeline + summary) and an
// alert. Safe to call any number of times: one row per tap, claimed in
// scan_alert_claims.
//
// Called the way the other scheduled route here is: Supabase pg_cron, every
// minute (supabase/migrations/2026-12-03_scan_sweep_cron.sql), like
// /api/mini/watch. pg_cron has no session cookie and putting a secret in a
// migration would publish it, so this path is public in middleware.ts, as
// /api/mini/watch is: it takes no input and only does the bounded,
// idempotent work above.
export const dynamic = "force-dynamic"
export const maxDuration = 60

export async function GET(request: NextRequest) {
  try {
    const out = await sweepColdFeet(supabaseScanStore(getLeadsClient()), liveEffects(request.nextUrl.origin))
    return NextResponse.json({ ok: true, taps: out.length, cold_feet: out.filter(o => o.written).length })
  } catch (e) {
    console.error("[scan/sweep] failed:", e instanceof Error ? e.message : String(e))
    return NextResponse.json({ ok: false }, { status: 500 })
  }
}
