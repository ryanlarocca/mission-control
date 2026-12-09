import { NextResponse } from "next/server"
import { waitUntil } from "@vercel/functions"
import { gmail_v1 } from "googleapis"
import { triggerTelegramDraft } from "@/lib/reply/telegram"
import { explicitOptOutPhrase, inheritContactDnc, markContactDnc, optOutMailLines } from "@/lib/dnc"

// Pub/Sub push ack timeout is 10s by default; Gmail history.list + message.get
// + Sonnet triage + Supabase insert can blow past Vercel's 10s default. Bump it.
// 30 → 60 (2026-10-21): triage moved from Haiku to Sonnet 5 (~2-3× slower)
// and runs inline (`await triageEmailLead`).
// 60 → 120 (2026-12-09): an agent's campaign reply now also gets a suggested
// reply drafted inline (a second Sonnet call) after its alert.
export const maxDuration = 120
import { CAMPAIGN_INBOXES, processCampaignInbox } from "@/lib/campaignInbox"
import {
  EMAIL_CAMPAIGN_MAP,
  RESET_TO_NEW_SUFFIX,
  clusterHasDnc,
  dedupeClusterStamps,
  isSourceOverrideLabel,
  resolveIntakeStatus,
  getEmailCampaign,
  addressesForMailbox,
  resolveRecipientCampaign,
  getLeadsClient,
  isMobileHome,
  isOwnedNumber,
  type LeadStatus,
  normalizePhone,
  sendOpsAlert,
  sendTelegramAlert,
  triageEmailLead,
} from "@/lib/leads"
import { getGmailClient } from "@/lib/gmail"
import { scoreLeadSpam, spamAlertLines, spamReviewColumns } from "@/lib/lead-spam"
import { isBounceEmail, parseBounce } from "@/lib/emailBounce"
import { appsScriptMessageId, insertEmailLead } from "@/lib/emailDedupe"

// Gmail Push → Pub/Sub → this route. Pub/Sub HTTP push delivers an
// envelope of the form:
//   { message: { data: "<base64>", messageId, publishTime, ... }, subscription }
// where `data` is a base64-encoded JSON blob `{ emailAddress, historyId }`
// emitted by Gmail's watch.
//
// Pub/Sub treats anything other than 2xx as failure and retries with
// backoff. We process inline (await) instead of waitUntil — observed in
// production that waitUntil silently drops the work and produces no logs,
// matching the project-wide rule "always await load-bearing writes in
// Vercel route handlers." Push subscription deadline is 10s by default;
// maxDuration=60 above gives us headroom for Gmail+Sonnet+Supabase+Telegram.
//
// Auth: this endpoint is whitelisted in middleware.ts because Pub/Sub
// hits it without a session cookie. Pub/Sub itself can be configured
// with an OIDC token verifier on top — we don't gate on that here so
// the script can wire it up incrementally.

interface PubSubEnvelope {
  message?: {
    data?: string
    messageId?: string
    publishTime?: string
    attributes?: Record<string, string>
  }
  subscription?: string
}

interface GmailNotification {
  emailAddress?: string
  historyId?: number | string
}

// Direct POST from Apps Script — simpler than Pub/Sub, no org-policy issues.
// Payload: { secret, mailbox, from, subject, body, date }
interface AppsScriptPayload {
  secret?: string
  mailbox?: string
  from?: string
  subject?: string
  body?: string
  date?: string
}

// Look up the cluster's most recent row so a new inbound row can inherit
// cluster identity: lifecycle status (parked nurture / contacted / active
// leads stay in their bucket — groupLeads keys cluster status off the
// most-recent inbound) and drip_campaign_type (fresh-stamping a second
// drip_campaign_type row for the same cluster causes the drip engine to
// double-fire touches). Precedence mirrors groupLeads' cluster key cascade:
// phone → gmail_thread → email. Returns null when no prior row exists.
async function lookupEmailCluster(args: {
  sb: ReturnType<typeof getLeadsClient>
  phone: string | null
  threadId: string | null
  senderEmail: string
}): Promise<{ status: LeadStatus; dripCampaignType: string | null; source: string | null } | null> {
  const { sb, phone, threadId, senderEmail } = args
  const shape = (row: { status: string | null; drip_campaign_type: string | null; source: string | null }) => ({
    status: (row.status as LeadStatus | undefined) ?? "new",
    dripCampaignType: row.drip_campaign_type ?? null,
    source: row.source ?? null,
  })
  if (phone) {
    const { data } = await sb
      .from("leads")
      .select("status, drip_campaign_type, source")
      .eq("caller_phone", phone)
      // Inbound rows only (twilio_number IS NOT NULL) — matching the
      // voice/sms intake lookups. Without this, the most recent row for the
      // phone could be an outbound call/SMS Ryan made (twilio_number=null,
      // status="contacted"), so a brand-new email lead was born "contacted"
      // and skipped the fresh drip stamp.
      .not("twilio_number", "is", null)
      .order("created_at", { ascending: false })
      .limit(1)
    if (data?.[0]) return shape(data[0])
  }
  if (threadId) {
    const { data } = await sb
      .from("leads")
      .select("status, drip_campaign_type, source")
      .eq("gmail_thread_id", threadId)
      .order("created_at", { ascending: false })
      .limit(1)
    if (data?.[0]) return shape(data[0])
  }
  const { data } = await sb
    .from("leads")
    .select("status, drip_campaign_type, source")
    .eq("lead_type", "email")
    .eq("email", senderEmail)
    .order("created_at", { ascending: false })
    .limit(1)
  if (data?.[0]) return shape(data[0])
  return null
}

// ─── Google Voice forwards ──────────────────────────────────────────────
// The legacy Google Voice line (an old direct-mail callback number) forwards
// every missed call / voicemail / text to a campaign mailbox as an email from
// voice-noreply@google.com. These are NOT direct-mail email replies:
//   • the real contact is the *caller* named in the GV body, not the sender;
//   • the body is wrapped in Google Voice chrome (voice.google.com links,
//     account URLs, "play message");
//   • a steady fraction are marketing / political SMS blasts from 5–6 digit
//     shortcodes (Sierra Club, etc.) that are never real sellers.
// Treating them as generic email leads merged every GV forward under the one
// shared voice-noreply@ identity (the email-key cluster fallback), which bled
// one lead's address onto all of them — e.g. Chris Bola's "618 Beta Court"
// landing on unrelated GV rows. We instead parse the forward into the
// underlying call/text, cluster on the *caller's* phone, label it "Legacy DM",
// and drop shortcode spam entirely.
const GOOGLE_VOICE_SENDER = "voice-noreply@google.com"

// Google Voice forwards arrive from two sender families:
//   • voice-noreply@google.com — calls / voicemails
//   • <gv-line>.<correspondent>.<hash>@txt.voice.google.com — text messages
// All of Ryan's ~8 GV numbers are antiquated legacy-campaign lines, so EVERY
// GV forward — whichever line, whichever sender — is a Legacy DM lead. We key
// off the correspondent named in the body (never the GV line), so it doesn't
// matter how many lines exist or which one a text came through. Match the
// whole voice.google.com domain family, not a single address — otherwise text
// notifications slip past into the generic email path and become junk leads
// with a google-gateway "email" (the bug Ryan hit 2026-06-29).
function isGoogleVoice(senderEmail: string): boolean {
  const s = senderEmail.toLowerCase().trim()
  if (s === GOOGLE_VOICE_SENDER) return true
  const domain = s.split("@")[1] || ""
  return domain === "voice.google.com" || domain.endsWith(".voice.google.com")
}

interface GoogleVoiceParse {
  kind: "text" | "voicemail" | "missed_call" | "unknown"
  // E.164 caller — only when the "from" token is a real 10-digit US number.
  // null for shortcode senders (69866) and anything unresolvable; those are
  // treated as spam and not ingested.
  callerPhone: string | null
  // Underlying message — SMS text or voicemail transcript, GV chrome stripped.
  // Empty for a bare missed call.
  content: string
}

