import { NextRequest, NextResponse } from "next/server"
import { getLeadsClient } from "@/lib/leads"

// Autopilot review (Ryan 2026-12-08: "see what it's sending to them"). Opened
// from the Autopilot label on Today. Read-only. One item per autopilot text
// or email sent in the window (scripts/autopilot.js inserts a drip_imessage /
// drip_email row whose notes start "[autopilot #N …]", plus "[edited: …]"
// when the writer changed the approved wording; send_error = it bounced),
// with the person's replies since that send. Plus the people whose slot the
// writer HELD (no text went out; autopilot.js keeps only the count on the
// lead, not the reason) and any failed drip_queue rows the label counts.
export const dynamic = "force-dynamic"
export const revalidate = 0

const INBOUND_TYPES = ["sms", "imessage", "imessage_inbound", "call", "voicemail", "email", "email_inbound"]

interface SendRow {
  id: string
  created_at: string
  caller_phone: string | null
  email: string | null
  name: string | null
  property_address: string | null
  lead_type: string
  message: string | null
  notes: string | null
  send_error: string | null
}
interface InRow {
  id: string
  created_at: string
  caller_phone: string | null
  email: string | null
  lead_type: string
  message: string | null
  ai_summary: string | null
}

export interface AutopilotReviewItem {
  id: string
  at: string
  name: string | null
  address: string | null
  key: string | null // /leads?phone=<key> opens the card
  channel: "text" | "email"
  touch: number | null
  seasonal: string | null
  text: string
  edited: string | null // what the writer changed, in its words
  failed: string | null // 'landline' | 'unreachable' | other send error
  replies: { at: string; kind: string; text: string }[]
}
export interface AutopilotReviewHeld {
  name: string | null
  address: string | null
  key: string | null
  at: string | null
  touch: number | null
  holds: number
  stopped: boolean
}
export interface AutopilotReviewPayload {
  days: number
  counts: { sent: number; edited: number; failed: number; replied: number; held: number; queueFailed: number }
  items: AutopilotReviewItem[]
  held: AutopilotReviewHeld[]
  queueFailed: { id: string; at: string; name: string | null; key: string | null; text: string | null; error: string | null }[]
}

function personKey(r: { caller_phone: string | null; email: string | null }): string | null {
  if (r.caller_phone) return r.caller_phone
  if (r.email) return `email:${r.email.toLowerCase()}`
  return null
}

