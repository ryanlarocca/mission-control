import { sidecarHeaders } from "@/lib/sidecar"
import { getLeadsClient, isOwnedNumber, sendTelegramAlert, sendTwilioSms, CARD_LINE, FORWARD_TO } from "@/lib/leads"
import { getCardLineFlag } from "@/lib/card-line"
import { PROD_BASE } from "@/lib/relationship-calls"
import { toE164Phone } from "@/lib/relationships"

// The one send path for a text to a Relationships card (moved here from
// app/api/crms/send/route.ts on 2026-12-06 so the warm text round can call it;
// the route is now a thin wrapper and behaves exactly as before).
//
// Proxies to the CRMS FDA sidecar on localhost:5799
// Sidecar handles iMessage → SMS fallback via AppleScript + chat.db error detection.
//
// Card # (2026-10-26): when `id` names a contact with use_card_line ON, the
// text goes through Twilio from the business-card line (408) 458-5442 instead
// — never from any other line, and never silently: a failure is a 502 AND a
// Telegram alert. No `id`, or the flag off → the sidecar path, unchanged.
//
// `route` (warm text round only): the caller already chose the number — "cell"
// = the sidecar, "card_line" = the business-card line — so the flag is not read.

const SIDECAR_URL = process.env.SIDECAR_URL || "http://localhost:5799"
const SIDECAR_TIMEOUT = 35000 // 35s — iMessage send + 5s error check + SMS fallback

export type TextRoute = "cell" | "card_line"
export interface SendResult { status: number; body: Record<string, unknown> }

// Telegram parse_mode:HTML rejects raw <, >, & in user-written text.
function esc(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
}

async function sendFromCardLine(id: string, phone: string, message: string): Promise<SendResult> {
  const to = toE164Phone(phone)
  if (!to) return { status: 400, body: { success: false, error: "not a valid US phone number" } }
  if (isOwnedNumber(to) || to === FORWARD_TO) {
    return { status: 400, body: { success: false, error: `${to} is one of our own numbers — not texting` } }
  }
  const { data: rel } = await getLeadsClient()
    .from("relationships")
    .select("name, status")
    .eq("id", id)
    .maybeSingle<{ name: string | null; status: string | null }>()
  if (rel?.status === "do_not_contact") {
    return { status: 409, body: { success: false, error: "contact is marked do-not-contact" } }
  }
  const who = rel?.name ? `${rel.name} (${to})` : to
  try {
    const out = await sendTwilioSms({
      to,
      body: message,
      preferredFrom: CARD_LINE,
      strictFrom: true,
      statusCallback: `${PROD_BASE}/api/crms/sms-status?rid=${encodeURIComponent(id)}`,
    })
    return { status: 200, body: { success: true, via: CARD_LINE, sid: out.sid } }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    console.error(`[crms/send] card-line text to ${to} failed:`, msg)
    await sendTelegramAlert(`⚠️ Card # text NOT sent to <b>${esc(who)}</b> from (408) 458-5442 — ${esc(msg)}`).catch(() => {})
    return { status: 502, body: { success: false, error: msg } }
  }
}

/** Send one text for a card. Never throws for send failures: the status + body are what /api/crms/send returns. */
export async function sendRelationshipText(input: { id?: unknown; phone?: unknown; message?: unknown; route?: TextRoute }): Promise<SendResult> {
  const { id, phone, message, route } = input
  if (!phone || !message) {
    return { status: 400, body: { error: "phone and message required" } }
  }

  // Do-not-contact: any lead row with this number flagged DNC, or the
  // number on the master suppression list (sms/all). Both send paths.
  try {
    const { checkContactDnc } = await import("@/lib/dnc")
    const dnc = await checkContactDnc(getLeadsClient(), { phone: String(phone) }, "sms")
    if (dnc.dnc) return { status: 409, body: { success: false, error: `Not texting — ${dnc.why}` } }
  } catch (e) {
    return { status: 503, body: { success: false, error: `DNC check failed — send blocked (${e instanceof Error ? e.message : String(e)})` } }
  }

  // Any trouble reading the flag → the sidecar path, exactly as before.
  let cardLine = false
  if (route) {
    cardLine = route === "card_line"
  } else if (typeof id === "string" && id) {
    try {
      cardLine = await getCardLineFlag(getLeadsClient(), id)
    } catch (e) {
      console.error("[crms/send] Card # flag check failed:", e instanceof Error ? e.message : String(e))
    }
  }
  if (cardLine) {
    if (typeof id !== "string" || !id) return { status: 400, body: { success: false, error: "card id required for the business-card line" } }
    return await sendFromCardLine(id, String(phone), String(message))
  }

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), SIDECAR_TIMEOUT)

  try {
    const res = await fetch(`${SIDECAR_URL}/send`, {
      method: "POST",
      headers: sidecarHeaders(),
      body: JSON.stringify({ phone, message }),
      signal: controller.signal,
    })
    clearTimeout(timeout)

    const data = await res.json()
    return { status: res.ok ? 200 : 500, body: data }
  } catch (fetchErr: unknown) {
    clearTimeout(timeout)
    const isAbort = fetchErr instanceof Error && fetchErr.name === "AbortError"
    return { status: 503, body: { success: false, error: isAbort ? "timeout" : "sidecar unavailable" } }
  }
}