// Lines that are pure Google Voice chrome, not lead content.
function isGvChromeLine(line: string): boolean {
  const t = line.trim()
  if (!t) return true
  if (/^<?https?:\/\//i.test(t)) return true
  if (/voice\.google\.com|accounts\.google\.com/i.test(t)) return true
  if (/^play message$/i.test(t)) return true
  if (/^call back$/i.test(t)) return true
  if (/^your account\b/i.test(t) || /help center/i.test(t)) return true
  if (/to respond to this message/i.test(t)) return true
  if (/launch google voice/i.test(t)) return true
  if (/to avoid missing calls/i.test(t)) return true
  if (/keep google voice/i.test(t)) return true
  if (/^hello .+,$/i.test(t)) return true // "Hello Ryan SVJ,"
  return false
}

// A GV notification header — "New voicemail from (408) 802-9510" etc. Lives
// in the SUBJECT of real GV emails; real bodies open with a voice.google.com
// link and never repeat it. (Assuming the body's first line was the header
// was the 2026-06-09 → 07-03 silent-skip bug: every real forward parsed as
// kind=unknown / no phone and was dropped as "shortcode spam".)
function matchGvHeader(text: string): {
  kind: GoogleVoiceParse["kind"]
  callerPhone: string | null
} | null {
  const t = text.trim()
  if (!t) return null
  let kind: GoogleVoiceParse["kind"]
  if (/new text message/i.test(t)) kind = "text"
  else if (/new voicemail/i.test(t)) kind = "voicemail"
  else if (/new missed call|missed a call/i.test(t)) kind = "missed_call"
  else return null

  // Caller token after "from". A real number → E.164; a shortcode (69866) or
  // anything non-numeric → null (spam, skip ingestion).
  let callerPhone: string | null = null
  const phoneMatch = t.match(
    /from\s+\+?1?[\s.]*\(?(\d{3})\)?[\s.\-]*(\d{3})[\s.\-]*(\d{4})/i
  )
  if (phoneMatch) {
    const n = normalizePhone(`${phoneMatch[1]}${phoneMatch[2]}${phoneMatch[3]}`)
    if (/^\+\d{10,15}$/.test(n)) callerPhone = n
  }
  return { kind, callerPhone }
}

function parseGoogleVoiceForward(subject: string, body: string): GoogleVoiceParse {
  const lines = body.split(/\r?\n/)

  // Subject first, then every body line — covers the real layout (header in
  // subject only), the missed-call body phrasing ("You missed a call from
  // (xxx)"), and synthetic/legacy payloads whose body opens with the header.
  let kind: GoogleVoiceParse["kind"] = "unknown"
  let callerPhone: string | null = null
  for (const cand of [subject || "", ...lines]) {
    const m = matchGvHeader(cand)
    if (!m) continue
    kind = m.kind
    callerPhone = m.callerPhone
    break
  }

  // Content = body minus GV chrome, header echoes, and everything from the
  // "This email was sent to you because…" notification footer down (the
  // footer's prose lines aren't individually recognizable as chrome). A
  // missed call never carries a message — force empty so downstream doesn't
  // triage boilerplate.
  const footerIdx = lines.findIndex((l) =>
    /this email was sent to you because/i.test(l)
  )
  const content =
    kind === "missed_call"
      ? ""
      : (footerIdx >= 0 ? lines.slice(0, footerIdx) : lines)
          .filter((l) => !isGvChromeLine(l) && !matchGvHeader(l))
          .join("\n")
          .replace(/\n{3,}/g, "\n\n")
          .trim()

  return { kind, callerPhone, content }
}

// Ingest a Google Voice forward as a Legacy-DM call/text lead. Returns a
// status object the two POST entry points can fold into their own response.
async function ingestGoogleVoice(args: {
  sb: ReturnType<typeof getLeadsClient>
  subject: string
  body: string
  mailbox: string
  threadId: string | null
  /** Gmail message id (Pub/Sub) or the Apps Script hash — the unique dedupe key. */
  gmailMessageId: string | null
}): Promise<{ skipped?: string; leadId?: string }> {
  const { sb, subject, body, mailbox, threadId } = args
  const parsed = parseGoogleVoiceForward(subject, body)

  // Parser couldn't even classify the forward — that's breakage (Google
  // changed the layout, or a payload shape we've never seen), not spam.
  // Alert loudly: this exact failure mode ran silent for 3+ weeks once
  // (2026-06-09 → 07-03) and dropped every GV lead, including hot ones.
  if (parsed.kind === "unknown" && !parsed.callerPhone) {
    console.error(
      `[email][gv] UNPARSEABLE GV forward — mailbox=${mailbox} subject="${subject.slice(0, 80)}"`
    )
    await sendOpsAlert(
      [
        "⚠️ Google Voice forward could NOT be parsed — lead NOT ingested",
        `📬 ${mailbox}`,
        `✉️ ${escapeHtml(subject.slice(0, 120))}`,
        "Check the GV email layout vs parseGoogleVoiceForward in /api/leads/email.",
      ].join("\n")
    )
    return { skipped: "gv_unparseable" }
  }

  // Shortcode / unresolvable sender → marketing or political SMS blast, never
  // a real seller. Don't ingest (product decision). Log so we still see what
  // hit the line.
  if (!parsed.callerPhone) {
    console.log(
      `[email][gv] Skipping GV forward — no real caller phone (kind=${parsed.kind}) subject="${subject.slice(0, 80)}"`
    )
    return { skipped: "gv_shortcode_spam" }
  }

  const phone = parsed.callerPhone

  // The body's correspondent is one of OUR OWN lines — a Twilio campaign /
  // outbound number, or Ryan's forward-to cell texting his own GV line (e.g.
  // during testing). That's not a prospect. Skip.
  if (isOwnedNumber(phone)) {
    console.log(`[email][gv] Skipping — body number ${phone} is one of our own lines`)
    return { skipped: "gv_own_number" }
  }

  const kindLabel =
    parsed.kind === "text"
      ? "Text message"
      : parsed.kind === "voicemail"
      ? "Voicemail"
      : parsed.kind === "missed_call"
      ? "Missed call"
      : "Message"
  // Name: self-identification in a voicemail transcript wins ("hi, this is
  // John"); otherwise the formatted phone stands in. NEVER "Google Voice".
  const name = extractNameFromBody(parsed.content) || formatPhoneForAlert(phone)
  const content = parsed.content || `${kindLabel} — no message left.`
  const messageText = `${kindLabel} (Google Voice)\n\n${content}`.slice(0, 2000)

  // Dedup on the *caller* (not the shared voice-noreply@ address) + message.
  // Same 50-row window as the per-sender email dedupe below (memo "Known
  // limitations": a burst from one sender slipped past the old limit(5)).
  const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString()
  const { data: existing } = await sb
    .from("leads")
    .select("id, message")
    .eq("caller_phone", phone)
    .not("twilio_number", "is", null)
    .gte("created_at", oneHourAgo)
    .limit(50)
  if (
    existing &&
    existing.some((r) => (r.message || "").slice(0, 200) === messageText.slice(0, 200))
  ) {
    console.log(`[email][gv] Skipping duplicate GV ${parsed.kind} from ${phone}`)
    return { skipped: "duplicate" }
  }

  // Cluster on the caller's phone (or thread) ONLY. We must NOT pass the
  // shared voice-noreply@ address into lookupEmailCluster's email fallback:
  // every GV forward carries that same sender, so the fallback would latch a
  // brand-new caller onto whatever stale voice-noreply@ row sorts newest and
  // inherit its campaign + status — the exact identity/status bleed the
  // 2026-06-09 fix set out to kill (it bit a real prospect 2026-06-29: a new
  // GV text lead inherited a dead row's status + direct_mail_email drip).
  // Passing "" makes the email branch a guaranteed no-op.
  const cluster = await lookupEmailCluster({
    sb, phone, threadId, senderEmail: "",
  })
  const inheritedStatus = cluster?.status ?? "new"

  // Real caller w/ phone, no email → direct_mail_call: same drip + follow-up
  // as any other direct-mail call lead. Re-engagements carry the cluster's
  // existing clock without resetting it.
  const dripFields: Record<string, unknown> = !cluster
    ? {
        drip_campaign_type: "direct_mail_call",
        drip_touch_number: 0,
        last_drip_sent_at: new Date().toISOString(),
      }
    : cluster.dripCampaignType
    ? { drip_campaign_type: cluster.dripCampaignType }
    : {}

  // Triage the spoken/written content; a bare missed call has nothing to read.
  const triage =
    parsed.kind === "missed_call" && !parsed.content
      ? null
      : await triageEmailLead(subject, content, { sender: phone })

  // Atomic dedupe (2026-10-21): the partial unique index on gmail_message_id
  // rejects the second notification for the same forward; the fuzzy
  // last-hour check above stays as the second line.
  const ins = await insertEmailLead(sb, {
    lead_type: "email",
    source_type: "direct_mail",
    source: "Legacy DM",
    twilio_number: `email:${mailbox}`,
    caller_phone: phone,
    name,
    email: null,
    message: messageText,
    gmail_message_id: args.gmailMessageId,
    ai_notes: triage?.summary ?? null,
    // Lets autoLinkMailRecord (called after insert) match the mailed record.
    property_address: triage?.property_address ?? null,
    suggested_reply: triage?.suggestedReply || null,
    moment: triage?.moment ?? null,
    moment_at: triage?.moment ? new Date().toISOString() : null,
    status: triage?.is_dead ? "dead" : inheritedStatus,
    temperature: triage?.temperature ?? null,
    // /api/follow-ups keys off recommended_followup_date, so these are what
    // let an inbound email reach the worklist at all. Null unless the
    // sender's own words justified a date (see triageEmailLead).
    recommended_followup_date: triage?.recommended_followup_date ?? null,
    followup_reason: triage?.followup_reason ?? null,
    followup_generated_at: triage ? new Date().toISOString() : null,
    gmail_thread_id: threadId,
    ...dripFields,
  })
  if (ins.duplicate) {
    console.log(`[email][gv] duplicate notification for ${args.gmailMessageId} — ${parsed.kind} from ${phone}`)
    return { skipped: "duplicate" }
  }
  if (ins.error) {
    console.error(`[email][gv] Insert failed:`, ins.error)
    return { skipped: "insert_failed" }
  }
  const insertedId = ins.id as string
  console.log(`[email][gv] Inserted Legacy DM lead ${insertedId} — ${parsed.kind} from ${phone}`)
  // Someone already do-not-contact writing again: this row stays DNC too.
  await inheritContactDnc(sb, insertedId, { phone, email: null })

  if (cluster?.dripCampaignType) {
    try {
      await dedupeClusterStamps(sb, { caller_phone: phone, gmail_thread_id: threadId })
    } catch (e) {
      console.warn("[email][gv] cluster dedupe failed:", e instanceof Error ? e.message : String(e))
    }
  }

  if (insertedId) {
    try {
      const { resolveCampaignId } = await import("@/lib/campaigns")
      const campaignId = await resolveCampaignId({
        source: "Legacy DM", source_type: "direct_mail", created_at: new Date(),
      })
      if (campaignId) await sb.from("leads").update({ campaign_id: campaignId, campaign_via: "line" }).eq("id", insertedId)
    } catch (e) {
      console.warn("[email][gv] campaign attribution failed:", e instanceof Error ? e.message : String(e))
    }
    // Mailed-record link (direct-mail tracking): a returning caller inherits
    // the cluster's record; a fresh row matches on the triaged
    // property_address. This path never called the linker before 2026-10-21
    // (the insert comment claimed it did). After campaign_id so the search
    // scopes to the right list. Non-fatal.
    try {
      const { autoLinkMailRecord } = await import("@/lib/mailMatch")
      await autoLinkMailRecord(sb, insertedId)
    } catch (e) {
      console.warn("[email][gv] mail-record link failed:", e instanceof Error ? e.message : String(e))
    }
  }
  // Automatic status (2026-10-24): read the person's whole history and move
  // New / Active / Nurture. Background so the lead alert isn't held up.
  if (insertedId) {
    const leadIdForStatus = insertedId
    waitUntil(import("@/lib/leadStatus").then(({ runAutoStatusForLead }) => runAutoStatusForLead(leadIdForStatus)).then(() => undefined))
  }

  const lines = [
    "📞 New Legacy DM lead (Google Voice)",
    `👤 ${name}`,
    `📞 ${formatPhoneForAlert(phone)}`,
    `✉️ ${kindLabel}`,
  ]
  if (triage) {
    const tempLabel = triage.is_dead ? "DEAD" : triage.temperature.toUpperCase()
    lines.push(`🤖 AI: <b>${tempLabel}</b> — ${escapeHtml(triage.summary)}`)
  }
  await sendTelegramAlert(lines.join("\n"), { about: { kind: "lead", leadId: insertedId, phone } })
  // Reply Planner: post the plan + draft as a second Telegram message,
  // without blocking the webhook (the target route keeps running).
  await draftOrOptOut(sb, insertedId, messageText, triage, false)

  return { leadId: insertedId }
}

export async function POST(request: Request) {
  let rawBody: any
  try {
    rawBody = await request.json()
  } catch (e) {
    console.error("[email] Failed to parse request body:", e)
    return NextResponse.json({ ok: true })
  }

  // Route 1: Apps Script direct POST (has `mailbox` + `secret` fields)
  if (rawBody?.mailbox && rawBody?.secret) {
    return handleAppsScript(rawBody as AppsScriptPayload)
  }

  // Route 2: Pub/Sub envelope (legacy — kept for future use)
  const envelope = rawBody as PubSubEnvelope
  const dataB64 = envelope?.message?.data
  if (!dataB64) {
    console.warn("[email] Envelope missing message.data; ignoring")
    return NextResponse.json({ ok: true })
  }

  let notification: GmailNotification
  try {
    const decoded = Buffer.from(dataB64, "base64").toString("utf-8")
    notification = JSON.parse(decoded) as GmailNotification
  } catch (e) {
    console.error("[email] Failed to decode notification data:", e)
    return NextResponse.json({ ok: true })
  }

  const emailAddress = (notification.emailAddress || "").toLowerCase()
  const historyId = notification.historyId
  if (!emailAddress || !historyId) {
    console.warn(`[email] Notification missing fields — emailAddress:${!!emailAddress} historyId:${!!historyId}`)
    return NextResponse.json({ ok: true })
  }

  // info@ is the agent email-drip campaign inbox (2026-07-17 brief) — it
  // must NEVER flow into lead ingest. Route to the campaign pipeline, which
  // drops non-campaign mail before touching content (it's Ryan's primary
  // business mailbox).
  if (CAMPAIGN_INBOXES.includes(emailAddress)) {
    await processCampaignInbox(emailAddress)
    return NextResponse.json({ ok: true })
  }

  if (!EMAIL_CAMPAIGN_MAP[emailAddress]) {
    console.warn(`[email] Notification for unmapped address: ${emailAddress}`)
    return NextResponse.json({ ok: true })
  }

  // A shared mailbox (campaigns@ hub) can host a campaign-inbox alias such as
  // ryansvr@: run the campaign pipeline on just the messages addressed to that
  // alias, then lead-ingest the rest (processSingleMessage skips alias mail).
  const campaignAliases = addressesForMailbox(emailAddress).filter((a) => CAMPAIGN_INBOXES.includes(a))
  if (campaignAliases.length) await processCampaignInbox(emailAddress, campaignAliases)

  const campaign = getEmailCampaign(emailAddress)
  console.log(`[email] Pub/Sub notification — ${emailAddress} (${campaign.source}) historyId:${historyId}`)

  await processEmailNotification({ emailAddress, historyId: String(historyId), campaign })
  return NextResponse.json({ ok: true })
}

async function handleAppsScript(payload: AppsScriptPayload): Promise<NextResponse> {
  const expectedSecret = process.env.EMAIL_WEBHOOK_SECRET
  if (!expectedSecret || payload.secret !== expectedSecret) {
    console.warn("[email] Apps Script request with invalid secret")
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 })
  }

  const mailbox = (payload.mailbox || "").toLowerCase()
  if (!EMAIL_CAMPAIGN_MAP[mailbox]) {
    console.warn(`[email] Apps Script payload for unmapped mailbox: ${mailbox}`)
    return NextResponse.json({ ok: true })
  }

  const campaign = getEmailCampaign(mailbox)
  const fromRaw = payload.from || ""
  const subject = payload.subject || "(no subject)"
  const bodyText = stripQuoted(payload.body || "")

  const { name: headerName, email: senderEmail } = parseFromHeader(fromRaw)
  if (!senderEmail) {
    console.warn(`[email] Apps Script payload missing sender email: ${fromRaw}`)
    return NextResponse.json({ ok: true })
  }
  // Self-identification in the body wins over the From-header display name.
  // The lead's spoken/written name is the most authoritative signal —
  // covers Google Voice voicemail forwards (header is always "Google Voice")
  // and any case where the sender's display name is generic/missing/wrong.
  // Header is the safety net when the body has no recognizable
  // self-identification phrase.
  const name = extractNameFromBody(bodyText) || headerName

  // Don't ingest mail sent from any of our own mailboxes — the receiving
  // inbox itself or a reply Ryan sent from a different LRG mailbox. See
  // isOwnAddress.
  if (isOwnAddress(senderEmail)) {
    console.log(`[email] Skipping — sent from an LRG mailbox (${senderEmail})`)
    return NextResponse.json({ ok: true })
  }

  // A mailer-daemon bounce is not a lead — but it IS news Ryan needs
  // (2026-09-09: the 5/16 bounce to Bill Koester was skipped silently and he
  // learned about it from the seller). Stamp the lead + alert, then stop.
  if (isBounceEmail(senderEmail, subject)) {
    await handleBounce({ mailbox, subject, body: bodyText })
    return NextResponse.json({ ok: true, skipped: "bounce" })
  }

  // Apps Script carries no Gmail message id: derive the dedupe key from
  // sender + subject + the first 200 chars of the body so the unique index on
  // leads.gmail_message_id covers this path too (lib/emailDedupe).
  const gmailMessageId = appsScriptMessageId(senderEmail, subject, bodyText)

  // Google Voice forwards (legacy DM line) get their own parse/cluster/spam
  // path — see ingestGoogleVoice. The generic email-lead flow below would
  // merge them all under voice-noreply@ and bleed addresses across callers.
  if (isGoogleVoice(senderEmail)) {
    const res = await ingestGoogleVoice({
      sb: getLeadsClient(), subject, body: bodyText, mailbox, threadId: null,
      gmailMessageId,
    })
    return NextResponse.json({ ok: true, ...res })
  }

  // Extracted as 10 raw digits; normalize to E.164 so the `caller_phone`
  // column matches the format we use everywhere else (call relay, dedup,
  // PATCH path) and the Call button activates without a manual fix-up.
  const rawPhone = extractPhoneFromText(bodyText)
  const phone = rawPhone
    ? (() => {
        const n = normalizePhone(rawPhone)
        return /^\+\d{10,15}$/.test(n) ? n : null
      })()
    : null
  const messageText = `${subject}\n\n${bodyText}`.slice(0, 2000)

  // Dedup: check for same sender + similar message in the last hour.
  // Window is the last 50 rows from this sender (memo "Known limitations":
  // the earlier limit(5) let a burst of more than five emails from one
  // sender in an hour slip past the check and insert duplicates). 50 is
  // far above any real burst while keeping the read cheap.
  const sb = getLeadsClient()
  const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString()
  const { data: existing } = await sb
    .from("leads")
    .select("id, message")
    .eq("lead_type", "email")
    .eq("email", senderEmail)
    .gte("created_at", oneHourAgo)
    .limit(50)
  if (existing && existing.some((r) => (r.message || "").slice(0, 200) === messageText.slice(0, 200))) {
    console.log(`[email] Skipping duplicate from ${senderEmail}`)
    return NextResponse.json({ ok: true, deduplicated: true })
  }

  // Sonnet triage — non-fatal
  const triage = await triageEmailLead(subject, bodyText, { sender: senderEmail })

  // Inherit cluster status + drip metadata so re-engagement doesn't reset to
  // "new" and doesn't double-stamp drip. Apps Script payloads carry no Gmail
  // threadId, so phone → email only.
  const cluster = await lookupEmailCluster({
    sb, phone, threadId: null, senderEmail,
  })
  const inheritedStatus = cluster?.status ?? "new"
  // §6 (2026-10-21): mail to a NOO Q4 alias (source label is a
  // SOURCE_OVERRIDE label) from a known sender is a new lead — "new",
  // is_junk false — unless the cluster has a DNC row. Other aliases inherit.
  const overrideAlias = isSourceOverrideLabel(campaign.source)
  const intake = resolveIntakeStatus({
    override: overrideAlias,
    hasPriorRow: !!cluster,
    inheritedStatus,
    priorSource: cluster?.source ?? null,
    clusterDnc: overrideAlias && cluster ? await clusterHasDnc(sb, { caller_phone: phone, email: senderEmail }) : false,
  })

  // Phase 7B: pick the drip campaign by source bucket. google_ads_email_only
  // upgrades to google_ads_form when caller_phone arrives; direct_mail_email
  // alternates channels mid-cycle once a phone is on the lead.
  const freshDripCampaignType = campaign.source_type === "google_ads"
    ? "google_ads_email_only"
    : "direct_mail_email"
  // Fresh-stamp drip only for genuinely new clusters. Re-engagements carry
  // the cluster's existing campaign forward without resetting the clock; the
  // original intake row owns drip_touch_number / last_drip_sent_at.
  const dripFields: Record<string, unknown> = !cluster
    ? {
        drip_campaign_type: freshDripCampaignType,
        drip_touch_number: 0,
        last_drip_sent_at: new Date().toISOString(),
      }
    : cluster.dripCampaignType
    ? { drip_campaign_type: cluster.dripCampaignType }
    : {}
  // Phase 7C-may8 Bug 5: mobile-home / lot-number flag.
  const isJunkAddr = isMobileHome(bodyText) || isMobileHome(subject)
  // Fake-lead detection — Google Ads leads only for now (direct-mail /
  // MFM campaigns are a different audience and excluded). Fresh leads
  // only: a returning known lead must not get re-flagged every time it
  // replies. `spam` is null for non-Google-Ads or re-engagements, which
  // suppresses both the review banner and the alert.
  const spam =
    cluster || campaign.source_type !== "google_ads"
      ? null
      : scoreLeadSpam({ name, email: senderEmail, phone })
  // Atomic dedupe (2026-10-21): gmail_message_id is the "as:<sha1>" key
  // computed above; the partial unique index rejects a second delivery of
  // the same mail. The fuzzy last-hour check above is the second line.
  const ins = await insertEmailLead(sb, {
    lead_type: "email",
    source_type: campaign.source_type,
    source: campaign.source,
    // `email:<receiving-mailbox>` (NOT null) — `isOutbound()` keys off
    // null === outbound. Email leads from a sender are inbound, so we
    // need a non-null value. Encoding the receiving mailbox lets the
    // /api/leads/email-reply route know which mailbox to send replies
    // from without an extra lookup.
    twilio_number: `email:${mailbox}`,
    caller_phone: phone,
    name,
    email: senderEmail,
    message: messageText,
    gmail_message_id: gmailMessageId,
    ai_notes: triage?.summary ?? null,
    // Lets autoLinkMailRecord (called after insert) match the mailed record.
    property_address: triage?.property_address ?? null,
    suggested_reply: triage?.suggestedReply || null,
    moment: triage?.moment ?? null,
    moment_at: triage?.moment ? new Date().toISOString() : null,
    // Triage's dead verdict (hostile / wrong person) still wins over the
    // §6 reset — unchanged.
    status: triage?.is_dead ? "dead" : intake.status,
    temperature: triage?.temperature ?? null,
    // /api/follow-ups keys off recommended_followup_date, so these are what
    // let an inbound email reach the worklist at all. Null unless the
    // sender's own words justified a date (see triageEmailLead).
    recommended_followup_date: triage?.recommended_followup_date ?? null,
    followup_reason: triage?.followup_reason ?? null,
    followup_generated_at: triage ? new Date().toISOString() : null,
    // This mail's own junk signal (mobile-home address) wins; otherwise a
    // §6 reset writes false so the old cluster's junk flag doesn't bury it.
    is_junk: isJunkAddr ? true : intake.isJunk === false ? false : undefined,
    // Suspected-fake review banner (suggested_status + reason). {} when
    // the lead is clean or is a re-engagement — spreads harmlessly.
    ...(spam ? spamReviewColumns(spam) : {}),
    ...dripFields,
  })
  if (ins.duplicate) {
    console.log(`[email] duplicate notification for ${gmailMessageId} from ${senderEmail}`)
    return NextResponse.json({ ok: true, deduplicated: true })
  }
  if (ins.error) {
    console.error(`[email] Insert failed:`, ins.error)
    return NextResponse.json({ ok: false, error: "insert_failed" }, { status: 500 })
  }
  const insertedId = ins.id as string

  console.log(`[email] Inserted email lead ${insertedId} from ${senderEmail} (${campaign.source})`)
  // Someone already do-not-contact writing again: this row stays DNC too.
  await inheritContactDnc(sb, insertedId, { phone, email: senderEmail })

  // Re-engagement carried the cluster's drip stamp onto this new event
  // row. Sweep so exactly ONE row drives the drip engine (same fix as the
  // voice/sms routes). No-op when the cluster has ≤1 stamped row.
  if (cluster?.dripCampaignType) {
    try {
      await dedupeClusterStamps(sb, { caller_phone: phone, email: senderEmail })
    } catch (e) {
      console.warn("[email] cluster dedupe failed:", e instanceof Error ? e.message : String(e))
    }
  }

  // Campaign attribution — best-effort, doesn't fail ingest if it returns null.
  if (insertedId) {
    try {
      const { resolveCampaignId } = await import("@/lib/campaigns")
      const campaignId = await resolveCampaignId({ source: campaign.source, source_type: campaign.source_type, created_at: new Date() })
      if (campaignId) {
        await sb.from("leads").update({ campaign_id: campaignId, campaign_via: "line" }).eq("id", insertedId)
      }
    } catch (e) {
      console.warn("[email] campaign attribution failed:", e instanceof Error ? e.message : String(e))
    }
  }
  if (insertedId) {
    // Mailed-record link (direct-mail tracking): a returning caller inherits
    // the cluster's record; a fresh row waits for triage to fill name/address.
    try {
      const { autoLinkMailRecord } = await import("@/lib/mailMatch")
      await autoLinkMailRecord(sb, insertedId)
    } catch (e) {
      console.warn("[email] mail-record link failed:", e instanceof Error ? e.message : String(e))
    }
  }
  // Automatic status (2026-10-24): read the person's whole history and move
  // New / Active / Nurture. Background so the lead alert isn't held up.
  if (insertedId) {
    const leadIdForStatus = insertedId
    waitUntil(import("@/lib/leadStatus").then(({ runAutoStatusForLead }) => runAutoStatusForLead(leadIdForStatus)).then(() => undefined))
  }

  const lines = [
    `📧 New email lead${intake.reset ? RESET_TO_NEW_SUFFIX : ""}`,
    `[${formatCampaignLabel(campaign.source)}]`,
    `👤 ${name || "(no name)"}`,
    `📧 ${senderEmail}`,
  ]
  if (phone) lines.push(`📞 ${formatPhoneForAlert(phone)}`)
  if (triage) {
    const tempLabel = triage.is_dead ? "DEAD" : triage.temperature.toUpperCase()
    lines.push(`🤖 AI: <b>${tempLabel}</b> — ${escapeHtml(triage.summary)}`)
  }
  // Append the fake-lead warning to the alert Ryan already gets — one
  // note with all the context, not a second message. No-op when clean.
  if (spam) lines.push(...spamAlertLines(spam))
  await sendTelegramAlert(lines.join("\n"), { about: { kind: "lead", leadId: insertedId, email: senderEmail, phone: phone || null } })
  // Reply Planner: plan + draft as a second message (non-blocking).
  await draftOrOptOut(sb, insertedId, messageText, triage, !!(spam && spam.suspicious))

  return NextResponse.json({ ok: true, leadId: insertedId })
}

