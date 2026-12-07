import { NextResponse } from "next/server"
import {
  CAMPAIGN_MAP,
  FORWARD_TO,
  OFFICE_NUMBERS,
  OUTBOUND_TWILIO_NUMBER,
  RESET_TO_NEW_SUFFIX,
  JACKIE_LINES,
  SOURCE_OVERRIDE_NUMBERS,
  WEBSITE_NUMBER,
  resolveIntakeStatus,
  dedupeClusterStamps,
  getCampaignSource,
  getLeadsClient,
  isOwnedNumber,
  type LeadStatus,
  parseTwilioBody,
  sendTelegramAlert,
} from "@/lib/leads"
import { isAnonymousCaller } from "@/lib/anonymous"
import { personPhoneFor } from "@/lib/leadPhones"
import { describeContact, isOfficeLine, openInboundCallTouch, resolveOfficeCaller } from "@/lib/office-inbound"
import { PROD_BASE, twimlAttr } from "@/lib/relationship-calls"
import { callerHistory, getJackieFlip, isKnownCaller, jackieDialTwiml, type CallerHistory } from "@/lib/jackie"
import { contactAlertLines } from "@/lib/contactAlert"
import { scoreLeadSpam, spamAlertLines, spamReviewColumns, type SpamScore } from "@/lib/lead-spam"

// TwiML voice webhook for LRG Homes Twilio numbers.
// Flow: log the lead row, then return Dial TwiML so Ryan's cell rings with
// the Twilio number as caller ID. The brief originally specified
// fire-and-forget for the Supabase insert + Telegram alert "so the caller
// hears ringing immediately" — but in Vercel serverless the function gets
// terminated when the response is flushed, so the insert silently dropped
// for some calls (Telegram fired, Supabase row missing). We now AWAIT the
// insert before responding. Adds ~150ms to TwiML latency, which is
// imperceptible to the caller. Telegram stays fire-and-forget after the
// response since it's not load-bearing for the data layer.

// `record="record-from-answer-dual"` records both legs of the live call (silently —
// disclosure TwiML will be added later as a separate change). When the
// recording is ready Twilio fires `recordingStatusCallback`, which hits the
// same endpoint used for voicemails — that handler attaches recording_url +
// triggers Whisper + AI triage. The absolute URL is required because Twilio
// can't resolve relative URLs on a recordingStatusCallback.
const RECORDING_CALLBACK_URL =
  "https://mission-control-three-chi.vercel.app/api/leads/voice/recording"

