import { NextRequest, NextResponse } from "next/server"
import { getLeadsClient } from "@/lib/leads"
import { scanPage, streetViewLookup, supabaseScanStore, websiteSecretOk } from "@/lib/scanServer"

// GET /api/scan/page?code=<code> — what lrghomes.com/q/<code> shows
// (briefs/BRIEF_MF_JAN27_LIST_AND_SCAN_PAGE_2026-12-03.md, shared contract).
// Called only by the website's own function: public path in middleware.ts,
// auth = x-website-secret (WEBSITE_FORM_SECRET). Unknown code → 404
// { ok: false }. Never returns the owner's name or mailing address.
export const dynamic = "force-dynamic"

export async function GET(request: NextRequest) {
  if (!websiteSecretOk(request.headers)) return NextResponse.json({ error: "unauthorized" }, { status: 401 })
  try {
    const out = await scanPage(supabaseScanStore(getLeadsClient()), request.nextUrl.searchParams.get("code"), streetViewLookup())
    return NextResponse.json(out.body, { status: out.status, headers: { "Cache-Control": "no-store" } })
  } catch (e) {
    console.error("[scan/page] failed:", e instanceof Error ? e.message : String(e))
    return NextResponse.json({ ok: false, error: "lookup failed" }, { status: 500 })
  }
}