async function processEmailNotification(args: {
  emailAddress: string
  historyId: string
  campaign: { source: string; source_type: string }
}): Promise<void> {
  const { emailAddress, historyId, campaign } = args
  try {
    const gmail = getGmailClient(emailAddress)
    const messageIds = await fetchRecentInboxMessageIds(gmail)
    if (messageIds.length === 0) {
      console.log(`[email] No recent inbox messages for ${emailAddress} (notif historyId=${historyId})`)
      return
    }
    console.log(`[email] Scanning ${messageIds.length} recent message(s) for ${emailAddress}`)
    for (const messageId of messageIds) {
      try {
        await processSingleMessage({ gmail, messageId, emailAddress, campaign })
      } catch (e) {
        console.error(`[email] Failed to process message ${messageId}:`, e)
      }
    }
  } catch (e) {
    console.error("[email] Background processing threw:", e)
  }
}

async function processSingleMessage(args: {
  gmail: gmail_v1.Gmail
  messageId: string
  emailAddress: string
  campaign: { source: string; source_type: string }
}): Promise<void> {
  const { gmail, messageId, emailAddress } = args

  // Fetch the full message payload so we have headers + body.
  const { data: message } = await gmail.users.messages.get({
    userId: "me",
    id: messageId,
    format: "full",
  })

  // Skip Gmail "CHAT" or items we don't want surfaced as leads.
  const labelIds = message.labelIds || []
  if (!labelIds.includes("INBOX")) {
    console.log(`[email] Skipping ${messageId} — not in INBOX`)
    return
  }

  const headers = message.payload?.headers
  const fromHeader = getHeader(headers, "From")
  const subject = getHeader(headers, "Subject") || "(no subject)"
  const { name: headerName, email: senderEmail } = parseFromHeader(fromHeader)
  if (!senderEmail) {
    console.warn(`[email] ${messageId} missing usable From header: ${fromHeader}`)
    return
  }

  // Alias-aware attribution (2026-10-12): the address the mail was sent TO
  // picks the campaign label, and replies go back out as that address.
  // Mail addressed to a campaign-inbox alias belongs to the agent-email
  // pipeline, which the Pub/Sub handler already ran for this notification.
  const recipient = resolveRecipientCampaign(headers, emailAddress)
  if (CAMPAIGN_INBOXES.includes(recipient.address)) {
    console.log(`[email] Skipping ${messageId} — addressed to campaign inbox alias ${recipient.address}`)
    return
  }
  const campaign = recipient.campaign
  const replyAddress = recipient.address
  // Don't ingest mail sent from any of our own mailboxes — the receiving
  // inbox itself (Ryan testing) or a reply Ryan sent to a lead from a
  // different LRG mailbox (which would otherwise be born as a bogus inbound
  // lead named after the From display name). See isOwnAddress.
  if (isOwnAddress(senderEmail)) {
    console.log(`[email] Skipping ${messageId} — sent from an LRG mailbox (${senderEmail})`)
    return
  }

  const bodyText = extractPlainBody(message.payload)

  // A mailer-daemon bounce is not a lead — but it IS news Ryan needs (see
  // the Apps Script path). Stamp the lead + alert, then stop.
  if (isBounceEmail(senderEmail, subject)) {
    await handleBounce({
      mailbox: emailAddress,
      subject,
      body: bodyText,
      failedRecipientsHeader: getHeader(headers, "X-Failed-Recipients") || null,
    })
    return
  }

  // Google Voice forwards (legacy DM line) — dedicated parse/cluster/spam
  // path. See ingestGoogleVoice + the handleAppsScript call site.
  if (isGoogleVoice(senderEmail)) {
    await ingestGoogleVoice({
      sb: getLeadsClient(), subject, body: bodyText,
      mailbox: emailAddress, threadId: message.threadId || null,
      gmailMessageId: messageId,
    })
    return
  }

  // Self-identification in the body wins over the From-header display name
  // (covers Google Voice forwarded voicemails + any lead whose header name
  // is generic/missing/wrong). Header is the safety net.
  const name = extractNameFromBody(bodyText) || headerName
  // Extracted as 10 raw digits; normalize to E.164 so the `caller_phone`
  // column matches the format we use everywhere else (call relay, dedup,
  // PATCH path) and the Call button activates without a manual fix-up.
  const rawPhone = extractPhoneFromText(bodyText)
  const phone = rawPhone
    ? (() => {
        const n = normalizePhone(rawPhone)
        return /^\+\d{10,15}$/.test(n) ? n : null
      })()
    : null

  // Idempotency: Pub/Sub redeliveries can repeat the same gmail messageId.
  // We dedupe by checking for an existing email-lead row from this sender
  // with matching message text within the last hour. If one exists, skip.
  // Limit 50 — high enough to absorb a busy thread (the 5 previously here
  // would silently miss matches when more than 5 emails from one sender
  // landed in the same hour during burst testing).
  const sb = getLeadsClient()
  const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString()
  const { data: existing } = await sb
    .from("leads")
    .select("id, message")
    .eq("lead_type", "email")
    .eq("email", senderEmail)
    .gte("created_at", oneHourAgo)
    .limit(50)
  const messageText = `${subject}\n\n${bodyText}`.slice(0, 2000)
  if (existing && existing.some((r) => (r.message || "").slice(0, 200) === messageText.slice(0, 200))) {
    console.log(`[email] Skipping duplicate of ${messageId} from ${senderEmail}`)
    return
  }

  // Triage with Sonnet — non-fatal; null leaves the lead with the inherited
  // cluster status (or "new" for fresh callers) and Ryan sees it untouched.
  const triage = await triageEmailLead(subject, bodyText, { sender: senderEmail })

  // Inherit cluster status + drip metadata (see lookupEmailCluster above).
  const cluster = await lookupEmailCluster({
    sb, phone, threadId: message.threadId || null, senderEmail,
  })
  const inheritedStatus = cluster?.status ?? "new"
  // §6 (2026-10-21): see handleAppsScript — a NOO Q4 alias resets a known
  // sender to New unless the cluster is DNC.
  const overrideAlias = isSourceOverrideLabel(campaign.source)
  const intake = resolveIntakeStatus({
    override: overrideAlias,
    hasPriorRow: !!cluster,
    inheritedStatus,
    priorSource: cluster?.source ?? null,
    clusterDnc: overrideAlias && cluster
      ? await clusterHasDnc(sb, { caller_phone: phone, email: senderEmail, gmail_thread_id: message.threadId || null })
      : false,
  })

  // Phase 7B: same drip-campaign mapping as handleAppsScript above.
  const freshDripCampaignType = campaign.source_type === "google_ads"
    ? "google_ads_email_only"
    : "direct_mail_email"
  // Fresh-stamp drip only for genuinely new clusters; re-engagements carry
  // the cluster's existing campaign forward without resetting the clock.
  const dripFields: Record<string, unknown> = !cluster
    ? {
        drip_campaign_type: freshDripCampaignType,
        drip_touch_number: 0,
        last_drip_sent_at: new Date().toISOString(),
      }
    : cluster.dripCampaignType
    ? { drip_campaign_type: cluster.dripCampaignType }
    : {}
  // Phase 7C-may8 Bug 5: mobile-home / lot-number flag.
  const isJunkAddr = isMobileHome(bodyText) || isMobileHome(subject)
  // Fake-lead detection — Google Ads + fresh leads only (see handleAppsScript).
  const spam =
    cluster || campaign.source_type !== "google_ads"
      ? null
      : scoreLeadSpam({ name, email: senderEmail, phone })
  // Atomic dedupe (2026-10-21): the Gmail message id goes on the row and
  // the partial unique index rejects the second Pub/Sub delivery of the
  // same message — the race the fuzzy last-hour check above let through.
  const ins = await insertEmailLead(sb, {
    lead_type: "email",
    source_type: campaign.source_type,
    source: campaign.source,
    // See twilio_number explanation in handleAppsScript above — non-null
    // string with the receiving mailbox so isOutbound() returns false and
    // the email-reply route knows which address to send from (an alias
    // resolves to its real mailbox via resolveMailbox).
    twilio_number: `email:${replyAddress}`,
    caller_phone: phone,
    name,
    email: senderEmail,
    message: messageText,
    gmail_message_id: messageId,
    ai_notes: triage?.summary ?? null,
    // Lets autoLinkMailRecord (called after insert) match the mailed record.
    property_address: triage?.property_address ?? null,
    suggested_reply: triage?.suggestedReply || null,
    moment: triage?.moment ?? null,
    moment_at: triage?.moment ? new Date().toISOString() : null,
    // Triage's dead verdict (hostile / wrong person) still wins over the
    // §6 reset — unchanged.
    status: triage?.is_dead ? "dead" : intake.status,
    temperature: triage?.temperature ?? null,
    // /api/follow-ups keys off recommended_followup_date, so these are what
    // let an inbound email reach the worklist at all. Null unless the
    // sender's own words justified a date (see triageEmailLead).
    recommended_followup_date: triage?.recommended_followup_date ?? null,
    followup_reason: triage?.followup_reason ?? null,
    followup_generated_at: triage ? new Date().toISOString() : null,
    // This mail's own junk signal (mobile-home address) wins; otherwise a
    // §6 reset writes false so the old cluster's junk flag doesn't bury it.
    is_junk: isJunkAddr ? true : intake.isJunk === false ? false : undefined,
    // Suspected-fake review banner — {} when clean or a re-engagement.
    ...(spam ? spamReviewColumns(spam) : {}),
    // Persist the Gmail threadId so the Leads-tab card can pull the full
    // back-and-forth via /api/leads/sync-email when Ryan expands it. Falls
    // back to null when the message has no thread (rare — Gmail always
    // assigns one for inbound mail).
    gmail_thread_id: message.threadId || null,
    ...dripFields,
  })
  if (ins.duplicate) {
    // Normal: Pub/Sub re-delivered, or two notifications covered one
    // message. Not an alert.
    console.log(`[email] duplicate notification for ${messageId} from ${senderEmail}`)
    return
  }
  if (ins.error) {
    console.error(`[email] Insert failed for ${messageId}:`, ins.error)
    return
  }
  const insertedId = ins.id as string
  console.log(`[email] Inserted email lead ${insertedId} from ${senderEmail} (${campaign.source})`)
  // Someone already do-not-contact writing again: this row stays DNC too.
  await inheritContactDnc(sb, insertedId, { phone, email: senderEmail })

  // Re-engagement carried the cluster's drip stamp onto this new event
  // row — sweep so the engine sees one driver row.
  if (cluster?.dripCampaignType) {
    try {
      await dedupeClusterStamps(sb, {
        caller_phone: phone,
        email: senderEmail,
        gmail_thread_id: message.threadId || null,
      })
    } catch (e) {
      console.warn("[email] cluster dedupe failed:", e instanceof Error ? e.message : String(e))
    }
  }

  if (insertedId) {
    try {
      const { resolveCampaignId } = await import("@/lib/campaigns")
      const campaignId = await resolveCampaignId({ source: campaign.source, source_type: campaign.source_type, created_at: new Date() })
      if (campaignId) {
        await sb.from("leads").update({ campaign_id: campaignId, campaign_via: "line" }).eq("id", insertedId)
      }
    } catch (e) {
      console.warn("[email] campaign attribution failed:", e instanceof Error ? e.message : String(e))
    }
  }
  if (insertedId) {
    // Mailed-record link (direct-mail tracking): a returning caller inherits
    // the cluster's record; a fresh row waits for triage to fill name/address.
    try {
      const { autoLinkMailRecord } = await import("@/lib/mailMatch")
      await autoLinkMailRecord(sb, insertedId)
    } catch (e) {
      console.warn("[email] mail-record link failed:", e instanceof Error ? e.message : String(e))
    }
  }
  // Automatic status (2026-10-24): read the person's whole history and move
  // New / Active / Nurture. Background so the lead alert isn't held up.
  if (insertedId) {
    const leadIdForStatus = insertedId
    waitUntil(import("@/lib/leadStatus").then(({ runAutoStatusForLead }) => runAutoStatusForLead(leadIdForStatus)).then(() => undefined))
  }

  const lines = [
    `📧 New email lead${intake.reset ? RESET_TO_NEW_SUFFIX : ""}`,
    `[${formatCampaignLabel(campaign.source)}]`,
    `👤 ${name || "(no name)"}`,
    `📧 ${senderEmail}`,
  ]
  if (phone) lines.push(`📞 ${formatPhoneForAlert(phone)}`)
  if (triage) {
    const tempLabel = triage.is_dead ? "DEAD" : triage.temperature.toUpperCase()
    lines.push(`🤖 AI: <b>${tempLabel}</b> — ${escapeHtml(triage.summary)}`)
  }
  // Append the fake-lead warning to the alert — no-op when clean.
  if (spam) lines.push(...spamAlertLines(spam))
  await sendTelegramAlert(lines.join("\n"), { about: { kind: "lead", leadId: insertedId, email: senderEmail, phone: phone || null } })
  // Reply Planner: plan + draft as a second message (non-blocking).
  await draftOrOptOut(sb, insertedId, messageText, triage, !!(spam && spam.suspicious))
}