export async function GET(req: NextRequest) {
  const days = Math.min(60, Math.max(1, Number(req.nextUrl.searchParams.get("days")) || 7))
  const cutoff = new Date(Date.now() - days * 86_400_000).toISOString()
  try {
    const sb = getLeadsClient()

    const { data: sendData, error: sErr } = await sb
      .from("leads")
      .select("id, created_at, caller_phone, email, name, property_address, lead_type, message, notes, send_error")
      .in("lead_type", ["drip_imessage", "drip_email"])
      .ilike("notes", "[autopilot #%")
      .gte("created_at", cutoff)
      .order("created_at", { ascending: false })
      .limit(500)
    if (sErr) throw new Error(`sends: ${sErr.message}`)
    const sends = (sendData ?? []) as SendRow[]

    // Replies: inbound rows (they carry our line in twilio_number, same rule
    // as autopilot.js isInbound) from these people since the earliest send.
    const phones = Array.from(new Set(sends.map((s) => s.caller_phone).filter((p): p is string => !!p)))
    const emails = Array.from(new Set(sends.filter((s) => !s.caller_phone && s.email).map((s) => s.email!.toLowerCase())))
    const earliest = sends.length ? sends[sends.length - 1].created_at : cutoff
    const inbound: InRow[] = []
    const cols = "id, created_at, caller_phone, email, lead_type, message, ai_summary"
    for (let i = 0; i < phones.length; i += 100) {
      const { data, error } = await sb.from("leads").select(cols).in("caller_phone", phones.slice(i, i + 100)).in("lead_type", INBOUND_TYPES).not("twilio_number", "is", null).gte("created_at", earliest).limit(1000)
      if (error) throw new Error(`replies: ${error.message}`)
      inbound.push(...((data ?? []) as InRow[]))
    }
    for (let i = 0; i < emails.length; i += 100) {
      const { data, error } = await sb.from("leads").select(cols).in("email", emails.slice(i, i + 100)).in("lead_type", INBOUND_TYPES).not("twilio_number", "is", null).gte("created_at", earliest).limit(1000)
      if (error) throw new Error(`email replies: ${error.message}`)
      inbound.push(...((data ?? []) as InRow[]))
    }

    // Each reply belongs to the newest autopilot send to that person before it.
    const sendsByPerson = new Map<string, SendRow[]>() // oldest → newest
    for (const s of [...sends].reverse()) {
      const k = personKey(s)
      if (!k) continue
      sendsByPerson.set(k, [...(sendsByPerson.get(k) ?? []), s])
    }
    const repliesBySend = new Map<string, AutopilotReviewItem["replies"]>()
    for (const r of inbound.sort((a, b) => a.created_at.localeCompare(b.created_at))) {
      const k = r.caller_phone ?? (r.email ? `email:${r.email.toLowerCase()}` : null)
      const list = k ? sendsByPerson.get(k) : undefined
      const owner = list?.filter((s) => s.created_at < r.created_at).pop()
      if (!owner) continue
      const text = (r.message || r.ai_summary || "").trim()
      repliesBySend.set(owner.id, [...(repliesBySend.get(owner.id) ?? []), { at: r.created_at, kind: r.lead_type, text: text || "(no text)" }])
    }

    const items: AutopilotReviewItem[] = sends.map((s) => {
      const notes = s.notes ?? ""
      const head = /^\[autopilot #(\d+)([^\]]*)\]/.exec(notes)
      const extra = (head?.[2] ?? "").split("·").map((p) => p.trim()).filter(Boolean)
      const seasonal = extra.find((p) => p !== "email" && !/^SM\w+$/.test(p) && !p.includes("@") && !/^[0-9a-f]{12,}$/i.test(p)) ?? null
      const edited = /\[edited: ([^\]]*)\]/.exec(notes)?.[1]?.trim() || null
      return {
        id: s.id,
        at: s.created_at,
        name: s.name,
        address: s.property_address,
        key: personKey(s),
        channel: s.lead_type === "drip_email" ? "email" : "text",
        touch: head ? Number(head[1]) : null,
        seasonal,
        text: s.message ?? "",
        edited,
        failed: s.send_error || null,
        replies: repliesBySend.get(s.id) ?? [],
      }
    })

    // Held: the writer decided a slot shouldn't go out. autopilot.js stamps
    // last_drip_sent_at + autopilot_holds (reset to 0 on the next real send);
    // two in a row ends autopilot (autopilot_done_at).
    const { data: heldData, error: hErr } = await sb
      .from("leads")
      .select("caller_phone, email, name, property_address, last_drip_sent_at, drip_touch_number, autopilot_holds, autopilot_done_at")
      .gte("autopilot_holds", 1)
      .gte("last_drip_sent_at", cutoff)
      .order("last_drip_sent_at", { ascending: false })
      .limit(200)
    if (hErr) throw new Error(`held: ${hErr.message}`)
    const held: AutopilotReviewHeld[] = (heldData ?? []).map((h) => ({
      name: h.name,
      address: h.property_address,
      key: personKey(h),
      at: h.last_drip_sent_at,
      touch: h.drip_touch_number,
      holds: h.autopilot_holds ?? 1,
      stopped: !!h.autopilot_done_at,
    }))

    // The label's "N failed" = drip_queue rows the drip engine couldn't send.
    const { data: qData, error: qErr } = await sb
      .from("drip_queue")
      .select("*")
      .eq("status", "failed")
      .gte("created_at", cutoff)
      .order("created_at", { ascending: false })
      .limit(100)
    if (qErr) throw new Error(`queue: ${qErr.message}`)
    const queueFailed = ((qData ?? []) as Record<string, unknown>[]).map((q) => ({
      id: String(q.id),
      at: String(q.created_at ?? ""),
      name: (q.name as string | null) ?? null,
      key: personKey({ caller_phone: (q.caller_phone as string | null) ?? null, email: (q.email as string | null) ?? null }),
      text: (q.message as string | null) ?? null,
      error: (q.error as string | null) ?? null,
    }))

    const payload: AutopilotReviewPayload = {
      days,
      counts: {
        sent: items.filter((i) => !i.failed).length,
        edited: items.filter((i) => i.edited).length,
        failed: items.filter((i) => i.failed).length,
        replied: items.filter((i) => i.replies.length).length,
        held: held.length,
        queueFailed: queueFailed.length,
      },
      items,
      held,
      queueFailed,
    }
    return NextResponse.json(payload)
  } catch (e) {
    console.error("[autopilot/review] failed:", e)
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 })
  }
}
