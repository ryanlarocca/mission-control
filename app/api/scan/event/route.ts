import { NextRequest, NextResponse } from "next/server"
import { waitUntil } from "@vercel/functions"
import { getLeadsClient, normalizeE164, sendTelegramAlert } from "@/lib/leads"
import { dncListFields } from "@/lib/dnc"
import { linkMailRecordToCluster, type MailMatchMethod } from "@/lib/mailMatch"
import { escHtml } from "@/lib/scan"
import type { IncomingEvent, ScanRecord } from "@/lib/scan"
import { recordScanEvents, supabaseScanStore, websiteSecretOk, type ScanEffects } from "@/lib/scanServer"

// POST /api/scan/event — what a visitor did on the letter page (and the rest
// of lrghomes.com while the browser remembers the code). Shared contract in
// briefs/BRIEF_MF_JAN27_LIST_AND_SCAN_PAGE_2026-12-03.md. Public path in
// middleware.ts; auth = x-website-secret. Always 204 once authorized: an
// unknown code, a bad body or a bot stores nothing. The events are written
// before answering; alerts, the do-not-contact write and the lead run in
// waitUntil so the website's function isn't kept waiting.
export const dynamic = "force-dynamic"
export const maxDuration = 60

const NO_CONTENT = () => new NextResponse(null, { status: 204 })

export async function POST(request: NextRequest) {
  if (!websiteSecretOk(request.headers)) return NextResponse.json({ error: "unauthorized" }, { status: 401 })
  let body: unknown = null
  try {
    body = await request.json()
  } catch {
    return NO_CONTENT()
  }
  try {
    const sb = getLeadsClient()
    const out = await recordScanEvents(supabaseScanStore(sb), body, liveEffects(request))
    waitUntil(out.effects.catch(e => console.error("[scan/event] side effects failed:", e instanceof Error ? e.message : String(e))))
  } catch (e) {
    console.error("[scan/event] failed:", e instanceof Error ? e.message : String(e))
  }
  return NO_CONTENT()
}

const OPTION_WORDS: Record<string, string> = { number: "asked for a number", curious: "just curious" }

// Task 1 (cloud/mf-jan27-second-list) adds "auto_code" to MailMatchMethod and
// STRONG_LINK_METHODS in lib/mailMatch.ts / lib/mailCredit.ts. Until both
// branches are merged the union doesn't list it, hence the cast.
const AUTO_CODE = "auto_code" as string as MailMatchMethod

function liveEffects(request: NextRequest): ScanEffects {
  return {
    // Same alert path as every other alert about a person: the card already
    // linked to this letter is recorded as who the alert is about, so a
    // reply / "Draft:" to it reaches them (lib/alertSubject).
    alert: (text, lead) =>
      sendTelegramAlert(text, { about: lead ? { kind: "lead", leadId: lead.id, phone: lead.caller_phone } : null }),
    addDoNotContact: addScanOptOut,
    createLead: (record, event) => createScanLead(request, record, event),
  }
}

/**
 * The building + mailing address onto the do-not-contact list, with the same
 * fields markContactDnc writes for a phone / text opt-out (dncListFields).
 * The dnc_list trigger copies it to the master `suppression` list. No card is
 * attached (source_lead_id null): we don't know who held the phone, so their
 * phone number isn't blocked — the alert says when a card exists.
 */
async function addScanOptOut(record: ScanRecord): Promise<{ ok: boolean; line: string }> {
  const sb = getLeadsClient()
  const fields = dncListFields(record, null, null)
  let q = sb.from("dnc_list").select("id")
  q = record.parcel_number
    ? q.eq("parcel_number", record.parcel_number)
    : q.eq("site_address", record.site_address ?? "").eq("mail_address", record.mail_address ?? "")
  const { data: has } = await q.limit(1)
  if (has && has.length) return { ok: true, line: "🚫 Already on the do-not-contact list." }
  const { error } = await sb.from("dnc_list").insert({
    ...fields,
    source_lead_id: null,
    reason: "scan-page: asked on the letter page to be taken off the list",
    added_by: "system",
  })
  if (error) {
    console.error("[scan/event] dnc_list insert failed:", error.message)
    return { ok: false, line: `⚠️ Couldn't add them to the do-not-contact list (${escHtml(error.message)}) — add the building by hand.` }
  }
  return { ok: true, line: "🚫 Building and mailing address added to the do-not-contact list." }
}

/**
 * form_submit → a website-form lead through the website form's own route
 * (dedupe, vendor screen, first text, ladder, the usual alert with the Call
 * button and reminders), linked to this letter with mail_match_method
 * 'auto_code'. Other rows of the same phone get the link too, unless one of
 * them was linked or unlinked by hand.
 */
async function createScanLead(request: NextRequest, record: ScanRecord, event: IncomingEvent): Promise<{ ok: boolean; line: string; alerted: boolean }> {
  const d = event.detail ?? {}
  const rawPhone = typeof d.phone === "string" ? d.phone.trim().slice(0, 40) : ""
  const phone = normalizeE164(rawPhone)
  if (!phone) {
    return { ok: false, alerted: false, line: rawPhone ? `⚠️ Couldn't read the phone number "${escHtml(rawPhone)}" — no lead made.` : "⚠️ No phone number on the form — no lead made." }
  }
  const secret = process.env.WEBSITE_FORM_SECRET?.trim()
  if (!secret) return { ok: false, alerted: false, line: "⚠️ WEBSITE_FORM_SECRET isn't set — no lead made." }
  const name = (typeof d.name === "string" && d.name.trim()) || record.printed_name || record.owner_name || "Letter page visitor"
  const address = [record.site_address, record.site_city, ["CA", record.site_zip].filter(Boolean).join(" ")].filter(Boolean).join(", ") || null
  const option = typeof d.option === "string" ? OPTION_WORDS[d.option] ?? d.option : null
  const note = typeof d.note === "string" ? d.note.trim().slice(0, 800) : ""
  const message = [`From the letter's QR page${option ? ` (${option})` : ""}.`, note].filter(Boolean).join(" ")

  const { POST: websiteForm } = await import("@/app/api/leads/website-form/route")
  const res = await websiteForm(
    new NextRequest(new URL("/api/leads/website-form", request.nextUrl.origin), {
      method: "POST",
      headers: { "content-type": "application/json", "x-website-secret": secret },
      body: JSON.stringify({ fullName: name, phone, address, about: "sell", message, smsConsent: d.sms_consent === true, mailRecordId: record.id }),
    })
  )
  const j = (await res.json().catch(() => ({}))) as { ok?: boolean; leadId?: string; error?: string }
  if (!res.ok || !j.leadId) {
    return { ok: false, alerted: false, line: `⚠️ The lead wasn't made (${escHtml(j.error || `HTTP ${res.status}`)}) — call them: ${escHtml(phone)}` }
  }
  try {
    const sb = getLeadsClient()
    const { data: sibs } = await sb.from("leads").select("mail_match_method").eq("caller_phone", phone).in("mail_match_method", ["manual", "rejected"]).limit(1)
    if (!sibs?.length) await linkMailRecordToCluster(sb, { id: j.leadId, caller_phone: phone, email: null }, record.id, AUTO_CODE)
  } catch (e) {
    console.warn("[scan/event] cluster link failed:", e instanceof Error ? e.message : String(e))
  }
  return { ok: true, alerted: true, line: "" }
}
