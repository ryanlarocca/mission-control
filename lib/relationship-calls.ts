// Relationships-tab click-to-call (2026-09-23). Ryan: "I actually would like
// to record these calls and add the transcription to CRMS — useful for notes
// on how calls went."
//
// Flow: /api/crms/call inserts a `call` touch and asks Twilio to ring Ryan's
// cell; when he answers, /api/crms/call/bridge <Dial>s the contact with
// Ryan's own (Twilio-verified) cell as caller ID and records from answer;
// /api/crms/call/status stamps the outcome; /api/crms/call/recording hands
// the audio to processRelationshipRecording below, which transcribes it,
// writes a CRMS-flavoured summary, appends the dated call line to the
// contact's notes (same format Log Call writes) and bumps the cadence.

import { getLeadsClient, fetchTwilioAudio, expectedRecordingBytes, transcribeAudio, sendTelegramAlert, FORWARD_TO } from "./leads"
import { completeText, hasLlmKey, SONNET } from "./llm"
import { alertMissedOfficeCall, isEmptyVoicemail, isPlaceholderName } from "./office-inbound"
import { sendCampaignAlert } from "./campaignAlerts"
import type { AlertSubject } from "./alertSubject"
import { isValidCategory } from "./crms"

export const PROD_BASE = "https://mission-control-three-chi.vercel.app"

// Escape a string for use inside a TwiML attribute value. Query strings
// with more than one param carry a raw "&", which the XML parser rejects
// (Twilio 12100 "reference to entity must end with ';'") — the agents-line
// card relay silently never rang Ryan's cell from 2026-10-01 to 10-14.
export function twimlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
}

// The number the contact sees. Must be a Twilio Verified Caller ID (Ryan's
// cell +14085006293 is, checked 2026-09-23) — Twilio rejects the <Dial>
// otherwise. Env override for the day that changes.
export function relationshipCallerId(): string {
  return process.env.CRMS_CALL_CALLER_ID?.trim() || FORWARD_TO
}

export const CALL_OUTCOME_PREFIX = "📵 "
export const MIN_TRANSCRIBE_SEC = 15
// A voicemail is worth transcribing well under the live-call floor — "it's
// Kelly, call me back" is 4 seconds and exactly what Ryan needs on the card.
export const MIN_VOICEMAIL_TRANSCRIBE_SEC = 3

export type RelationshipCallKind = "outbound" | "inbound" | "voicemail"
// Which Twilio line the inbound call came in on: the business-card office
// lines, or the agents line (650) 910-4007 whose alerts ride the campaign bot
// and whose summaries mirror onto the campaign timeline (2026-10-01).
export type CallLine = "office" | "agents"

export function callOutcomeMessage(status: string): string | null {
  switch (status) {
    case "no-answer": return `${CALL_OUTCOME_PREFIX}No answer — rang out`
    case "busy": return `${CALL_OUTCOME_PREFIX}Busy`
    case "failed": return `${CALL_OUTCOME_PREFIX}Call failed — did not connect`
    case "canceled": return `${CALL_OUTCOME_PREFIX}Call canceled before it connected`
    default: return null
  }
}

function stamp(): string {
  return new Date().toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "America/Los_Angeles" })
}

// Log Call's note format — enrichment + the draft prompt already read it.
export async function appendCallNote(relationshipId: string, note: string): Promise<boolean> {
  const sb = getLeadsClient()
  const { data: cur } = await sb.from("relationships").select("notes").eq("id", relationshipId).single()
  const line = `[${stamp()} call] ${note.trim()}`
  const prev = String(cur?.notes ?? "").trim()
  const notes = prev ? `${prev}\n\n${line}` : line
  const { error } = await sb
    .from("relationships")
    .update({ notes, enriched_at: new Date().toISOString() })
    .eq("id", relationshipId)
  if (error) console.error("[crms/call] notes append failed:", error.message)
  return !error
}

