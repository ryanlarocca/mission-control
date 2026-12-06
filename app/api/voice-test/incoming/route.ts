import { NextResponse } from "next/server"
import { waitUntil } from "@vercel/functions"
import { createHmac, timingSafeEqual } from "crypto"
import { sendOpsAlert, sendTelegramAlert } from "@/lib/leads"
import {
  VOICE_TEST_BACKEND_EFFORT,
  VOICE_TEST_BACKEND_MODEL,
  JACKIE_LIVE_SCRIPT,
  VOICE_TEST_GREETING,
  VOICE_TEST_MODEL,
  VOICE_TEST_CHECK_CALLER,
  VOICE_TEST_OWNER_CELL,
  VOICE_TEST_COACH_NOTE,
  VOICE_TEST_VOICE,
  bakeoffOption,
  pickAuditionVoice,
  companionBrief,
  COMPANION_GREETING,
  COMPANION_BACKEND_INSTRUCTIONS,
} from "@/lib/voiceTest"
import { watchCall } from "@/lib/voiceTestWatch"
import { jackieScriptSetup } from "@/lib/jackieScriptV3"
import { jackieTagsFromSipHeaders, mergeJackieCall, returningCallerNote } from "@/lib/jackie"
import { getLeadsClient } from "@/lib/leads"

// OpenAI project webhook for the GPT-Live phone test line (lib/voiceTest.ts).
// Twilio's SIP trunk sends 408-337-2785 calls to OpenAI; OpenAI POSTs
// `live.transport.incoming` here and holds the call until we accept it.
// Public path (middleware) — authenticity is the Standard Webhooks signature,
// checked against OPENAI_VOICE_WEBHOOK_SECRET.

const OPENAI_BASE = "https://api.openai.com/v1"

// The call watcher (opener + hang-up, lib/voiceTestWatch.ts) runs in
// waitUntil for up to 4 min, then hands off to /api/voice-test/watch.
export const maxDuration = 300

function voiceApiKey(): string | undefined {
  // Dedicated key once Ryan creates one; the shared Whisper key until then.
  return process.env.OPENAI_VOICE_API_KEY || process.env.OPENAI_API_KEY
}

// Standard Webhooks: base64 HMAC-SHA256 of `${id}.${timestamp}.${body}`,
// keyed with the base64 secret after its `whsec_` prefix. The header may carry
// several space-separated `v1,<sig>` entries during secret rotation.
function signatureValid(secret: string, id: string, ts: string, body: string, header: string): boolean {
  const age = Math.abs(Date.now() / 1000 - Number(ts))
  if (!Number.isFinite(age) || age > 300) return false
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64")
  const expected = createHmac("sha256", key).update(`${id}.${ts}.${body}`).digest()
  return header.split(" ").some((part) => {
    const [version, sig] = part.split(",")
    if (version !== "v1" || !sig) return false
    const got = Buffer.from(sig, "base64")
    return got.length === expected.length && timingSafeEqual(got, expected)
  })
}

function callerFrom(sipHeaders: unknown): string {
  if (!Array.isArray(sipHeaders)) return ""
  const from = sipHeaders.find((h) => typeof h?.name === "string" && h.name.toLowerCase() === "from")
  const match = typeof from?.value === "string" ? from.value.match(/\+?\d{10,15}/) : null
  return match ? (match[0].startsWith("+") ? match[0] : `+${match[0]}`) : ""
}