// ─── Gmail helpers (lib/leads.ts owns the JWT client; helpers here stay
// local because they're only used by the inbound-message processing path)

// List inbox messages received within the last hour, newest first. We can't
// use Gmail's `history.list` keyed by the Pub/Sub-supplied historyId — that
// API returns events strictly *after* startHistoryId, but the notification's
// historyId is already the post-event watermark, so it always returns 0
// (verified in production). Scanning recent inbox messages every notification
// is stateless and cheap; processSingleMessage's per-sender dedup handles the
// re-delivery case.
async function fetchRecentInboxMessageIds(
  gmail: gmail_v1.Gmail
): Promise<string[]> {
  try {
    const { data } = await gmail.users.messages.list({
      userId: "me",
      q: "in:inbox newer_than:1h",
      maxResults: 25,
    })
    return (data.messages || []).map((m) => m.id || "").filter(Boolean)
  } catch (e) {
    console.error(`[email] messages.list failed:`, e)
    return []
  }
}

function getHeader(
  headers: gmail_v1.Schema$MessagePartHeader[] | undefined,
  name: string
): string {
  if (!headers) return ""
  const lower = name.toLowerCase()
  for (const h of headers) {
    if ((h.name || "").toLowerCase() === lower) return h.value || ""
  }
  return ""
}

