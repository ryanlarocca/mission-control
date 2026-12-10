import { describe, expect, it } from "vitest"
import { warmRefCode } from "../scripts/inbox-agent/leadmatch.mjs"
import * as mailModule from "../scripts/inbox-agent/leadmail.mjs"
import { buildWarmEmailLead, leadEmailAlertText, SYNC_MAILBOX_LINE } from "@/lib/leadEmailSync"
import { buildLeadIndex } from "../scripts/inbox-agent/leadmatch.mjs"
import type { SyncMessage } from "@/lib/relationshipEmailSync"

// Warm letter email to ryan@ (Ryan 12-9): the warm page's Email button puts "(letter <code>)" in the subject.
// Every name and address below is made up.

describe("warm letter email", () => {
  it("reads the code from the subject, only in the page's shape", () => {
    expect(warmRefCode("About 12 Sample St (letter w27vipt)")).toBe("w27vipt")
    expect(warmRefCode("Re: About 12 Sample St (Letter AB3CDEF)")).toBe("ab3cdef")
    expect(warmRefCode("About 12 Sample St")).toBeNull()
    expect(warmRefCode("(letter abc)")).toBeNull()
    expect(warmRefCode(null)).toBeNull()
  })

  it("the inbox agent sends a warm letter's email on even from a sender on no card", () => {
    const index = buildLeadIndex([])
    const rows = [
      { gmail_id: "g1", thread_id: "t1", mailbox: "ryan@lrghomes.com", kind: "personal", internal_date: "2026-12-09T20:00:00Z", sender: "new.person@example.com", subject: "About 12 Sample St (letter w27vipt)" },
      { gmail_id: "g2", thread_id: "t2", mailbox: "ryan@lrghomes.com", kind: "personal", internal_date: "2026-12-09T20:00:00Z", sender: "stranger@example.com", subject: "About 12 Sample St" },
    ]
    const out = mailModule.leadInboundCandidates(rows, { index, sinceIso: "2026-12-01T00:00:00Z", mailbox: "ryan@lrghomes.com" })
    expect(out.map((c: { gmailId: string }) => c.gmailId)).toEqual(["g1"])
  })

  const msg: SyncMessage = { gmailId: "g1", threadId: "t1", direction: "inbound", at: "2026-12-09T20:00:00Z", from: "New.Person@Example.com", to: ["ryan@lrghomes.com"], subject: "About 12 Sample St (letter w27vipt)", text: "Hi Ryan, got your letter. Call me.", failedRecipient: null }
  const warm = { id: "rec-1", campaign_id: "camp-w", tier: "VIP" as const, test: false, name: "Pat", address: "12 Sample St, Sampletown" }

  it("a new card: inbound email lead on the ryan@ line, linked to the letter, tagged WARM LEAD (VIP)", () => {
    const row = buildWarmEmailLead(msg, warm, "g1:warm")
    expect(row).toMatchObject({ lead_type: "email", twilio_number: SYNC_MAILBOX_LINE, status: "new", name: "Pat", email: "new.person@example.com", source: "WARM-JAN-2027", mail_record_id: "rec-1", mail_match_method: "auto_code", campaign_id: "camp-w", gmail_message_id: "g1:warm", gmail_thread_id: "t1" })
    expect(String(row.message).split("\n")[0]).toBe("🔥 WARM LEAD (VIP) — emailed about their January warm letter")
  })

  it("the alert says WARM LEAD (VIP / plain), and TEST while it's a test letter", () => {
    const p = { name: "Pat", property_address: "12 Sample St", source: "WARM-JAN-2027", phone: null }
    expect(leadEmailAlertText(p, msg, "hi", { warm: "VIP" }).split("\n")[0]).toBe("<b>🔥 WARM LEAD (VIP)</b> · 📧 <b>Email from a lead</b> (ryan@)")
    expect(leadEmailAlertText(p, msg, "hi", { warm: "WARM", test: true }).split("\n")[0]).toBe("TEST · <b>🔥 WARM LEAD</b> · 📧 <b>Email from a lead</b> (ryan@)")
    expect(leadEmailAlertText(p, msg, "hi").split("\n")[0]).toBe("📧 <b>Email from a lead</b> (ryan@)")
  })
})
