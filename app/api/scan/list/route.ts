import { NextRequest, NextResponse } from "next/server"
import { getLeadsClient } from "@/lib/leads"
import { campaignScanList } from "@/lib/scanServer"

// GET /api/scan/list?campaign=<parent id> — the /campaigns/scans page: every
// letter in the campaign family with scan events, newest activity first.
// Logged-in only.
export const dynamic = "force-dynamic"
export const maxDuration = 60

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export async function GET(request: NextRequest) {
  const id = request.nextUrl.searchParams.get("campaign") ?? ""
  if (!UUID.test(id)) return NextResponse.json({ ok: false, error: "campaign is required" }, { status: 400 })
  try {
    const out = await campaignScanList(getLeadsClient(), id)
    if (!out) return NextResponse.json({ ok: false, error: "campaign not found" }, { status: 404 })
    return NextResponse.json(out)
  } catch (e) {
    return NextResponse.json({ ok: false, error: e instanceof Error ? e.message : String(e) }, { status: 500 })
  }
}