// Best-effort: pull a name out of the email body when the From header has
// no display name (bare email like "pat@gmail.com" → null). Tries a few
// natural-language patterns customers actually use ("my name is X",
// "I'm X", "this is X"). Strict title-case + 1–3 words to avoid grabbing
// random fragments. Returns null if nothing fits — caller falls back to
// whatever parseFromHeader produced (which may also be null).
function extractNameFromBody(text: string): string | null {
  if (!text) return null
  // Prefix is case-tolerant ([Mm]y, [Tt]his) so we catch transcripts that
  // capitalize the start of a sentence; capture is strict title-case so we
  // don't grab "Chris Bola my number" or "Pat smith and". Trailing
  // (?=\W|$) anchors to a word boundary, preventing greedy {0,2} from
  // overrunning into the next clause.
  const patterns = [
    /\b[Mm]y name is ([A-Z][a-z]+(?: [A-Z][a-z]+){0,2})(?=\W|$)/,
    /\bI(?:'m| am) ([A-Z][a-z]+(?: [A-Z][a-z]+){0,2})(?=\W|$)/,
    /\b[Tt]his is ([A-Z][a-z]+(?: [A-Z][a-z]+){0,2})(?=\W|$)/,
  ]
  for (const re of patterns) {
    const m = re.exec(text)
    if (m && m[1]) return m[1].trim()
  }
  return null
}

// A bounce came back to one of the lead mailboxes. Find the lead by the
// failed recipient, stamp a [BOUNCE] line on its notes so the card shows it,
// and tell Ryan on Telegram — with the name and property so he knows who to
// chase for a working address. Never silent: an unparseable DSN still alerts
// with the subject. Best-effort throughout; a bounce must never 5xx the
// webhook (Pub/Sub would retry and re-alert).
async function handleBounce(args: {
  mailbox: string
  subject: string
  body: string
  failedRecipientsHeader?: string | null
}): Promise<void> {
  const { mailbox, subject } = args
  try {
    const { recipient, reason } = parseBounce({ body: args.body, failedRecipientsHeader: args.failedRecipientsHeader })
    const why = reason || "no reason given by the remote server"
    console.warn(`[email] BOUNCE in ${mailbox} — to=${recipient ?? "?"} — ${why} — ${subject}`)

    if (!recipient) {
      await sendTelegramAlert(
        [
          "⚠️ <b>Email bounced</b> — couldn't read who it was to",
          `📮 from ${escapeHtml(mailbox)}`,
          `📝 ${escapeHtml(subject)}`,
          "Check the mailbox's inbox for the Mail Delivery Subsystem message.",
        ].join("\n")
      )
      return
    }

    const sb = getLeadsClient()
    const { data: rows } = await sb
      .from("leads")
      .select("id, name, property_address, caller_phone, twilio_number, notes, created_at")
      .ilike("email", recipient)
      .order("created_at", { ascending: false })
      .limit(50)
    const cluster = (rows ?? []) as {
      id: string
      name: string | null
      property_address: string | null
      caller_phone: string | null
      twilio_number: string | null
      notes: string | null
      created_at: string
    }[]

    const name = cluster.map((r) => r.name).find((n) => n && n.trim()) || null
    const property = cluster.map((r) => r.property_address).find((p) => p && p.trim()) || null
    const phone = cluster.map((r) => r.caller_phone).find((p) => p && p.trim()) || null

    if (cluster.length > 0) {
      // The card reads notes off the most recent inbound row (groupLeads'
      // statusSource); fall back to the newest row when there's no inbound.
      const target = cluster.find((r) => r.twilio_number) ?? cluster[0]
      const stamp = `[BOUNCE ${new Date().toISOString().slice(0, 10)}] ${recipient} — ${why}`
      const notes = (target.notes || "").trim()
      if (!notes.includes(stamp)) {
        const { error } = await sb
          .from("leads")
          .update({ notes: notes ? `${stamp}\n${notes}` : stamp })
          .eq("id", target.id)
        if (error) console.error(`[email] bounce note failed for ${target.id}:`, error.message)
      }
    }

    const lines = [
      "⚠️ <b>Email bounced</b> — the lead did not get your message",
      `👤 ${escapeHtml(name || "(lead not found by this email)")}${property ? ` · ${escapeHtml(property)}` : ""}`,
      `📧 to ${escapeHtml(recipient)} · from ${escapeHtml(mailbox)}`,
      `❌ ${escapeHtml(why)}`,
      `📝 ${escapeHtml(subject)}`,
    ]
    if (phone) lines.push(`📞 ${formatPhoneForAlert(phone)}`)
    lines.push(
      cluster.length > 0
        ? "Fix the email on the lead card (pencil next to the address), then resend."
        : "No lead carries this email — it may have been edited since the send."
    )
    await sendTelegramAlert(lines.join("\n"), { about: cluster.length ? { kind: "lead", leadId: (cluster.find((r) => r.twilio_number) ?? cluster[0]).id, phone } : null })
  } catch (e) {
    console.error("[email] handleBounce threw:", e instanceof Error ? e.message : String(e))
  }
}

// True when the sender is one of our own Workspace mailboxes. The exact
// receiving-mailbox check (senderEmail === emailAddress) only caught replies
// sent from the *same* inbox that received them; it missed the common case of
// Ryan replying to a lead from a *different* LRG mailbox (e.g. answering a
// ryansvj@ thread from info@ or ryan@). Those self-sends were ingested as
// brand-new inbound leads named after the From display name ("Info Info").
// Matching the whole lrghomes.com domain covers every campaign mailbox plus
// info@/ryan@ and any future internal address. The reply still lives in the
// Gmail thread and surfaces in the Leads-tab card via /api/leads/sync-email,
// so skipping ingestion loses nothing.
function isOwnAddress(addr: string): boolean {
  return addr.toLowerCase().endsWith("@lrghomes.com")
}

function parseFromHeader(value: string): { name: string | null; email: string | null } {
  if (!value) return { name: null, email: null }
  const m = value.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/)
  if (m) {
    const name = m[1].trim() || null
    const email = m[2].trim().toLowerCase() || null
    return { name, email }
  }
  const bare = value.trim().toLowerCase()
  if (/^[^\s@]+@[^\s@]+$/.test(bare)) return { name: null, email: bare }
  return { name: null, email: null }
}

