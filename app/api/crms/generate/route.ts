import { NextResponse } from "next/server"
import { draftRelationshipMessage, readPrefs } from "@/lib/crmsDraft"

// Drafts a text for a Relationships card. The drafting engine (prompts, voice
// examples, text thread, Sonnet via lib/llm) lives in lib/crmsDraft.ts —
// shared with the warm text round since 2026-12-06; this route's requests and
// responses are unchanged.

export async function POST(request: Request) {
  try {
    const body = await request.json()
    const out = await draftRelationshipMessage(body)
    return NextResponse.json(out.body, { status: out.status })
  } catch (err) {
    console.error("crms/generate error:", err)
    return NextResponse.json({ error: "Failed to generate message" }, { status: 500 })
  }
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url)
  const phone = searchParams.get("phone")
  if (!phone) return NextResponse.json({ preferred_modality: null })

  const prefs = readPrefs()
  const norm = phone.replace(/\D/g, "").slice(-10)
  const pref = prefs[norm]
  return NextResponse.json({ preferred_modality: pref?.preferred_modality || null })
}