async function summarizeRelationshipCall(name: string, category: string | null, transcript: string, kind: RelationshipCallKind = "outbound", line: CallLine = "office", judged: string | null = null): Promise<string | null> {
  if (!hasLlmKey()) return null
  const who = (category ? `${name} (${category})` : name) + (judged ? ` — ${judged}` : "")
  const lineDesc = line === "agents"
    ? `Ryan LaRocca's agents line — the number in his buyer-outreach emails to real estate agents (Ryan is a real estate investor, LRG Homes, buying single-family and 2-15 unit multifamily in the Bay Area). The caller is almost certainly a real estate agent responding to that email, often with a listing or a question about his buy box, not a seller lead`
    : `Ryan LaRocca's business card line (Ryan is a real estate investor, LRG Homes). The caller can be anyone with his card: an agent, vendor, investor or friend, or a company handling his personal affairs (his attorney, doctor, insurer, bank). Take the caller as who they say they are; never call a call a scam or spam when Ryan is holding a real conversation`
  const what =
    kind === "voicemail"
      ? `a voicemail ${who} left on ${lineDesc}`
      : kind === "inbound"
        ? `a phone call ${who} placed to ${lineDesc}`
        : `a phone call between Ryan LaRocca (a real estate investor, LRG Homes) and ${who}, someone in his network — an agent, vendor, property manager, investor or friend, not a lead`
  const prompt = `You are writing the CRM note for ${what}. Write the note Ryan will read the next time this person comes up in his outreach queue. Plain prose, no labels, no markdown, no bullets, no quotes.

Length scales with the call: a quick "call me back" is one sentence; a real conversation is one short paragraph (up to ~6 sentences). Never pad.

Capture, when present: what's going on in their life or business right now, any deal, property, referral or favor discussed (with specifics — addresses, prices, unit counts, rents), anything they asked Ryan for, anything Ryan promised, and the agreed next step or date. Anchor on how the call ended. If the recording is just a voicemail greeting or dead air, say so in a few words.

TRANSCRIPT:
"${transcript}"`
  try {
    const out = await completeText({ model: SONNET, prompt, maxTokens: 600, thinking: false, tag: "[crms/call summarize]" })
    return out.text?.replace(/^["'`]+|["'`]+$/g, "").trim() || null
  } catch (e) {
    console.error("[crms/call] summarize failed:", e instanceof Error ? e.message : String(e))
    return null
  }
}

// The call judge (2026-12-08). Reads the WHOLE transcript and says who was
// on the line and whether the call is Ryan's private business. The old
// first-4000-chars name grab missed a caller who was only named mid-call,
// and the summary, told every caller is "in his real-estate network",
// labelled a long, real conversation a scam and wrote personal details
// onto a contact card.
//   - name/company/category: used only to fill a placeholder card.
//   - private: the call is about Ryan's own personal affairs (his lawyer,
//     doctor, insurer, bank, taxes, family). The card and touch get one
//     neutral line; the full summary goes to Telegram only.
//   - junk: a robocall / cold sales pitch Ryan didn't engage with. Never set
//     when Ryan holds a real back-and-forth conversation.
export type CallVerdict = { name: string | null; company: string | null; category: string | null; who: string | null; private: boolean; junk: boolean }

export async function judgeCall(transcript: string): Promise<CallVerdict> {
  const none: CallVerdict = { name: null, company: null, category: null, who: null, private: false, junk: false }
  if (!hasLlmKey()) return none
  const prompt = `You are judging a phone call recorded on Ryan LaRocca's business line. Ryan is a real estate investor (LRG Homes) in San Jose, but ANYONE can call this number: agents, vendors, investors, friends, and also companies that handle his personal life (his own attorney, doctor, insurance, bank, accountant, government offices). Read the whole transcript and decide who the other person is.

Rules:
- Ryan LaRocca is never the caller; never return his name.
- If Ryan is having a real back-and-forth conversation (asking questions, discussing details), the call is legitimate. junk is true ONLY for an automated robocall or an unsolicited sales pitch Ryan clearly didn't engage with.
- private is true when the call is about Ryan's OWN personal matters (his lawsuit or legal case, health or medical, personal insurance, personal finances or taxes, family). A real-estate deal, an agent, a contractor or a property is NOT private.
- The person may only be named by Ryan ("Is this Dave?") or mid-call; use the full transcript. Use their company if they say it or it's clear (e.g. "my bosses at the firm", a law firm, a clinic).

Categories: Agent (real estate agent/broker), Vendor (any service provider: contractor, lender, title, inspector, attorney, doctor, insurance, bank), PM (property manager), Investor, PrivateMoney (private lender), Personal (friend/family).

Reply with ONLY a JSON object:
{"name": "<their first and last name as spoken, or first name only, or null>", "company": "<their company/firm, or null>", "category": "<Agent|Vendor|PM|Investor|PrivateMoney|Personal or null>", "who": "<one short phrase, e.g. 'Ryan's own attorney on a personal matter' or 'listing agent for 123 Main St'>", "private": true|false, "junk": true|false}

TRANSCRIPT:
"${transcript.slice(0, 30000)}"`
  try {
    const out = await completeText({ model: SONNET, prompt, maxTokens: 300, thinking: false, tag: "[crms/call judge]" })
    const m = out.text?.match(/\{[\s\S]*\}/)
    if (!m) return none
    const j = JSON.parse(m[0]) as Record<string, unknown>
    const str = (v: unknown, max: number) => (typeof v === "string" && v.trim().length >= 2 ? v.trim().slice(0, max) : null)
    const name = str(j.name, 80)
    return {
      name: name && !/laroc/i.test(name) ? name : null,
      company: str(j.company, 80),
      category: typeof j.category === "string" && isValidCategory(j.category) ? j.category : null,
      who: str(j.who, 140),
      private: j.private === true,
      junk: j.junk === true,
    }
  } catch (e) {
    console.warn("[crms/call] judge failed:", e instanceof Error ? e.message : String(e))
    return none
  }
}

export async function processRelationshipRecording(args: {
  touchId: string
  relationshipId: string
  fullUrl: string
  recordingDurationSec: number | null
  kind?: RelationshipCallKind
  line?: CallLine
  // The number the caller dialed from (office-line voicemail), for the
  // "Missed call" alert; the card's main number when absent.
  callerPhone?: string | null
  // Agents line only: mirror the summary onto the campaign timeline
  // (campaign_events) so the Email Drip contact card tells the same story.
  campaign?: { contactId: string | null; callSid: string | null }
}): Promise<void> {
  const { touchId, relationshipId, fullUrl, recordingDurationSec } = args
  const kind: RelationshipCallKind = args.kind ?? "outbound"
  const line: CallLine = args.line ?? "office"
  const sb = getLeadsClient()
  // Every alert here is about this card: recorded so a reply or "Draft:"
  // reaches them on the line the call was on (lib/alertSubject).
  const about = (): AlertSubject => ({ kind: "relationship", relationshipId, phone, line: line === "agents" ? "agents" : "office" })
  const alert = (text: string) => (line === "agents" ? sendCampaignAlert(sb, text, { about: about() }) : sendTelegramAlert(text, { about: about() }))
  const mirror = async (summary: string) => {
    if (line !== "agents" || !args.campaign) return
    try {
      await mirrorCampaignTimeline(sb, { ...args.campaign, kind, summary, durationSec: recordingDurationSec, recordingUrl: fullUrl })
    } catch (e) {
      console.error("[crms/call] campaign timeline mirror failed:", e instanceof Error ? e.message : String(e))
    }
  }
  let name = "a contact"
  let category: string | null = null
  let phone: string | null = null
  try {
    const { data } = await sb.from("relationships").select("name, category, phone").eq("id", relationshipId).single()
    if (data) { name = data.name || name; category = data.category ?? null; phone = (data.phone as string | null) ?? null }
  } catch {}
  const label = kind === "voicemail" ? "Voicemail from" : kind === "inbound" ? "Call from" : "Call with"

  // Under MIN_TRANSCRIBE_SEC there was no conversation — a voicemail
  // greeting, a wrong-number hang-up, a test call. Not worth a Whisper +
  // model round trip; stamp the touch and leave notes alone (Ryan, 2026-09-23).
  const floor = kind === "voicemail" ? MIN_VOICEMAIL_TRANSCRIBE_SEC : MIN_TRANSCRIBE_SEC
  if (isEmptyVoicemail({ hasRecording: true, durationSec: recordingDurationSec, floorSec: floor })) {
    const short = kind === "voicemail"
      ? `${CALL_OUTCOME_PREFIX}Voicemail ${recordingDurationSec}s — too short to transcribe (hang-up)`
      : `${CALL_OUTCOME_PREFIX}Connected ${recordingDurationSec}s — too short to transcribe (voicemail or hang-up)`
    const { error } = await sb
      .from("relationship_touches")
      .update({ message: short })
      .eq("id", touchId)
    if (error) console.error("[crms/call] short-call stamp failed:", error.message)
    // An office-line voicemail this short is a hang-up, not a message: ONE
    // "Missed call … No voicemail." alert in place of the old "nothing to
    // transcribe" line (2026-11-11). Falls back to the old line when the
    // touch isn't claimable, so nothing ever goes silent; "already" = a
    // Twilio retry, stay quiet.
    let missed: "alerted" | "already" | "ineligible" = "ineligible"
    if (kind === "voicemail" && line === "office") {
      missed = await alertMissedOfficeCall(sb, touchId, { callerPhone: args.callerPhone ?? null })
    }
    if (kind !== "outbound" && missed === "ineligible") await alert(`📵 ${label} ${name}: ${recordingDurationSec}s, nothing to transcribe.`)
    await mirror(short.replace(CALL_OUTCOME_PREFIX, ""))
    return
  }

  try {
    // Same encoding-lag + partial-file guard as the Leads pipeline.
    await new Promise(r => setTimeout(r, 10_000))
    let audio = await fetchTwilioAudio(fullUrl)
    const expectedBytes = audio ? await expectedRecordingBytes(fullUrl, recordingDurationSec, audio.length) : 0
    let partial = !!audio && expectedBytes > 0 && audio.length < expectedBytes
    for (let i = 1; i <= 3 && partial; i++) {
      await new Promise(r => setTimeout(r, 15_000))
      const again = await fetchTwilioAudio(fullUrl)
      if (again && again.length > audio!.length) audio = again
      partial = !!audio && audio.length < expectedBytes
    }
    if (partial || !audio) {
      const why = !audio ? "audio download failed" : "audio still partial after retries"
      console.error(`[crms/call] touch ${touchId}: ${why}`)
      await alert(`⚠️ ${label} ${name} recorded, but ${why} — transcript not saved. Recording: ${fullUrl}`)
      return
    }

    // Sales Coach (2026-11-02): the bridges record dual-channel, so a call
    // gets a speaker-separated "Ryan: / <Name>:" transcript; the office
    // voicemail <Record> is mono and keeps the mixed path, as does any
    // dual-channel failure.
    let transcript: string | null = null
    let separated = false
    let talkRatio: number | null = null
    if (kind !== "voicemail") {
      const { transcribeDualChannel } = await import("@/lib/coach/transcript")
      const dual = await transcribeDualChannel({
        mp3Url: fullUrl,
        ryanChannel: kind === "outbound" ? 0 : 1,
        otherLabel: name === "a contact" || (phone && isPlaceholderName(name, phone)) ? "Caller" : name,
      })
      if (dual) {
        transcript = dual.labeled
        separated = true
        const total = dual.ryanSec + dual.otherSec
        talkRatio = total > 0 ? dual.ryanSec / total : null
      }
    }
    if (!transcript) transcript = await transcribeAudio(audio, "relationship-call.mp3")
    if (!transcript) {
      await alert(`⚠️ ${label} ${name}: transcription failed — nothing saved to notes. Recording: ${fullUrl}`)
      return
    }

    // The call judge: who was it, and is it Ryan's private business? Runs
    // on every call (one model call). A placeholder card (known only by
    // number) gets its name/category from it; a private call keeps its
    // details off the card and the touch (Telegram + recording only).
    const verdict = await judgeCall(transcript)
    let identified = ""
    if (kind !== "outbound" && phone && isPlaceholderName(name, phone)) {
      const patch: Record<string, string> = {}
      const newName = verdict.name ? (verdict.company ? `${verdict.name} (${verdict.company})` : verdict.name) : null
      if (newName) { patch.name = newName.slice(0, 120); name = patch.name }
      if (verdict.category && verdict.category !== category) { patch.category = verdict.category; category = verdict.category }
      if (Object.keys(patch).length > 0) {
        const { error } = await sb.from("relationships").update(patch).eq("id", relationshipId)
        if (error) console.error("[crms/call] identify update failed:", error.message)
        else identified = `\n\n🆕 Card updated from the call: ${[patch.name && `name → ${patch.name}`, patch.category && `category → ${patch.category}`].filter(Boolean).join(", ")}. Fix it on the card if that's wrong.`
      } else {
        identified = "\n\n🆕 New contact — they didn't give a name. Set it on the card."
      }
    }

    const summary = (await summarizeRelationshipCall(name, category, transcript, kind, line, verdict.who)) ?? transcript.slice(0, 600)
    const isPrivate = verdict.private
    const cardLine = isPrivate
      ? `${kind === "voicemail" ? "Voicemail" : "Call"}${verdict.who ? ` — ${verdict.who}` : ""}. Private matter; details are in the Telegram alert and the recording.`
      : summary

    const { error: touchErr } = await sb
      .from("relationship_touches")
      .update({ transcript, message: cardLine, ...(kind === "outbound" ? { action: "sent" } : {}) })
      .eq("id", touchId)
    if (touchErr) console.error("[crms/call] touch update failed:", touchErr.message)

    const noted = await appendCallNote(relationshipId, kind === "voicemail" && !isPrivate ? `Voicemail: ${cardLine}` : cardLine)
    if (!noted) await alert(`⚠️ ${label} ${name}: summary saved on the touch but the notes append failed.`)

    const icon = kind === "voicemail" ? "📨" : "📞"
    const tag = isPrivate ? "🔒 " : verdict.junk ? "🗑 " : ""
    await alert(`${icon} ${tag}${label} ${name}${recordingDurationSec ? ` (${Math.max(1, Math.round(recordingDurationSec / 60))} min)` : ""}${verdict.who ? `\n${verdict.who}` : ""}\n\n${summary}${identified}${isPrivate ? "\n\n🔒 Private: kept off the contact card." : ""}`)
    await mirror(cardLine)

    // Sales Coach rating (lib/coach/rate) for the calls Ryan was on. Posts
    // to the Marketing bot and stores coach_rating on the touch. Personal
    // contacts and short calls are skipped inside. Never throws.
    if (kind !== "voicemail" && !isPrivate && !verdict.junk) {
      const { rateRelationshipCall } = await import("@/lib/coach/rate")
      await rateRelationshipCall({ touchId, relationshipId, kind, transcript, separated, talkRatio, durationSec: recordingDurationSec })
    }
  } catch (e) {
    console.error("[crms/call] pipeline threw:", e)
    await alert(`⚠️ ${label} ${name}: transcript pipeline crashed (${e instanceof Error ? e.message : String(e)}). Recording: ${fullUrl}`)
  }
}

// Agents line: keep the campaign timeline (campaign_events — what the Email
// Drip contact card shows) in step with the Relationships card. An answered
// call already has its call_answered row from /api/campaign/voice/status;
// attach the summary to it. A voicemail gets its own row.
async function mirrorCampaignTimeline(
  sb: ReturnType<typeof getLeadsClient>,
  args: { contactId: string | null; callSid: string | null; kind: RelationshipCallKind; summary: string; durationSec: number | null; recordingUrl: string }
): Promise<void> {
  const { contactId, callSid, kind, summary, durationSec, recordingUrl } = args
  if (kind === "voicemail") {
    const { error } = await sb.from("campaign_events").insert({
      contact_id: contactId,
      kind: "voicemail",
      duration_seconds: durationSec,
      body: summary.slice(0, 2000),
      ai_summary: summary.slice(0, 2000),
      raw: { recording_url: recordingUrl, call_sid: callSid, via: "relationship-card" },
    })
    if (error) throw new Error(error.message)
    return
  }
  if (callSid) {
    const { data: rows } = await sb
      .from("campaign_events")
      .select("id")
      .eq("kind", "call_answered")
      .filter("raw->>call_sid", "eq", callSid)
      .limit(1)
    if (rows?.[0]?.id) {
      const { error } = await sb.from("campaign_events").update({ ai_summary: summary.slice(0, 2000) }).eq("id", rows[0].id)
      if (error) throw new Error(error.message)
      return
    }
  }
  const { error } = await sb.from("campaign_events").insert({
    contact_id: contactId,
    kind: "call_answered",
    duration_seconds: durationSec,
    body: `answered call${durationSec ? `, ${durationSec}s` : ""}`,
    ai_summary: summary.slice(0, 2000),
    raw: { recording_url: recordingUrl, call_sid: callSid, via: "relationship-card" },
  })
  if (error) throw new Error(error.message)
}