function extractPlainBody(payload: gmail_v1.Schema$MessagePart | undefined): string {
  if (!payload) return ""
  const plain = findPart(payload, "text/plain")
  if (plain) return stripQuoted(decodePart(plain))
  const html = findPart(payload, "text/html")
  if (html) return stripQuoted(stripHtml(decodePart(html)))
  if (payload.body?.data) return stripQuoted(decodeBase64Url(payload.body.data))
  return ""
}

function findPart(
  part: gmail_v1.Schema$MessagePart,
  mime: string
): gmail_v1.Schema$MessagePart | null {
  if (part.mimeType === mime && part.body?.data) return part
  if (part.parts) {
    for (const child of part.parts) {
      const found = findPart(child, mime)
      if (found) return found
    }
  }
  return null
}

function decodePart(part: gmail_v1.Schema$MessagePart): string {
  if (!part.body?.data) return ""
  return decodeBase64Url(part.body.data)
}

function decodeBase64Url(data: string): string {
  try {
    const normalized = data.replace(/-/g, "+").replace(/_/g, "/")
    return Buffer.from(normalized, "base64").toString("utf-8")
  } catch {
    return ""
  }
}

function stripHtml(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim()
}

// Drop replied-to history so the AI sees only the new content.
function stripQuoted(text: string): string {
  const lines = text.split(/\r?\n/)
  const out: string[] = []
  for (const line of lines) {
    if (/^On .+ wrote:\s*$/i.test(line.trim())) break
    if (/^-{2,}\s*Original Message\s*-{2,}$/i.test(line.trim())) break
    if (line.trim().startsWith(">")) continue
    out.push(line)
  }
  return out.join("\n").trim()
}

