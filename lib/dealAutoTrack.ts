// A deal an agent sends lands on the deal tracker by itself (Ryan 2026-12-06:
// "If an agent sends me a deal, it should just pop into our deal tracker").
// Thin wrapper over the existing createDeal: it only adds the two checks the
// manual form never needed — a real street address, and "is this street
// already being tracked". Never throws: the alert must go out regardless.
import type { SupabaseClient } from "@supabase/supabase-js"
import { ACTIVE_STATES, streetKeyFor, type DealChannel, type TrackedDeal } from "@/lib/dealTracker"
import { createDeal } from "@/lib/dealTrackerDb"

export interface AutoTrackInput {
  address: string | null | undefined
  contactName: string | null | undefined
  relationshipId?: string | null
  contactPhone?: string | null
  contactEmail?: string | null
  channel: Extract<DealChannel, "email" | "line">
  gmailThreadId?: string | null
  mailbox?: string | null
  twilioLine?: string | null
  /** their message, and when it arrived */
  text: string
  at?: string | Date
  /** where it came from, e.g. "agent-email" / "agents-line" (max 40 chars) */
  source: string
}

export type AutoTrackResult =
  | { status: "created"; deal: TrackedDeal; passedBefore: number }
  | { status: "exists"; dealId: string; address: string }
  | { status: "skipped"; reason: string }

/** One line for the Telegram alert. Pure. */
export function autoTrackLine(r: AutoTrackResult): string {
  if (r.status === "created") return `📌 Added to the deal tracker${r.passedBefore ? ` (you passed on this street ${r.passedBefore === 1 ? "once" : `${r.passedBefore} times`} before)` : ""}.`
  if (r.status === "exists") return "📌 Already on the deal tracker."
  return ""
}

export async function autoTrackDeal(sb: SupabaseClient, input: AutoTrackInput, now: Date = new Date()): Promise<AutoTrackResult> {
  try {
    const address = String(input.address ?? "").trim()
    const key = streetKeyFor(address)
    // A teaser ("a fourplex in Willow Glen") has no street number: nothing to
    // key a deal on, and nothing to match later messages against.
    if (!address || !key) return { status: "skipped", reason: "no street address" }
    const name = String(input.contactName ?? "").trim() || input.contactEmail || input.contactPhone || ""
    if (!name) return { status: "skipped", reason: "no contact" }
    const { data: open, error } = await sb.from("tracked_deals").select("id, address").eq("street_key", key).in("state", [...ACTIVE_STATES]).limit(1)
    if (error) return { status: "skipped", reason: `lookup failed: ${error.message}` }
    if (open?.length) return { status: "exists", dealId: String(open[0].id), address: String(open[0].address ?? address) }
    const at = input.at ? new Date(input.at).toISOString() : now.toISOString()
    const raw: Record<string, unknown> = {
      address,
      contact_name: name,
      channel: input.channel,
      state: "your_move", // they sent it: the next move is his
      last_msg_at: at,
      last_msg_from: "them",
      last_msg_text: input.text,
      source: input.source,
    }
    if (input.relationshipId) raw.relationship_id = input.relationshipId
    if (input.contactPhone) raw.contact_phone = input.contactPhone
    if (input.contactEmail) raw.contact_email = input.contactEmail
    if (input.gmailThreadId) raw.gmail_thread_id = input.gmailThreadId
    if (input.mailbox) raw.mailbox = input.mailbox
    if (input.twilioLine) raw.twilio_line = input.twilioLine
    let out = await createDeal(sb, raw, "system", now)
    // A phone the tracker can't parse must not cost the deal: retry without it.
    if (!out.ok && /contact_phone/.test(out.error ?? "")) { delete raw.contact_phone; out = await createDeal(sb, raw, "system", now) }
    if (!out.ok || !out.deal) return { status: "skipped", reason: out.error ?? "create failed" }
    return { status: "created", deal: out.deal, passedBefore: out.passedBefore.length }
  } catch (e) {
    return { status: "skipped", reason: e instanceof Error ? e.message : String(e) }
  }
}
