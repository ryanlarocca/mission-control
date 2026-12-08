import { NextResponse } from "next/server"
import fs from "node:fs"
import { getLeadsClient } from "@/lib/leads"

// Warm owner review (2026-12-07) — the "Warm owners" screen on the
// Relationships tab (components/widgets/WarmOwnerReview.tsx). Rows come from
// scripts/warm-owner-review-import.mjs (table warm_owner_review): the January
// 2027 multifamily warm list, one row per owner, with the 12-6 plan as the
// suggestion.
//
// GET  → every row.
// POST { ref, decision: "cut" | "cold" | "warm" | "vip" | null }   his pick (null = undo)
// POST { refs: [...], decision }   "OK all" on a pile — only rows he hasn't picked yet
// Nothing here changes the mailing list: picks are recorded, then carried
// into the January rebuild in a separate step.
//
// Local preview before the table exists: set WARM_OWNER_REVIEW_FILE to the
// import script's --out file and GET reads it (picks can't be saved then).
export const dynamic = "force-dynamic"
export const revalidate = 0

const PICKS = new Set(["cut", "cold", "warm", "vip"])
const COLS = "ref, num, name, section, phone, email, property, mails_to, on_title, summary, said, question, flag, note, tags, big_list_ids, group_name, status, suggestion, why, decision, decided_at, master_ids, presort, presort_why, last_talk"

export async function GET() {
  try {
    const sb = getLeadsClient()
    const { data, error } = await sb.from("warm_owner_review").select(COLS)
      .order("num", { ascending: true, nullsFirst: false }).limit(2000)
    if (error) {
      const file = process.env.WARM_OWNER_REVIEW_FILE
      if (file && process.env.NODE_ENV !== "production" && fs.existsSync(file)) {
        const rows = JSON.parse(fs.readFileSync(file, "utf-8")).rows ?? []
        return NextResponse.json({ rows: rows.map((r: Record<string, unknown>) => ({ decision: null, ...r })), preview: true })
      }
      throw error
    }
    // Mailing addresses come from the master list (2026-12-07): each row's
    // master_ids → those rows' mailing address, read live.
    const rows = (data ?? []) as unknown as (Record<string, unknown> & { master_ids?: string[] | null })[]
    const ids = Array.from(new Set(rows.flatMap(r => r.master_ids ?? [])))
    const master = new Map<string, Record<string, string | null>>()
    for (let i = 0; i < ids.length; i += 200) {
      const { data: m } = await sb.from("master_list")
        .select("id, site_address, site_address_city, full_mail_address, mail_address_city, mail_address_state, mail_address_zip, owner_name, source")
        .in("id", ids.slice(i, i + 200))
      for (const r of (m ?? []) as Record<string, string | null>[]) master.set(String(r.id), r)
    }
    return NextResponse.json({
      rows: rows.map(({ master_ids, ...r }) => ({
        ...r,
        master: (master_ids ?? []).map(id => master.get(id)).filter(Boolean).map(m => ({
          property: [m!.site_address, m!.site_address_city].filter(Boolean).join(", "),
          mails_to: [m!.full_mail_address, [m!.mail_address_city, m!.mail_address_state, m!.mail_address_zip].filter(Boolean).join(" ")].filter(Boolean).join(", "),
          owner: m!.owner_name,
          added_by_us: String(m!.source ?? "").startsWith("added-by-us"),
        })),
      })),
    })
  } catch (err) {
    console.error("crms/warm-owners GET error:", err)
    return NextResponse.json({ error: "Could not load the warm owners." }, { status: 500 })
  }
}

export async function POST(request: Request) {
  let body: Record<string, unknown>
  try { body = await request.json() } catch { return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 }) }
  const ref = typeof body.ref === "string" ? body.ref : ""
  const decision = body.decision === null ? null : String(body.decision ?? "")
  if (Array.isArray(body.refs)) {
    const refs = body.refs.filter((r): r is string => typeof r === "string").slice(0, 500)
    if (!refs.length || !decision || !PICKS.has(decision)) return NextResponse.json({ error: "Bad request" }, { status: 400 })
    try {
      const now = new Date().toISOString()
      // Never overwrite a pick he already made: only rows with no decision.
      const { data, error } = await getLeadsClient().from("warm_owner_review")
        .update({ decision, decided_at: now, updated_at: now })
        .in("ref", refs).is("decision", null).select("ref")
      if (error) throw error
      return NextResponse.json({ ok: true, refs: (data ?? []).map(r => r.ref) })
    } catch (err) {
      console.error("crms/warm-owners POST bulk error:", err)
      return NextResponse.json({ error: "Could not save." }, { status: 500 })
    }
  }
  if (!ref || (decision !== null && !PICKS.has(decision))) return NextResponse.json({ error: "Bad request" }, { status: 400 })
  try {
    const now = new Date().toISOString()
    const { data, error } = await getLeadsClient().from("warm_owner_review")
      .update({ decision, decided_at: decision ? now : null, updated_at: now })
      .eq("ref", ref).select("ref")
    if (error) throw error
    if (!data?.length) return NextResponse.json({ error: "Not found" }, { status: 404 })
    return NextResponse.json({ ok: true })
  } catch (err) {
    console.error("crms/warm-owners POST error:", err)
    return NextResponse.json({ error: "Could not save." }, { status: 500 })
  }
}