// A direct-mail reply email routinely quotes the original mailer — which
// prints Ryan's callback number — so the naive "first 10 digits wins" grabbed
// Ryan's number and merged the lead onto the wrong cluster. Skip any match
// that is one of LRG's own lines (isOwnedNumber in lib/leads.ts: the Twilio
// campaign numbers, the outbound caller-ID line, the forward-to cell).
function extractPhoneFromText(text: string): string | null {
  if (!text) return null
  const re = /(?:\+?1[\s.\-]*)?\(?(\d{3})\)?[\s.\-]*(\d{3})[\s.\-]*(\d{4})/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    const digits = `${m[1]}${m[2]}${m[3]}`
    if (isOwnedNumber(digits)) continue // skip Ryan's / Twilio's own numbers
    return digits
  }
  return null
}

function formatPhoneForAlert(input: string): string {
  // Accepts either bare 10 digits or E.164 (+1XXXXXXXXXX). Strip non-digits
  // and take the last 10 to render as "(XXX) XXX-XXXX". Returns input as-is
  // if we can't get a clean 10-digit US number.
  const digits = input.replace(/\D/g, "")
  const last10 = digits.length > 10 ? digits.slice(-10) : digits
  if (last10.length !== 10) return input
  return `(${last10.slice(0, 3)}) ${last10.slice(3, 6)}-${last10.slice(6)}`
}

