import { NextRequest, NextResponse } from "next/server"
import { getLeadsClient, clampOwedFollowup } from "@/lib/leads"
import { completeText, extractJsonObject, hasLlmKey, SONNET } from "@/lib/llm"
import { ryanNotes } from "@/lib/lead-notes"
import { pacificDate } from "@/lib/pacificDate"

export async function POST(
  request: NextRequest,
  ctx: { params: Promise<{ id: string }> }
) {
  const { id } = await ctx.params
  if (!id) return NextResponse.json({ error: "id required" }, { status: 400 })

  if (!hasLlmKey()) return NextResponse.json({ error: "ANTHROPIC_API_KEY not set" }, { status: 500 })

  let notes = ""
  try {
    const body = await request.json()
    // Ryan's text only — the skip-trace block's "since 1992" dates are not
    // follow-up timing (lib/lead-notes).
    notes = typeof body.notes === "string" ? ryanNotes(body.notes) ?? "" : ""
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 })
  }

  if (!notes) return NextResponse.json({ cleared: true })

  const today = pacificDate()
  const prompt = `Today is ${today}. A real estate agent wrote the following notes about a lead:

"${notes}"

Extract a recommended follow-up date and reason if the notes mention a specific timeframe or cadence (e.g. "every 6 months", "call next week", "follow up in 3 months", "check back in spring").

Rule 0 — the agent's own promise wins. If the notes say the agent committed to send or do something for the lead ("told him I'd send a price", "I'll text her an offer", "need to get him comps", "said I'd get back to them this week"), the date is TOMORROW (today + 1) regardless of any other timing in the notes, and the reason names the deliverable first, then quotes the note ("Send him the price — 'told him I'd send a price'"). One exception: if the agent said he would do it the same day ("this afternoon", "tonight", "later today"), the date is TODAY and the reason quotes that timing. Never add days "to confirm receipt". Tomorrow is the next calendar day, weekends included.

Respond with ONLY a JSON object — no markdown, no explanation:
{ "date": "YYYY-MM-DD", "reason": "short reason phrase" }

If no follow-up timeframe is mentioned, respond with:
{ "date": null, "reason": null }`

  let content = ""
  try {
    const out = await completeText({ model: SONNET, prompt, maxTokens: 200, thinking: false, tag: "[extract-followup]" })
    content = extractJsonObject(out.text)
  } catch (e) {
    return NextResponse.json({ error: `model call failed: ${e instanceof Error ? e.message : String(e)}` }, { status: 502 })
  }

  let date: string | null = null
  let reason: string | null = null
  try {
    const parsed = JSON.parse(content) as { date?: string | null; reason?: string | null }
    date = parsed.date && /^\d{4}-\d{2}-\d{2}$/.test(parsed.date) ? parsed.date : null
    reason = typeof parsed.reason === "string" && parsed.reason.trim() ? parsed.reason.trim() : null
  } catch {
    return NextResponse.json({ error: "model parse error", raw: content }, { status: 502 })
  }

  if (!date) return NextResponse.json({ date: null, reason: null })

  // Owed clamp (BRIEF_OWED_FOLLOWUP_NEXT_DAY_2026-10-14) — same hard guard
  // as the call + email paths, keyed to the `today` the prompt saw. "told him
  // I'd send a price" comes due tomorrow even if the model padded it.
  const clamped = clampOwedFollowup(date, reason, today)
  date = clamped.date
  reason = clamped.reason

  const sb = getLeadsClient()
  const { error } = await sb.from("leads").update({
    recommended_followup_date: date,
    followup_reason: reason,
  }).eq("id", id)

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  return NextResponse.json({ date, reason })
}
