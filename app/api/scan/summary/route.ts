import { NextRequest, NextResponse } from "next/server"
import { getLeadsClient } from "@/lib/leads"
import { scanSummaryFor } from "@/lib/scanServer"

// GET /api/scan/summary?mail_record_id=<id> — the letter-scan block on the
// lead card: heat line + plain-words timeline. Logged-in only (normal
// session, not a public path).
export const dynamic = "force-dynamic"

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export async function GET(request: NextRequest) {
  const id = request.nextUrl.searchParams.get("mail_record_id") ?? ""
  if (!UUID.test(id)) return NextResponse.json({ ok: false, error: "mail_record_id is required" }, { status: 400 })
  try {
    const out = await scanSummaryFor(getLeadsClient(), id)
    if (!out) return NextResponse.json({ ok: false, error: "record not found" }, { status: 404 })
    return NextResponse.json(out)
  } catch (e) {
    return NextResponse.json({ ok: false, error: e instanceof Error ? e.message : String(e) }, { status: 500 })
  }
}
