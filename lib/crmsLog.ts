import { getLeadsClient } from "@/lib/leads"
import { markDraftSent } from "@/lib/reply/record"
import { CADENCE, cadenceDaysFor } from "@/lib/relationships"

// Logs an outreach touch (moved here from app/api/crms/log/route.ts on
// 2026-12-06 so the warm text round logs a send exactly the way the tab does;
// the route is now a thin wrapper and behaves exactly as before).
//
// Inserts one row into `relationship_touches`
// (replaces the BoB "Log" tab) and, on a "sent", advances the contact's
// cadence clock; on a "skipped", snoozes the contact one full cadence
// period for its tier (A 30d / B 45d / C 60d / D 365d) — so a skip resets
// the follow-up clock like a contact would, without counting as one
// (last_contacted_at and the touch stats are untouched; 2026-10-27, Ryan:
// "it doesn't count as a contact but I want it to reset their follow up
// cadence like a contact"). Before that a skip was a 24h snooze.

export interface LogTouchInput {
  id?: unknown
  modality?: unknown
  message?: unknown
  action?: unknown
  tier?: unknown
  category?: unknown
  generatedMessage?: unknown
  wasEdited?: unknown
  note?: unknown
  draftId?: unknown
  twilioNumber?: unknown
}
export interface LogTouchResult {
  status: number
  body: Record<string, unknown>
  /** The new relationship_touches id — only read when the caller asks (returnTouchId). */
  touchId?: string | null
}

export async function logRelationshipTouch(input: LogTouchInput, opts: { returnTouchId?: boolean } = {}): Promise<LogTouchResult> {
  const {
    id, modality, message, action, tier, category, generatedMessage, wasEdited, note, draftId, twilioNumber,
  } = input

  if (!id || typeof id !== "string") {
    return { status: 400, body: { error: "id required" } }
  }

  const supabase = getLeadsClient()
  let logAppended = true
  let lastContactedWritten: boolean | null = null
  let snoozeWritten: boolean | null = null
  let notes: string | null = null
  let touchId: string | null = null

  // Append-only touch row. generated_message (original AI draft) + was_edited
  // feed the generate route's voice few-shot and future voice-learning.
  // twilio_number (Card #, 2026-10-26): the Twilio line a text went out on —
  // only written when /api/crms/send reported one, so a sidecar send's
  // insert is unchanged.
  const row = {
    relationship_id: id,
    modality: modality ?? null,
    action: action ?? null,
    message: typeof message === "string" ? message : null,
    generated_message: typeof generatedMessage === "string" ? generatedMessage : null,
    was_edited: wasEdited === true ? true : wasEdited === false ? false : null,
    tier_at_touch: tier ?? null,
    category_at_touch: category ?? null,
    ...(typeof twilioNumber === "string" && /^\+\d{10,15}$/.test(twilioNumber) ? { twilio_number: twilioNumber } : {}),
  }
  if (opts.returnTouchId) {
    const ins = await supabase.from("relationship_touches").insert(row).select("id").maybeSingle<{ id: string }>()
    if (ins.error) {
      console.error("Failed to insert relationship_touch:", ins.error)
      logAppended = false
    } else {
      touchId = ins.data?.id ?? null
    }
  } else {
    const ins = await supabase.from("relationship_touches").insert(row)
    if (ins.error) {
      console.error("Failed to insert relationship_touch:", ins.error)
      logAppended = false
    }
  }

  if (action === "sent" && typeof draftId === "string" && draftId.trim() && typeof message === "string") {
    // Reply Planner: link the send to the reply_drafts row it came from.
    await markDraftSent(draftId.trim(), { subject: null, body: message })
  }

  if (action === "sent") {
    // last_contacted_at drives cadence — CRITICAL.
    const upd = await supabase
      .from("relationships")
      .update({ last_contacted_at: new Date().toISOString() })
      .eq("id", id)
    lastContactedWritten = !upd.error
    if (upd.error) console.error("Failed to update last_contacted_at:", upd.error)
  }

  // Call notes (2026-08-21, Ryan: "sometimes I just call the relationship
  // and there's no way to log the data from that call"). A dated line is
  // appended to the contact's notes so it survives into enrichment +
  // message generation, not just the touch log.
  if (typeof note === "string" && note.trim()) {
    const { data: cur } = await supabase.from("relationships").select("notes").eq("id", id).single()
    const stamp = new Date().toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "America/Los_Angeles" })
    const line = `[${stamp} ${modality === "call" ? "call" : "note"}] ${note.trim()}`
    const prev = String(cur?.notes ?? "").trim()
    notes = prev ? `${prev}\n\n${line}` : line
    const upd = await supabase.from("relationships").update({ notes, enriched_at: new Date().toISOString() }).eq("id", id)
    if (upd.error) { console.error("Failed to append call note:", upd.error); notes = null }
  }

  if (action === "skipped") {
    // Snooze for one cadence period of the contact's tier. The tier comes
    // from the row (the client's copy can be stale), falling back to the
    // body, then to the C cadence.
    const { data: cur } = await supabase.from("relationships").select("tier, category, ladder").eq("id", id).single()
    const t = String(cur?.tier ?? tier ?? "C").trim().toUpperCase()
    const days = cadenceDaysFor(cur?.category, t, cur?.ladder) ?? CADENCE[t] ?? CADENCE.C
    const until = new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString()
    const upd = await supabase.from("relationships").update({ snooze_until: until }).eq("id", id)
    snoozeWritten = !upd.error
    if (upd.error) console.error("Failed to write snooze:", upd.error)
  }

  // A "sent" that failed to record last_contacted_at would keep the contact
  // re-appearing in the queue — surface it as a 500 so the UI can react.
  if (action === "sent" && lastContactedWritten === false) {
    return {
      status: 500,
      body: { ok: false, logAppended, lastContactedWritten, error: "Failed to write last_contacted_at" },
      touchId,
    }
  }

  return { status: 200, body: { ok: true, logAppended, lastContactedWritten, snoozeWritten, notes }, touchId }
}
