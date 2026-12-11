import { NextRequest } from "next/server"
import { getLeadsClient, isOwnedNumber, sendTelegramAlert } from "@/lib/leads"
import { dncListFields, markContactDnc } from "@/lib/dnc"
import { linkMailRecordToCluster, type MailMatchMethod } from "@/lib/mailMatch"
import { displayPhone, escHtml, letterFormLines, letterVersion, warmTag, warmTier } from "@/lib/scan"
import type { LetterForm, ScanPageSettings, ScanRecord } from "@/lib/scan"
import type { ScanEffects } from "@/lib/scanServer"
import { applyCheckback, applyCheckbackContact, ensureScanCard, markScanCardsDnc } from "@/lib/scanCard"

// The live side effects behind /api/scan/event and /api/scan/sweep (not a
// route: Next only serves route.ts files).

// The owner scanned the QR code printed on their own letter: a strong link
// (lib/mailMatch MailMatchMethod, lib/mailCredit STRONG_LINK_METHODS).
const AUTO_CODE: MailMatchMethod = "auto_code"

export function liveEffects(origin: string): ScanEffects {
  return {
    // Same alert path as every other alert about a person: the card already
    // linked to this letter is recorded as who the alert is about, so a
    // reply / "Draft:" to it reaches them (lib/alertSubject).
    alert: (text, lead) =>
      sendTelegramAlert(text, { about: lead ? { kind: "lead", leadId: lead.id, phone: lead.caller_phone } : null }),
    addDoNotContact: addScanOptOut,
    createLead: (record, form, settings) => createScanLead(origin, record, form, settings),
    // A scan makes a card (lib/scanCard, 2026-12-06) — real letters only.
    scanCard: (record, opts) => ensureScanCard(getLeadsClient(), record, opts),
    checkback: (record, when, now, opts) => applyCheckback(getLeadsClient(), record, when, now, opts),
    checkbackContact: (record, contact, now, opts) => applyCheckbackContact(getLeadsClient(), record, contact, now, { ...opts, isOwnedNumber }),
    markScanCardsDnc: record => markScanCardsDnc(getLeadsClient(), record.id),
    // The scanned stamp on the master list (migration 2026-12-10_master_list_scanned).
    markScanned: async record => {
      const { data, error } = await getLeadsClient().rpc("master_list_mark_scanned", { p_record: record.id })
      if (error) throw new Error(error.message)
      return typeof data === "number" ? data : 0
    },
    markCardDnc: async lead => (await markContactDnc(getLeadsClient(), lead.id, { addedBy: "system", reason: "took themselves off on their letter page" })).ok,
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
 * A checked letter form (lib/scan parseLetterForm) → a website-form lead
 * through the website form's own route (dedupe, vendor screen, the usual
 * alert, the call ladder when there is a phone, Follow Ups for an email-only
 * one), linked to this letter with mail_match_method 'auto_code'. The thank-
 * you email (only when they gave an email) goes out from the letter version's
 * own address (config/scan-page.json `email`, a send-as alias on
 * `email_mailbox`) with that version's line. Other rows of the same phone get
 * the link too, unless one of them was linked or unlinked by hand.
 */
async function createScanLead(origin: string, record: ScanRecord, form: LetterForm, settings: ScanPageSettings): Promise<{ ok: boolean; line: string; alerted: boolean }> {
  const secret = process.env.WEBSITE_FORM_SECRET?.trim()
  if (!secret) return { ok: false, alerted: false, line: "⚠️ WEBSITE_FORM_SECRET isn't set — no lead made." }
  const letterAddress = [record.site_address, record.site_city, ["CA", record.site_zip].filter(Boolean).join(" ")].filter(Boolean).join(", ") || null
  const address = form.building || letterAddress
  const street = (form.building || record.site_address || "").split(",")[0].trim() || null
  const version = letterVersion(record)
  const line = (version && settings.lines[version]) || settings.lines.B || null
  const warm = warmTier(record)
  const message = [warmTag(warm) ? `${warmTag(warm)} — January warm letter` : null, ...letterFormLines(form, record.site_address?.trim() || null)].filter(Boolean).join("\n")

  const { POST: websiteForm } = await import("@/app/api/leads/website-form/route")
  const res = await websiteForm(
    new NextRequest(new URL("/api/leads/website-form", origin), {
      method: "POST",
      headers: { "content-type": "application/json", "x-website-secret": secret },
      body: JSON.stringify({
        fullName: form.name,
        phone: form.phone ?? "",
        email: form.email ?? "",
        address,
        about: "sell",
        message,
        smsConsent: false,
        mailRecordId: record.id,
        letter: {
          kind: form.option,
          street,
          from: settings.email,
          mailbox: settings.email_mailbox,
          line: line ? displayPhone(line) : null,
          warm,
        },
      }),
    })
  )
  const j = (await res.json().catch(() => ({}))) as { ok?: boolean; leadId?: string; error?: string }
  const reach = escHtml([form.phone, form.email].filter(Boolean).join(" · "))
  if (!res.ok || !j.leadId) {
    return { ok: false, alerted: false, line: `⚠️ The lead wasn't made (${escHtml(j.error || `HTTP ${res.status}`)}) — reach them: ${escHtml(form.name)} · ${reach}` }
  }
  if (form.phone) {
    try {
      const sb = getLeadsClient()
      const { data: sibs } = await sb.from("leads").select("mail_match_method").eq("caller_phone", form.phone).in("mail_match_method", ["manual", "rejected"]).limit(1)
      if (!sibs?.length) await linkMailRecordToCluster(sb, { id: j.leadId, caller_phone: form.phone, email: form.email }, record.id, AUTO_CODE)
    } catch (e) {
      console.warn("[scan/event] cluster link failed:", e instanceof Error ? e.message : String(e))
    }
  }
  return { ok: true, alerted: true, line: "" }
}
