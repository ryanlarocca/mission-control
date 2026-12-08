import { NextRequest, NextResponse } from "next/server"
import { getLeadsClient } from "@/lib/leads"
import { masterRowsForLead } from "@/lib/masterList"
import { clusterOrFilter } from "@/lib/mailCredit"

// The lead card's "Master list" block (2026-12-07): the master_list rows tied
// to this person (any of their lead rows, or the mailed record they're linked
// to) — all owners, mailing address with the unit, building facts, letters.
export const dynamic = "force-dynamic"

export async function GET(_request: NextRequest, { params }: { params: { id: string } }) {
  try {
    const sb = getLeadsClient()
    const { data: lead, error } = await sb.from("leads")
      .select("id, caller_phone, email, gmail_thread_id, mail_record_id").eq("id", params.id).maybeSingle()
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    if (!lead) return NextResponse.json({ error: "lead not found" }, { status: 404 })
    const { data: cluster } = await sb.from("leads").select("id, mail_record_id").or(clusterOrFilter(lead)).limit(200)
    const rows = (cluster ?? []) as { id: string; mail_record_id: string | null }[]
    const ids = Array.from(new Set([lead.id, ...rows.map(r => r.id)]))
    const recordId = (lead.mail_record_id as string | null) ?? rows.find(r => r.mail_record_id)?.mail_record_id ?? null
    return NextResponse.json({ rows: await masterRowsForLead(sb, ids, recordId) })
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 })
  }
}
