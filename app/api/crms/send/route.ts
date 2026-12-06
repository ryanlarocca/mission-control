import { NextResponse } from "next/server"
import { sendRelationshipText } from "@/lib/crmsSend"

// Text a Relationships card: his cell through the CRMS sidecar, or the
// business-card line when the card has Card # on. The send path lives in
// lib/crmsSend.ts (shared with the warm text round since 2026-12-06); this
// route's requests and responses are unchanged.

export async function POST(request: Request) {
  try {
    const { id, phone, message } = await request.json()
    const out = await sendRelationshipText({ id, phone, message })
    return NextResponse.json(out.body, { status: out.status })
  } catch (err) {
    console.error("crms/send error:", err)
    return NextResponse.json({ success: false, error: "internal error" }, { status: 500 })
  }
}
