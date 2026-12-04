import { NextRequest, NextResponse } from "next/server"
import { waitUntil } from "@vercel/functions"
import { getLeadsClient } from "@/lib/leads"
import { recordScanEvents, supabaseScanStore, websiteSecretOk } from "@/lib/scanServer"
import { liveEffects } from "../effects"

// POST /api/scan/event — what a visitor did on the letter page (and the rest
// of lrghomes.com while the browser remembers the code). Shared contract in
// briefs/BRIEF_MF_JAN27_LIST_AND_SCAN_PAGE_2026-12-03.md. Public path in
// middleware.ts; auth = x-website-secret. Always 204 once authorized: an
// unknown code, a bad body or a bot stores nothing. The events are written
// before answering; alerts, the do-not-contact write and the lead run in
// waitUntil so the website's function isn't kept waiting.
export const dynamic = "force-dynamic"
export const maxDuration = 60

const NO_CONTENT = () => new NextResponse(null, { status: 204 })

export async function POST(request: NextRequest) {
  if (!websiteSecretOk(request.headers)) return NextResponse.json({ error: "unauthorized" }, { status: 401 })
  let body: unknown = null
  try {
    body = await request.json()
  } catch {
    return NO_CONTENT()
  }
  try {
    const sb = getLeadsClient()
    const out = await recordScanEvents(supabaseScanStore(sb), body, liveEffects(request.nextUrl.origin))
    waitUntil(out.effects.catch(e => console.error("[scan/event] side effects failed:", e instanceof Error ? e.message : String(e))))
  } catch (e) {
    console.error("[scan/event] failed:", e instanceof Error ? e.message : String(e))
  }
  return NO_CONTENT()
}
