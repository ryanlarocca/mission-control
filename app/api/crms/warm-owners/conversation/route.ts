import { NextResponse } from "next/server"
import { getLeadsClient } from "@/lib/leads"

// Warm owners: conversation review (2026-12-07) — a SEPARATE list from the
// Warm owners page. Helpers read each person's whole card and suggested
// VIP / Warm / Cold / Cut with the quote that decided it (table
// warm_owner_conv_review). Read-only: shown next to Ryan's own pick and the
// Warm owners page's suggestion so he can compare. Nothing here writes picks.
export const dynamic = "force-dynamic"
export const revalidate = 0

export async function GET() {
  try {
    const sb = getLeadsClient()
    const [{ data: conv, error: e1 }, { data: base, error: e2 }] = await Promise.all([
      sb.from("warm_owner_conv_review").select("ref, num, pick, reason, quote, quote_src, unsure, needs_address, locked_at"),
      sb.from("warm_owner_review").select("ref, num, name, phone, email, property, mails_to, decision, presort, suggestion, master_ids, tags"),
    ])
    if (e1) throw e1
    if (e2) throw e2
    const ids = Array.from(new Set((base ?? []).flatMap(r => (r.master_ids as string[] | null) ?? [])))
    const mail = new Map<string, string>()
    for (let i = 0; i < ids.length; i += 200) {
      const { data } = await sb.from("master_list").select("id, full_mail_address, mail_address_city, mail_address_state, mail_address_zip").in("id", ids.slice(i, i + 200))
      for (const m of (data ?? []) as Record<string, string | null>[])
        mail.set(String(m.id), [m.full_mail_address, [m.mail_address_city, m.mail_address_state, m.mail_address_zip].filter(Boolean).join(" ")].filter(Boolean).join(", "))
    }
    const byRef = new Map((base ?? []).map(r => [r.ref as string, r]))
    const rows = (conv ?? []).map(c => {
      const b = byRef.get(c.ref as string) as Record<string, unknown> | undefined
      const masterMail = Array.from(new Set(((b?.master_ids as string[] | null) ?? []).map(id => mail.get(id)).filter(Boolean)))
      return {
        ...c,
        name: b?.name ?? null, phone: b?.phone ?? null, email: b?.email ?? null, property: b?.property ?? null,
        mails_to: masterMail.length ? `${masterMail.join(" · ")} (master list)` : ((b?.tags as string[] | null) ?? []).includes("No mailing address") ? null : (b?.mails_to ?? null),
        your_pick: b?.decision ?? null,
        page_suggestion: b?.presort === "call" ? "cold" : (b?.presort ?? b?.suggestion ?? null),
      }
    }).sort((a, b) => (Number(a.num) || 9999) - (Number(b.num) || 9999))
    return NextResponse.json({ rows })
  } catch (err) {
    console.error("crms/warm-owners/conversation GET error:", err)
    return NextResponse.json({ error: "Could not load the conversation review." }, { status: 500 })
  }
}