// `screenLeadId` (NOO Q4 lines, 2026-10-27): Ryan's leg runs a press-1
// screen (/api/leads/voice/screen) before it connects. A declined or busy
// call is picked up by his carrier voicemail, which Twilio counts as
// answered — the screen is how no-answer tells that apart from Ryan, so
// the caller still gets the Jackie coin flip.
// A screened call is NOT recorded from answer — that would capture the
// screen + his carrier greeting on a decline. The screen starts the
// recording itself once he presses a key.
//
// `leadId` names the intake row on the recording callback. Twilio's
// recordingStatusCallback carries CallSid but no From/To, so without it the
// recording handler can't find the row (Maryam Norton, 2026-11-04: an
// 11-minute answered call recorded but never attached or transcribed).
function buildTwiml(
  callerId: string,
  screen: { leadId: string; callSid: string } | null = null,
  leadId: string | null = null,
): string {
  if (!screen) {
    const recordingCallback = twimlAttr(
      leadId ? `${RECORDING_CALLBACK_URL}?leadId=${encodeURIComponent(leadId)}` : RECORDING_CALLBACK_URL,
    )
    return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Dial timeout="12" action="/api/leads/voice/no-answer" method="POST" callerId="${callerId}" record="record-from-answer-dual" recordingStatusCallback="${recordingCallback}" recordingStatusCallbackMethod="POST">
    <Number>${FORWARD_TO}</Number>
  </Dial>
</Response>`
  }
  const lead = `leadId=${encodeURIComponent(screen.leadId)}`
  const screenUrl = twimlAttr(`${PROD_BASE}/api/leads/voice/screen?${lead}&callSid=${encodeURIComponent(screen.callSid)}`)
  const action = twimlAttr(`/api/leads/voice/no-answer?screened=1&${lead}`)
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Dial timeout="12" action="${action}" method="POST" callerId="${callerId}">
    <Number url="${screenUrl}" method="POST">${FORWARD_TO}</Number>
  </Dial>
</Response>`
}

// Office-line call that resolved to a Relationships contact: same Dial, but
// the outcome + recording thread to the Relationships pipeline via the
// touch id (brief: BRIEF_OFFICE_LINE_INBOUND_2026-09-24).
function buildRelationshipTwiml(callerId: string, touchId: string): string {
  const q = `?touchId=${encodeURIComponent(touchId)}`
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Dial timeout="12" action="${PROD_BASE}/api/crms/call/inbound${q}" method="POST" callerId="${callerId}" record="record-from-answer-dual" recordingStatusCallback="${PROD_BASE}/api/crms/call/recording${q}" recordingStatusCallbackMethod="POST">
    <Number>${FORWARD_TO}</Number>
  </Dial>
</Response>`
}

export async function POST(request: Request) {
  let twilioNumber = FORWARD_TO
  let callerPhone = ""
  let callSid: string | null = null
  try {
    const body = await request.text()
    const params = parseTwilioBody(body)
    twilioNumber = params.get("To") || FORWARD_TO
    callerPhone = params.get("From") || ""
    callSid = params.get("CallSid") || null
  } catch (e) {
    console.error("[voice] Failed to parse Twilio body:", e)
  }
  // A call from a lead's best number (lib/leadPhones) lands on their card.
  if (callerPhone) callerPhone = await personPhoneFor(getLeadsClient, callerPhone)

  // A call whose caller ID is one of OUR OWN Twilio numbers is the system
  // dialing itself — most often the outbound caller-ID leg reaching another
  // LRG line. Still return the Dial TwiML so the call connects, but never
  // write a lead row: on 2026-09-03 a self-call logged three phantom "leads"
  // whose transcripts were our own voicemail greeting.
  // Ryan's own cell is an "owned" number (below), so it never gets a lead
  // row and used to ring itself — his carrier voicemail answered (10-27).
  // On a Jackie line, a test-number cell goes straight to Jackie instead:
  // no card, no ring, her production script (no coach mode).
  if (callerPhone === FORWARD_TO && JACKIE_LINES.has(twilioNumber)) {
    try {
      const flip = await getJackieFlip(getLeadsClient())
      if ((flip.force_numbers ?? []).includes(callerPhone)) {
        return new NextResponse(
          jackieDialTwiml({ tags: { line: CAMPAIGN_MAP[twilioNumber] ?? twilioNumber }, action: `${PROD_BASE}/api/voice-test/after` }),
          { headers: { "Content-Type": "text/xml" } },
        )
      }
    } catch (e) {
      console.error("[voice] Jackie test-number check failed:", e)
    }
  }

  if (callerPhone && isOwnedNumber(callerPhone)) {
    console.warn(`[voice] self-originated call from our own number ${callerPhone} -> ${twilioNumber}; dialing without logging a lead`)
    return new NextResponse(buildTwiml(twilioNumber), {
      headers: { "Content-Type": "text/xml" },
    })
  }

  // A Personal contact (Ryan's girlfriend, family, friends) calling one of the
  // lines is never a lead — ring Ryan, log nothing (2026-11-05: a personal
  // contact had become a 6-row mailer "lead"). One indexed lookup; any error
  // falls through to the normal path.
  if (callerPhone && !isAnonymousCaller(callerPhone)) {
    try {
      const { data: personal } = await getLeadsClient()
        .from("relationships")
        .select("id")
        .eq("category", "Personal")
        .eq("phone", callerPhone)
        .limit(1)
      if (personal && personal.length > 0) {
        console.warn(`[voice] call from a Personal contact ${callerPhone} -> ${twilioNumber}; dialing without logging a lead`)
        return new NextResponse(buildTwiml(twilioNumber), { headers: { "Content-Type": "text/xml" } })
      }
    } catch (e) {
      console.error("[voice] personal-contact check failed:", e)
    }
  }

  // Office lines (the business card): Relationships → Leads → new
  // Relationships contact. A caller who resolves to a contact never gets a
  // lead row; the call is recorded/transcribed onto their card instead.
  // Anonymous caller ID can't key a contact, so it falls through to the
  // Leads path below like before.
  if (callerPhone && isOfficeLine(twilioNumber) && !isAnonymousCaller(callerPhone)) {
    try {
      const sb = getLeadsClient()
      const who = await resolveOfficeCaller(sb, callerPhone)
      if (who.kind === "relationship") {
        const touchId = await openInboundCallTouch(sb, who, callSid)
        await sendTelegramAlert(`📲 Business card line call — ${describeContact(who)} — ${callerPhone}`, {
          about: { kind: "relationship", relationshipId: who.id, phone: callerPhone, line: "office" },
        })
        if (touchId) {
          return new NextResponse(buildRelationshipTwiml(twilioNumber, touchId), {
            headers: { "Content-Type": "text/xml" },
          })
        }
        // Touch insert failed: still connect the call on the plain Dial so
        // Ryan's cell rings; the recording just won't have a home.
        console.error(`[voice] office-line touch missing for ${callerPhone}; dialing without a touch`)
        return new NextResponse(buildTwiml(twilioNumber), { headers: { "Content-Type": "text/xml" } })
      }
    } catch (e) {
      console.error("[voice] office-line resolve threw; falling back to lead intake:", e)
    }
  }

  // This call's intake row — threaded to the press-1 screen + no-answer on
  // the NOO Q4 lines.
  let intakeLeadId: string | null = null
  if (callerPhone) {
    const source = getCampaignSource(twilioNumber)
    const isOffice = isOfficeLine(twilioNumber)
    // The website line gets its own source_type and NO automatic drip — a
    // caller off lrghomes.com may be an agent or a curious visitor, not a
    // seller (Ryan, 2026-10-27). Everything else (MFM-A/B, outbound
    // callback) stays on direct-mail.
    const isWebsite = twilioNumber === WEBSITE_NUMBER
    // A callback to the outbound caller-ID number is a lead responding to
    // outreach Ryan already started by hand — not a fresh direct-mail
    // lead. It must NOT get a fresh drip stamp. Office/admin lines
    // (OFFICE_NUMBERS) get the same treatment.
    const isOutboundCallback =
      twilioNumber === OUTBOUND_TWILIO_NUMBER || OFFICE_NUMBERS.has(twilioNumber)
    // Blocked / withheld caller ID — every such call arrives as the same
    // placeholder ("Anonymous" etc.), so it's NOT a usable contact key.
    const isAnon = isAnonymousCaller(callerPhone)
    // Fake-lead score — assigned inside the try once `existingRow` is
    // known, and read again at the Telegram alert below (outside the try),
    // so it has to be declared out here.
    let spam: SpamScore | null = null
    // Who this is, for the Telegram alert and the DNC carry-over — the same
    // lookup Jackie routes on (lib/jackie callerHistory), so "Repeat caller"
    // and "goes to your voicemail, not Jackie" always agree. Null for a
    // withheld number, or when the lookup failed (the alert falls back to
    // whether this number has an earlier row).
    let history: CallerHistory | null = null
    let hasPriorRow = false
    // §6 (2026-10-21): a returning caller on a NOO Q4 line was reset to New —
    // read again at the Telegram alert below.
    let resetToNew = false
    // AWAIT the insert — must complete before the function exits.
    try {
      const sb = getLeadsClient()

      // For a known number, look up the most recent inbound row for this
      // caller (no time window) so the new event row inherits the cluster's
      // identity: lifecycle status (parked nurture / contacted / active
      // leads stay in their lifecycle bucket), source / source_type (cluster
      // stays in its original campaign), and drip_campaign_type (the drip
      // engine queries on drip_campaign_type IS NOT NULL — a second row for
      // the same lead would double-fire touches).
      //
      // SKIP this for anonymous callers — they all share one placeholder
      // value, so inheriting would cross-contaminate unrelated people's
      // status / source / drip stamp.
      const [{ data: existingRows }, knownAs] = isAnon
        ? [{ data: null }, null]
        : await Promise.all([
            sb
              .from("leads")
              .select("id, source, source_type, drip_campaign_type, status, campaign_id")
              .eq("caller_phone", callerPhone)
              .not("twilio_number", "is", null)
              .order("created_at", { ascending: false })
              .limit(1),
            callerHistory(sb, callerPhone, null).catch((e) => {
              console.warn("[voice] caller history failed:", e instanceof Error ? e.message : String(e))
              return null
            }),
          ])
      const existingRow = existingRows?.[0] ?? null
      history = knownAs
      hasPriorRow = !!existingRow
      // Asked off the list before (any of their rows, or the master list):
      // this row stays do-not-contact too, so the card keeps its badge.
      const dnc = history?.dnc ?? false
      const inheritedStatus: LeadStatus =
        (existingRow?.status as LeadStatus | undefined) ?? "new"

      // A call to a SOURCE_OVERRIDE_NUMBERS line (NOO Q4 2026) is a response to
      // that mailer even from a known caller — the new row takes the line's
      // label; the drip stamp still inherits from the cluster. Status: a
      // response to the new letter is a new lead (§6, 2026-10-21) — "new",
      // is_junk false, unless any row in the cluster is DNC (DNC wins and
      // today's inheritance applies). Legacy lines inherit as before.
      // A reused line (MFM-A / MFM-B, 2026-12-03) overrides the same way once
      // the newer campaign declaring its label has started; before that this
      // is null and the intake is exactly as before.
      let lineCampaign: { id: string; familyIds: string[] } | null = null
      if (existingRow && !SOURCE_OVERRIDE_NUMBERS.has(twilioNumber)) {
        const { lineLabelCampaign } = await import("@/lib/campaigns")
        lineCampaign = await lineLabelCampaign(sb, source, new Date())
      }
      const overrideSource = SOURCE_OVERRIDE_NUMBERS.has(twilioNumber) || !!lineCampaign
      const intake = resolveIntakeStatus({
        override: overrideSource,
        hasPriorRow: !!existingRow,
        inheritedStatus,
        priorSource: existingRow?.source ?? null,
        clusterDnc: overrideSource && existingRow ? dnc : false,
        alreadyAnswered: lineCampaign ? lineCampaign.familyIds.includes(String(existingRow?.campaign_id ?? "")) : undefined,
      })
      resetToNew = intake.reset
      const insertRow: Record<string, unknown> = {
        source: overrideSource ? source : existingRow?.source || source,
        // Office lines are neither a mailer nor an ad — "office" keeps
        // Campaign Performance from counting a business-card call as
        // direct mail.
        source_type: overrideSource
          ? "direct_mail"
          : existingRow?.source_type || (isWebsite ? "website" : isOffice ? "office" : "direct_mail"),
        twilio_number: twilioNumber,
        caller_phone: callerPhone,
        lead_type: "call",
        status: dnc ? "dead" : intake.status,
      }
      if (dnc) insertRow.is_dnc = true
      if (intake.isJunk === false) insertRow.is_junk = false
      if (isAnon) {
        // Junk by default — most blocked-ID calls are spam, and you can't
        // text/call back a withheld number so there's no drip path. If they
        // leave a substantive voicemail, processRecordingBackground
        // un-junks it. No drip stamp; groupLeads keys this row by id so it
        // never merges with other anonymous calls.
        insertRow.is_junk = true
      } else if (!existingRow) {
        if (!isOutboundCallback) {
          // Phase 7B: stamp drip campaign on intake. The engine's hourly
          // scan picks up touch 0 (15-min missed-call message) for a
          // direct_mail_call lead — that touch is gated on
          // `drip_touch_number IS NULL`, so we stamp NULL here, not 0.
          // (0 means "touch #0 already done"; stamping 0 on intake
          // silently killed the missed-call opener for every lead.)
          // Website-line calls get no stamp at all — Ryan decides per lead
          // (Apply Drip in the Leads tab) whether a follow-up cadence fits.
          if (!isWebsite) {
            insertRow.drip_campaign_type = "direct_mail_call"
            insertRow.drip_touch_number = null
            insertRow.last_drip_sent_at = new Date().toISOString()
          }
        }
        // else: a first-ever contact via the outbound callback number —
        // insert a plain event row, no drip stamp.
      } else if (existingRow.drip_campaign_type) {
        // Carry the cluster's drip campaign forward without resetting the
        // clock — the original intake row owns drip_touch_number /
        // last_drip_sent_at; this row is event history only. The cluster
        // is de-duped after insert so the engine sees ONE driver row.
        insertRow.drip_campaign_type = existingRow.drip_campaign_type
      }

      // Score the caller's number for fake-lead red flags — Google Ads
      // leads only for now, fresh + non-anonymous calls only. (Anonymous
      // calls are already junked above; a known returning caller must not
      // be re-flagged.) A call carries only a phone at intake.
      if (isWebsite && !isAnon && !existingRow) {
        spam = scoreLeadSpam({ phone: callerPhone })
        if (spam.suspicious) Object.assign(insertRow, spamReviewColumns(spam))
      }

      const { data: insertedRow, error } = await sb
        .from("leads")
        .insert(insertRow)
        .select("id")
        .single()
      if (error) console.error("[voice] Supabase insert failed:", error)
      intakeLeadId = (insertedRow?.id as string | undefined) ?? null

      // Re-engagement carried the cluster's drip stamp onto this new event
      // row. Sweep the cluster so exactly ONE row drives the drip engine —
      // N stamped rows would queue N parallel touches. No-op when the
      // cluster has ≤1 stamped row.
      if (existingRow?.drip_campaign_type) {
        try {
          await dedupeClusterStamps(sb, { caller_phone: callerPhone, email: null })
        } catch (e) {
          console.warn("[voice] cluster dedupe failed:", e instanceof Error ? e.message : String(e))
        }
      }

      // Campaign attribution — best-effort.
      if (insertedRow?.id) {
        try {
          const { resolveCampaignId } = await import("@/lib/campaigns")
          const campaignId = await resolveCampaignId({
            source: (insertRow.source as string) ?? source,
            source_type: (insertRow.source_type as string) ?? (isWebsite ? "website" : "direct_mail"),
            created_at: new Date(),
          })
          if (campaignId) {
            // "line" = the dialed number's own label; "inherited" = carried
            // over from the caller's earlier rows (lib/mailCredit).
            const via = insertRow.source === source ? "line" : "inherited"
            await sb.from("leads").update({ campaign_id: campaignId, campaign_via: via }).eq("id", insertedRow.id)
          }
        } catch (e) {
          console.warn("[voice] campaign attribution failed:", e instanceof Error ? e.message : String(e))
        }
      }
      if (insertedRow?.id) {
        // Mailed-record link (direct-mail tracking): a returning caller inherits
        // the cluster's record; a fresh row waits for triage to fill name/address.
        try {
          const { autoLinkMailRecord } = await import("@/lib/mailMatch")
          await autoLinkMailRecord(sb, insertedRow.id)
          // Not placed yet, but a letter page tapped Call for this line in the
          // last 10 minutes (exactly one letter): that letter (lib/scanCard).
          // The second pass credits it and joins the letter's scan card.
          const { linkByRecentTap } = await import("@/lib/scanCard")
          if (await linkByRecentTap(sb, insertedRow.id, twilioNumber, "call")) await autoLinkMailRecord(sb, insertedRow.id)
        } catch (e) {
          console.warn("[voice] mail-record link failed:", e instanceof Error ? e.message : String(e))
        }
      }
    } catch (e) {
      console.error("[voice] Supabase insert threw:", e)
    }
    // Await so Vercel doesn't kill the in-flight fetch when the response returns.
    const callAlert = contactAlertLines({
      kind: "call",
      source,
      phone: callerPhone,
      contact: history
        ? {
            known: isKnownCaller(history),
            name: history.prior?.name ?? history.relationshipName ?? null,
            address: history.prior?.property_address ?? null,
            dnc: history.dnc,
            dncSince: history.dncSince ?? null,
            iphoneOnly: !history.prior && !history.relationship && history.iphone,
          }
        : { known: hasPriorRow, name: null, address: null, dnc: false, dncSince: null },
      jackieLine: JACKIE_LINES.has(twilioNumber),
      suffix: resetToNew ? RESET_TO_NEW_SUFFIX : "",
    })
    // Append the fake-lead warning to the same note — no-op when clean.
    if (spam) callAlert.push(...spamAlertLines(spam))
    await sendTelegramAlert(callAlert.join("\n"), { about: { kind: "lead", leadId: intakeLeadId, phone: callerPhone } })
  }

  // Press-1 screen only on Jackie's lines, and only with a row to stamp —
  // without one the call rings exactly as before.
  const screen = JACKIE_LINES.has(twilioNumber) && intakeLeadId && callSid
    ? { leadId: intakeLeadId, callSid }
    : null
  return new NextResponse(buildTwiml(twilioNumber, screen, intakeLeadId), {
    headers: { "Content-Type": "text/xml" },
  })
}

export async function GET() {
  // GET fallback — no Twilio body, just return the dial TwiML
  return new NextResponse(buildTwiml(FORWARD_TO), {
    headers: { "Content-Type": "text/xml" },
  })
}