export async function POST(request: Request) {
  const t0 = Date.now()
  const body = await request.text()

  const secret = process.env.OPENAI_VOICE_WEBHOOK_SECRET
  if (!secret) {
    console.error("[voice-test] OPENAI_VOICE_WEBHOOK_SECRET not set; refusing webhook")
    return new NextResponse("not configured", { status: 503 })
  }
  const ok = signatureValid(
    secret,
    request.headers.get("webhook-id") || "",
    request.headers.get("webhook-timestamp") || "",
    body,
    request.headers.get("webhook-signature") || "",
  )
  if (!ok) return new NextResponse("bad signature", { status: 400 })

  let event: { type?: string; created_at?: number; data?: { session_id?: string; call_id?: string; sip_headers?: unknown } }
  try {
    event = JSON.parse(body)
  } catch {
    return new NextResponse("bad json", { status: 400 })
  }

  // `live.call.incoming` is the deprecated name. The project webhook also
  // sends Realtime's `realtime.call.incoming` for every call (subscribed
  // 11-25 for the model bake-off); that one can't be accepted as a Live
  // session (404, 10-25), so it's ignored here.
  const known = ["live.transport.incoming", "live.call.incoming"]
  if (!event.type || !known.includes(event.type)) {
    return NextResponse.json({ ignored: event.type ?? null })
  }

  const sessionId = event.data?.session_id || event.data?.call_id
  const apiKey = voiceApiKey()
  if (!sessionId || !apiKey) {
    console.error("[voice-test] missing session id or API key", { sessionId: !!sessionId, apiKey: !!apiKey })
    return new NextResponse("unusable event", { status: 500 })
  }

  const caller = callerFrom(event.data?.sip_headers)
  // x-lrg-* labels from a <Dial><Sip> hand-off (lib/jackie.ts); none on the
  // old trunk path. Coach mode is a test-line thing only — a mailer-line
  // call never gets it, even from Ryan's cell.
  const tags = jackieTagsFromSipHeaders(event.data?.sip_headers)
  const testLine = !tags.line || tags.line === "test"
  // A script-test call (a menu digit) is never in coach mode: Ryan plays a
  // stranger from the first word, without having to say "coach mode off".
  const pick = testLine ? bakeoffOption(tags.pick) : null
  // Ryan's assistant demo (lib/voiceTest companionBrief): his cell on the
  // test line, no menu digit, switch on → his assistant instead of Jackie.
  let companion: string | null = null
  // Our own outbound line gets it too, so a test call can prove it picks up.
  if (testLine && (caller === VOICE_TEST_OWNER_CELL || caller === VOICE_TEST_CHECK_CALLER) && !pick) {
    try {
      companion = await companionBrief()
    } catch (e) {
      console.error(`[voice-test] companion lookup failed: ${e instanceof Error ? e.message : e}`)
    }
  }
  const coach = testLine && caller === VOICE_TEST_OWNER_CELL && !pick && !companion
  const timing: string[] = []
  if (tags.line) timing.push(`line ${tags.line}`)

  // Which script this call gets: the live one, unless a test-line menu digit
  // picked another (lib/voiceTest VOICE_BAKEOFF).
  const option = pick
  const script = option?.script ?? JACKIE_LIVE_SCRIPT
  const setup = jackieScriptSetup(script, caller)
  if (option) timing.push(`🔢 option ${option.digit}: script ${script}`)

  // Voice audition: Ryan's cell rotates through lib/voiceTest VOICE_AUDITION.
  let voice = VOICE_TEST_VOICE
  if (coach) {
    try {
      const pick = await pickAuditionVoice(sessionId)
      if (pick) {
        voice = pick.voice
        timing.push(`🎙️ ${pick.voice} (audition ${pick.index + 1} of ${pick.total})`)
      }
    } catch (e) {
      console.error(`[voice-test] audition lookup failed: ${e instanceof Error ? e.message : e}`)
    }
  }

  if (event.created_at) timing.push(`OpenAI→us ${(t0 / 1000 - event.created_at).toFixed(1)}s`)
  // Returning caller on a mailer line: the no-answer step wrote what the card
  // says (name + property) into jackie_call before handing the call over.
  // The lead id comes from a SIP header, but the note is our own data.
  let returning = ""
  if (tags.leadId && !coach) {
    try {
      const { data } = await getLeadsClient().from("leads").select("jackie_call").eq("id", tags.leadId).maybeSingle()
      const prior = (data?.jackie_call as { returning?: { name?: string | null; property_address?: string | null } } | null)?.returning
      if (prior) {
        returning = returningCallerNote(prior)
        timing.push("returning caller")
      }
    } catch (e) {
      console.error(`[voice-test] returning-caller lookup failed: ${e instanceof Error ? e.message : e}`)
    }
  }
  const instructions = companion ?? setup.instructions + returning + (coach ? VOICE_TEST_COACH_NOTE : "")
  const backendInstructions = companion ? COMPANION_BACKEND_INSTRUCTIONS : setup.backendInstructions
  const greeting = companion ? COMPANION_GREETING : VOICE_TEST_GREETING
  if (companion) timing.push("🧠 Ryan's assistant (demo)")
  const accept = (withVoice: string) =>
    fetch(`${OPENAI_BASE}/live/sessions/${encodeURIComponent(sessionId)}/accept`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        session: {
          type: "live",
          model: VOICE_TEST_MODEL,
          instructions,
          audio: { output: { voice: withVoice } },
          delegation: {
            type: "responses",
            responses: {
              model: VOICE_TEST_BACKEND_MODEL,
              reasoning: { effort: VOICE_TEST_BACKEND_EFFORT },
              ...(backendInstructions ? { instructions: backendInstructions } : {}),
            },
          },
          input: [
            { type: "message", role: "developer", content: [{ type: "input_text", text: greeting }] },
          ],
        },
      }),
    })
  // One shot only: a refused accept ends the call — OpenAI drops the session
  // and any retry gets 404 session_id_not_found (10-26, audio.output.speed).
  const res = await accept(voice)

  if (!res.ok) {
    const detail = (await res.text()).slice(0, 300)
    // A duplicate delivery of an already-accepted call is fine.
    if (detail.includes("decision_already_made")) return NextResponse.json({ duplicate: true })
    console.error(`[voice-test] accept failed ${res.status}: ${detail}`)
    await (testLine ? sendOpsAlert : sendTelegramAlert)(`⚠️ AI test line: OpenAI refused to pick up (${res.status}, event ${event.type}) — caller ${caller || "unknown"}\n${detail}`)
    return NextResponse.json({ accepted: false })
  }

  timing.push(`accepted +${((Date.now() - t0) / 1000).toFixed(1)}s`)
  // The Jackie watcher (nudges, verdicts, alerts) is for her calls only.
  if (!companion) waitUntil(watchCall({ sessionId, apiKey, t0, hop: 0, caller, twilioCallSid: tags.twilioCallSid ?? undefined, opener: { timing }, privateNotes: setup.newStyle, testLine }))
  // Lets a local observer (mini) attach its own sideband while debugging.
  waitUntil(
    Promise.resolve(
      getLeadsClient()
        .from("inbox_settings")
        .upsert({ key: "voice_test_last_session", value: { session_id: sessionId, caller, line: tags.line, lead_id: tags.leadId, at: new Date(t0).toISOString() }, updated_at: new Date().toISOString() }),
    ).then(({ error }) => { if (error) console.error(`[voice-test] last-session note failed: ${error.message}`) }),
  )

  // A mailer-line call: tie her session to the lead card.
  if (tags.leadId) {
    waitUntil(mergeJackieCall(getLeadsClient(), tags.leadId, { session_id: sessionId })
      .catch((e) => console.error(`[voice-test] session id on lead failed: ${e instanceof Error ? e.message : e}`)))
  }

  // A stranger on the test line is a person, so that stays on the marketing
  // bot; our own connect-check calls aren't.
  if (testLine && caller && caller !== VOICE_TEST_OWNER_CELL && caller !== VOICE_TEST_CHECK_CALLER) {
    await sendTelegramAlert(`🤖 Someone other than Ryan reached the AI test line (408-337-2785): ${caller}. Recording is on the Twilio trunk.`)
  }
  return NextResponse.json({ accepted: true })
}