function escapeHtml(s: string): string {
  return s.replace(/[<>&]/g, (c) => (c === "<" ? "&lt;" : c === ">" ? "&gt;" : "&amp;"))
}

// Telegram alert label — pretty up the bare campaign code so the message
// reads "[Campaign A]" rather than "[MFM-A]".
function formatCampaignLabel(source: string): string {
  if (source === "MFM-A") return "Campaign A"
  if (source === "MFM-B") return "Campaign B"
  return source
}

// Seller email opt-outs (2026-11-03): an explicit remove request — the AI's
// is_dnc or the shared phrase list on the sender's own words (quoted thread
// stripped) — is a DNC: whole contact flagged, mailed address matched onto
// the do-not-contact list, outreach halted, and the "you're off my list"
// confirmation drafted for Ryan's ✅. Everything else drafts as before.
async function draftOrOptOut(
  sb: ReturnType<typeof getLeadsClient>,
  leadId: string,
  text: string | null,
  triage: { is_dead: boolean; is_dnc?: boolean; property_address?: string | null } | null,
  suspicious: boolean
): Promise<void> {
  const own = String(text ?? "").split(/\n\s*On [^\n]{0,200}wrote:|\n>|\n-{2,}\s*Original Message/i)[0]
  if (!suspicious && (triage?.is_dnc === true || explicitOptOutPhrase(own))) {
    const out = await markContactDnc(sb, leadId, { addedBy: "ai", heardAddress: triage?.property_address ?? own, optOutText: own })
    await sendTelegramAlert(`🚫 Email opt-out — DNC'd\n${optOutMailLines(out)}`)
    await triggerTelegramDraft(leadId)
    return
  }
  // Already do-not-contact (inheritContactDnc flagged the row): no reply
  // draft, same as a text from them.
  const { data: row } = await sb.from("leads").select("is_dnc").eq("id", leadId).maybeSingle()
  if (row?.is_dnc) return
  if (triage && !triage.is_dead && !suspicious) await triggerTelegramDraft(leadId)
}
