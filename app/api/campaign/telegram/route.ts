import { NextResponse } from "next/server"
import { coachDraftFromTelegram, findPlannerDraftByTgMessage, redraftFromTelegram, sendPlannerDraft, dismissPlannerDraft } from "@/lib/reply/telegram"
import { getLeadsClient, lookupLeadName, normalizeE164, sendLeadSms } from "@/lib/leads"
import { alertSubjectFor, type AlertSubject } from "@/lib/alertSubject"
import { approveBatch, setPaused, campaignStatusLine } from "@/lib/campaignBatch"
import { resolveSender, setSenderPaused, recordCanaryVerdict, recordPostmaster } from "@/lib/campaignSenders"
import { autoSendStatusLine, describeAutoSend, setAutoTouch } from "@/lib/campaignAutoSend"
import { waitUntil } from "@vercel/functions"
import { sidecarHeaders } from "@/lib/sidecar"
import { sendAgentsLineText, startAgentsLineRelayCall } from "@/lib/campaignSms"
import { contactPhoneByName, sendCampaignEmailReply } from "@/lib/campaignEmail"
import {
  attachDraftMessageId,
  discardPendingDraft,
  draftCampaignEmail,
  findDraftByTgMessage,
  postCampaignDraft,
  reviseCampaignDraft,
  sendPendingDraft,
  type DraftResult,
} from "@/lib/campaignDraft"
import {
  applyTemplateCopy,
  discardTemplateCopy,
  reviseTemplateCopy,
  reviseTemplatePending,
  type CopyResult,
} from "@/lib/campaignTemplates"
import {
  extractContactFromImage,
  findDuplicates,
  formatMergedMessage,
  formatPending,
  insertRelationship,
  isMainCommand,
  makeMainPhone,
  parseCaptionHints,
  parseMergedMessage,
  parsePending,
  parseRenameCommand,
  recategorizeRelationship,
  deleteRelationship,
  renameRelationshipByPhone,
  retierRelationship,
  type ExtractedContact,
  type ImageMediaType,
  type Tier,
} from "@/lib/contactIntake"
import { CALENDAR_INTENT_RE, createCalendarEvent, deleteCalendarEvent, extractEvent, formatWhen, type ExtractedEvent } from "@/lib/calendarIntake"
import { buildPhotoSummary, planPhoto, PHOTO_SOURCE, REL_CAT_PREFIX, REL_DEL_PREFIX, type ContactOutcome, type EventOutcome, type PhotoPlan } from "@/lib/photoBrain"
import { gatherQr } from "@/lib/photoQr"
import { APPT_UNDO_PREFIX, CAL_UNDO_PREFIX, findLeadForEvent, getClusterAppointment, pacificDayOf, setClusterAppointment, undoAppointment } from "@/lib/appointments"
import { INBOX_CB_PREFIX, advanceSetup, answerInboxQuestion, bindReplyPrompt, cardForReplyPrompt, draftDealReply, findInboxByTgMessage, handleInboxCallback, handleInboxCommand, looksLikeQuestion, recordInboxReply, takeOpenReplyPrompt } from "@/lib/inboxAgent"
import { CYCLE_DISAGREE_PREFIX } from "@/lib/marketCycle/card"
import { checkpointById, storeRyanNote } from "@/lib/marketCycle/data"
import { OFFER_CB_PREFIX, applyOfferText, getOfferDraft, handleOfferCallback, isOfferMessage, promptForTerms, sendOfferHelp, startOffer } from "@/lib/offerBot"
import { cycleRegistryOn, parseOwnCommand, runOwnCommand, type OwnCommand } from "@/lib/cycleRegistry"
import { startLeadCall } from "@/lib/leadCall"
import { LEAD_CALL_CB_PREFIX } from "@/lib/websiteLead"
import { DEAL_CB_PREFIX } from "@/lib/dealTracker"
import { LADDER_CB_PREFIX, LADDER_LABEL, ladderButtons, parseLadderCallback, setLadder } from "@/lib/agentLadder"
import { handleDealCallback, handleDealDraftReply } from "@/lib/dealTrackerTelegram"
import { tgBotToken, tgMessageKey, type TgBot } from "@/lib/tgBots"
import { AsyncLocalStorage } from "node:async_hooks"

// Dedicated campaign-bot webhook — the ZERO-TOKEN action path (2026-07-23,
// Ryan: "get the thinking time down... maybe even no tokens"). The campaign
// bot sends every campaign alert; this route handles what comes back:
//
//   • Button taps (callback_query): "call:<10digits>" → relay call (rings
//     Ryan's cell from the agents line, announces, connects). ~1s, no AI.
//   • Text replies to an alert: "call her back"-style intents → relay call;
//     anything else → sent as an SMS from the agents line to the number in
//     the replied-to alert. Deterministic string handling, no AI.
//
// Thadius/OpenClaw never sees this traffic — its polling is a different bot.
// Auth: Telegram echoes the secret we set at webhook registration
// (scripts/setup-campaign-bot.mjs). Fail closed without it.

export const dynamic = "force-dynamic"
export const runtime = "nodejs"
// draft:/photo intake wait on a Claude API call; planner redrafts run the
// Opus writer in waitUntil after the webhook has answered. 300 since the
// photo brain (2026-11-18): QR link fetch + an Opus vision plan + several
// inserts / calendar writes all run in one waitUntil.
export const maxDuration = 300

const CALL_INTENT_RE = /^(please\s+)?call(\s+(her|him|them|back))*(\s+back)?[.!\s]*$/i

type TgMessage = {
  message_id?: number
  chat?: { id?: number }
  text?: string
  caption?: string
  photo?: Array<{ file_id: string; file_size?: number; width?: number; height?: number }>
  document?: { file_id: string; mime_type?: string; file_size?: number }
  reply_to_message?: { message_id?: number; text?: string; caption?: string }
  /** present on callback_query.message — the buttons the tapped message carries */
  reply_markup?: { inline_keyboard?: Array<Array<{ text: string; callback_data?: string }>> }
}
type TgCallback = { id?: string; data: string; message?: TgMessage; from?: { id?: number } }
type TgUpdate = {
  update_id?: number
  message?: TgMessage
  callback_query?: { id?: string; data?: string; message?: TgMessage; from?: { id?: number } }
}

// Update ids are per bot — key them "<bot>:<id>" so a helper-bot update never
// shadows a Marketing-bot one.
const seen = new Map<string, number>()
function isDup(id: string): boolean {
  const now = Date.now()
  for (const k of Array.from(seen.keys())) if (now - (seen.get(k) ?? 0) > 5 * 60_000) seen.delete(k)
  if (seen.has(id)) return true
  seen.set(id, now)
  return false
}

// Which bot this request answers as (2026-12-09). The Marketing bot's own
// webhook = "marketing"; an update the side agent forwards from the helper
// bot (@LRGHelperBot, long-polled on the mini) runs inside
// botScope.run("helper") so every tg() call below — answers, edits, replies,
// file downloads — goes out with the helper token. Only this route's tg()
// reads it; lib senders pick their bot explicitly.
const botScope = new AsyncLocalStorage<TgBot>()
function currentBot(): TgBot {
  return botScope.getStore() ?? "marketing"
}
function botToken(): string | undefined {
  return tgBotToken(currentBot())
}

async function tg(
  method: string,
  body: Record<string, unknown>
): Promise<{ ok?: boolean; result?: { message_id?: number } } | null> {
  const token = botToken()
  if (!token) return null
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
    return (await res.json()) as { ok?: boolean; result?: { message_id?: number } }
  } catch (e) {
    console.error(`[campaign-tg] ${method} failed:`, e instanceof Error ? e.message : String(e))
    return null
  }
}

/** Post a draft (new or revised) with its action buttons and link the
 * Telegram message back to the draft row so reply-to-draft revising works. */
// Lives in lib/campaignDraft since 2026-11-11 so lib/alertReply posts a
// card-found AGENT REPLY draft the same way.
async function postDraft(chatId: number, replyToMessageId: number | undefined, out: DraftResult): Promise<void> {
  await postCampaignDraft(out, replyToMessageId, chatId)
}

/** Post a template-copy preview with Apply/Discard buttons. */
async function postCopyPreview(chatId: number, replyToMessageId: number | undefined, out: CopyResult): Promise<void> {
  const payload = {
    chat_id: chatId,
    text: `📄 T${out.touch} template rewrite (rendered for "Alex"):\n\n————————————\nSubject: ${out.preview?.subject}\n————————————\n${out.preview?.body}\n————————————\n\n✅ Apply updates the template AND re-renders every un-sent T${out.touch} draft in the queue. Reply to THIS message with tweaks to revise. Nothing changes until you tap ✅.`,
    reply_markup: {
      inline_keyboard: [[
        { text: "✅ Apply", callback_data: `capply:${out.eventId}` },
        { text: "❌ Discard", callback_data: `cdisc:${out.eventId}` },
      ]],
    },
  }
  let sent = await tg("sendMessage", {
    ...payload,
    ...(replyToMessageId ? { reply_to_message_id: replyToMessageId, allow_sending_without_reply: true } : {}),
  })
  if (!sent?.ok) sent = await tg("sendMessage", payload)
  const tgId = sent?.result?.message_id
  if (out.eventId && typeof tgId === "number") await attachDraftMessageId(out.eventId, tgId)
}

/** Download a Telegram file by file_id → base64 + media type. */
// Mac mini bridge rescue (2026-10-30): the sidecar runs ~/bin/claude-remote-ctl.py.
// `reboot` is the real machine restart (sudoers allows exactly that command).
async function runMini(chatId: number, verb: "status" | "cleanup" | "restart" | "reboot", replyTo?: number) {
  let text: string
  try {
    const res = await fetch(`${process.env.SIDECAR_URL || "http://localhost:5799"}/mini/${verb}`, {
      method: verb === "status" ? "GET" : "POST",
      headers: sidecarHeaders(),
      signal: AbortSignal.timeout(55_000),
    })
    const j = (await res.json().catch(() => ({}))) as { text?: string; error?: string }
    text = j.text || `⚠️ mini ${verb}: ${j.error || `HTTP ${res.status}`}`
  } catch (e) {
    text = `🔴 Can't reach the Mac mini (${e instanceof Error ? e.message : String(e)}). It may be asleep, off, or its internet/tunnel is down — nothing can restart it remotely until it's back online.`
  }
  await tg("sendMessage", { chat_id: chatId, text, reply_to_message_id: replyTo })
}

async function tgDownload(fileId: string): Promise<{ base64: string; mediaType: ImageMediaType } | { error: string }> {
  const token = botToken()
  if (!token) return { error: "bot token not set" }
  const meta = (await tg("getFile", { file_id: fileId })) as { ok?: boolean; result?: { file_path?: string } } | null
  const path = meta?.result?.file_path
  if (!meta?.ok || !path) return { error: "Telegram getFile failed" }
  const res = await fetch(`https://api.telegram.org/file/bot${token}/${path}`)
  if (!res.ok) return { error: `download failed (${res.status})` }
  const buf = Buffer.from(await res.arrayBuffer())
  if (buf.length > 15 * 1024 * 1024) return { error: "image too large" }
  const ext = path.toLowerCase().split(".").pop()
  const mediaType: ImageMediaType =
    ext === "png" ? "image/png" : ext === "gif" ? "image/gif" : ext === "webp" ? "image/webp" : "image/jpeg"
  return { base64: buf.toString("base64"), mediaType }
}

function fmtPhone(p: string | null): string {
  return p ? `(${p.slice(0, 3)}) ${p.slice(3, 6)}-${p.slice(6)}` : "no phone"
}

/** Final step of contact intake: insert + confirm. Assumes required fields present. */
async function addContactAndReport(chatId: number, replyTo: number | undefined, c: ExtractedContact): Promise<void> {
  const out = await insertRelationship({
    name: c.name!,
    phone: c.phone,
    email: c.email,
    category: c.category!,
    tier: c.tier ?? "C",
    source: c.source,
    notes: c.notes,
  })
  await tg("sendMessage", {
    chat_id: chatId,
    text: out.success
      ? `✅ Added ${c.name} (${c.category} / Tier ${c.tier ?? "C"}) — ${fmtPhone(c.phone)}${c.email ? `, ${c.email}` : ""}. Live in Mission Control → Relationships.${c.tier ? "" : " Tier defaulted to C — say the word to re-tier."}`
      : `❌ Add failed — ${out.error}. Nothing was written.`,
    ...(replyTo ? { reply_to_message_id: replyTo, allow_sending_without_reply: true } : {}),
  })
}

const HELP_TEXT = "Reply to a specific alert to act on it (tap-and-reply). Buttons on alerts work too. Send any photo or screenshot — a business card, a table of cards, a QR code on someone's phone, a text about a call, an event flyer or invite — and I'll add the people to Relationships and put the calls/events on your calendar. A note is optional (e.g. \"all agents from the Santa Clara meetup, tier B\"). To put something on the calendar by text, just say it: \"appointment with Ana at 123 Main St tomorrow 2pm\". Reply to a call alert with \"name: Dave Chen, agent, tier B\" to name a new contact."

/** Text or photo(+caption) → Google Calendar event (2026-08-21, replaces the
 * Thadius calendar-events skill). Creates immediately when unambiguous;
 * asks one question otherwise.
 *
 * `fallback` (2026-11-05): the message matched no command and carries no
 * calendar keyword — "Add an appointment with Dana at 12 Oak St tomorrow at
 * 5 PM" used to get the help text. It is read as an event anyway; the help
 * text goes out only when the reader says it isn't one.
 *
 * When the event names a lead (first name + address), it also becomes the
 * Appointment on that lead's card (lib/appointments). */
async function handleCalendar(chatId: number, msg: TgMessage, text: string, opts?: { fallback?: boolean }): Promise<void> {
  let image: { base64: string; mediaType: ImageMediaType } | undefined
  const fileId = msg.photo?.length ? msg.photo[msg.photo.length - 1].file_id : msg.document?.file_id
  if (fileId) {
    const img = await tgDownload(fileId)
    if ("error" in img) {
      await tg("sendMessage", { chat_id: chatId, text: `⚠️ Couldn't fetch the image — ${img.error}`, reply_to_message_id: msg.message_id })
      return
    }
    image = img
  }
  const { event, error } = await extractEvent({ text, image })
  if (!event) {
    await tg("sendMessage", { chat_id: chatId, text: opts?.fallback ? HELP_TEXT : `⚠️ Couldn't read an event — ${error}`, reply_to_message_id: msg.message_id })
    return
  }
  if (opts?.fallback && event.isEvent === false) {
    await tg("sendMessage", { chat_id: chatId, text: HELP_TEXT, reply_to_message_id: msg.message_id })
    return
  }
  if (event.question || !event.summary || !event.start || !event.end) {
    await tg("sendMessage", {
      chat_id: chatId,
      text: `🤔 ${event.question ?? "I couldn't pin down the date/time."}${event.summary ? ` (for: ${event.summary})` : ""}\nReply with the detail and the calendar keyword, e.g. "cal: Thursday 2pm".`,
      reply_to_message_id: msg.message_id,
    })
    return
  }
  const booked = await bookEvent({ ...event, summary: event.summary, start: event.start, end: event.end })
  await tg("sendMessage", {
    chat_id: chatId,
    text: booked.text,
    reply_to_message_id: msg.message_id,
    disable_web_page_preview: true,
    ...(booked.undo ? { reply_markup: { inline_keyboard: [[{ text: "↩️ Undo", callback_data: booked.undo }]] } } : {}),
  })
}

type BookableEvent = ExtractedEvent & { summary: string; start: string; end: string }

/** Create one calendar event (or spot it's already on the lead card) — the
 *  body of handleCalendar, shared with the photo brain (2026-11-18).
 *  `text` is the stand-alone reply handleCalendar has always sent; `line` is
 *  the shorter form for the photo summary; `undo` the ↩️ callback, if any. */
async function bookEvent(event: BookableEvent): Promise<{ text: string; line: string; undo: string | null }> {
  // A named lead → the same event is their Appointment milestone. If their
  // card already holds this day's appointment with a calendar event (booked
  // from the call), say so instead of adding a second event.
  const sb = getLeadsClient()
  let found: { leadId: string; name: string } | null = null
  try {
    found = await findLeadForEvent(sb, { person: event.person ?? null, location: event.location, summary: event.summary })
  } catch (e) {
    console.error("[campaign-tg] lead lookup threw:", e instanceof Error ? e.message : String(e))
  }
  const day = event.allDay ? event.start : pacificDayOf(event.start)
  if (found && day) {
    const cur = await getClusterAppointment(sb, found.leadId)
    if (cur?.date === day && cur.details?.event_id) {
      const d = cur.details
      const when = d.end && /T\d{2}:/.test(d.start) ? formatWhen({ start: d.start, end: d.end, allDay: false }) : day
      return {
        text: `📅 Already booked — ${found.name}: ${when}${d.location ? `\n📍 ${d.location}` : ""}\nIt's on the lead card and your calendar, so I didn't add it twice.${d.html_link ? `\n${d.html_link}` : ""}`,
        line: `📅 Already booked — ${found.name}: ${when} (on the lead card and your calendar, not added twice)`,
        undo: `${APPT_UNDO_PREFIX}${found.leadId}`,
      }
    }
  }
  const out = await createCalendarEvent(event)
  let linked: { leadId: string; name: string } | null = null
  if (out.success) {
    try {
      if (found && day) {
        const set = await setClusterAppointment(sb, found.leadId, {
          date: day,
          details: { start: event.start, end: event.end, location: event.location, with: event.person ?? null, event_id: out.id ?? null, html_link: out.htmlLink ?? null, source: "telegram", set_at: new Date().toISOString() },
        })
        if (set.ok) linked = found
        else console.error("[campaign-tg] appointment link failed:", set.error)
      }
    } catch (e) {
      console.error("[campaign-tg] appointment link threw:", e instanceof Error ? e.message : String(e))
    }
  }
  const undo = linked ? `${APPT_UNDO_PREFIX}${linked.leadId}` : out.id ? `${CAL_UNDO_PREFIX}${out.id}` : null
  return {
    text: out.success
      ? `📅 ${out.summary} — ${out.when}${event.location ? `\n📍 ${event.location}` : ""}${linked ? `\n👤 Also set as the appointment on ${linked.name}'s lead card.` : ""}${out.htmlLink ? `\n${out.htmlLink}` : ""}`
      : `⚠️ Not added — ${out.error}`,
    line: out.success
      ? `📅 ${out.summary} — ${out.when}${event.location ? `\n    📍 ${event.location}` : ""}${linked ? `\n    👤 Also set as the appointment on ${linked.name}'s lead card.` : ""}`
      : `⚠️ ${event.summary} — not added to the calendar: ${out.error}`,
    undo: out.success && undo && undo.length <= 64 ? undo : null,
  }
}

/** Photo (+ caption) → Relationships contact. Replaces the old Thadius
 * mc-relationships skill (2026-08-20). Dedup first, fast-path add when
 * nothing required is missing, otherwise ask for just the missing field. */
async function handleContactPhoto(chatId: number, msg: TgMessage): Promise<void> {
  const caption = msg.caption ?? ""
  const fileId = msg.photo?.length ? msg.photo[msg.photo.length - 1].file_id : msg.document?.file_id
  if (!fileId) return
  const img = await tgDownload(fileId)
  if ("error" in img) {
    await tg("sendMessage", { chat_id: chatId, text: `⚠️ Couldn't fetch the image — ${img.error}`, reply_to_message_id: msg.message_id })
    return
  }
  const { contact, error } = await extractContactFromImage({ imageBase64: img.base64, mediaType: img.mediaType, caption })
  if (!contact) {
    await tg("sendMessage", { chat_id: chatId, text: `⚠️ Couldn't read a contact from that image — ${error}`, reply_to_message_id: msg.message_id })
    return
  }
  // Caption is authoritative for category/tier — deterministic parse wins.
  const hints = parseCaptionHints(caption)
  if (hints.category) contact.category = hints.category
  if (hints.tier) contact.tier = hints.tier

  const missing: string[] = []
  if (!contact.name) missing.push("name")
  if (!contact.phone && !contact.email) missing.push("a phone or email")
  if (!contact.category) missing.push("category (Agent / Vendor / Personal / PM / Investor / PrivateMoney)")
  if (missing.length) {
    await tg("sendMessage", {
      chat_id: chatId,
      text: `⚠️ Not added — I read ${contact.name ?? "no name"}, ${fmtPhone(contact.phone)}${contact.email ? `, ${contact.email}` : ""} but still need: ${missing.join(", ")}. Re-send the screenshot with those in the caption.`,
      reply_to_message_id: msg.message_id,
    })
    return
  }

  const dups = await findDuplicates(contact)
  if (dups.length) {
    await tg("sendMessage", { chat_id: chatId, text: formatPending(contact, dups), reply_to_message_id: msg.message_id })
    return
  }
  if (contact.uncertain || contact.otherNames.length) {
    await tg("sendMessage", {
      chat_id: chatId,
      text: `${formatPending(contact, []).split("\n\n")[0]}\n\n🤔 I'm not fully sure about that read${contact.otherNames.length ? ` (also saw: ${contact.otherNames.join(", ")})` : ""}. Reply to THIS message "add" to add it, or "skip".`,
      reply_to_message_id: msg.message_id,
    })
    return
  }
  await addContactAndReport(chatId, msg.message_id, contact)
}

/** Every photo / image document → one plan (lib/photoBrain, 2026-11-18): any
 * QR is decoded in code (and its link fetched), Opus reads the image + the
 * optional note and lists the contacts to add and the events to book; this
 * runs them and sends ONE summary with per-contact category / undo buttons.
 *
 * Returns false only when nothing has happened yet (no file, the planner
 * failed) — the caller then falls back to the old caption-routed flow. Once
 * the plan is executing, a crash is reported instead: falling back then
 * could add the same contact twice. */
async function handlePhotoBrain(chatId: number, msg: TgMessage): Promise<boolean> {
  const note = msg.caption ?? ""
  const fileId = msg.photo?.length ? msg.photo[msg.photo.length - 1].file_id : msg.document?.file_id
  if (!fileId) return false
  const img = await tgDownload(fileId)
  if ("error" in img) {
    await tg("sendMessage", { chat_id: chatId, text: `⚠️ Couldn't fetch the image — ${img.error}`, reply_to_message_id: msg.message_id })
    return true
  }
  const { findings, notes } = await gatherQr(Buffer.from(img.base64, "base64"))
  const { plan, error } = await planPhoto({ image: img, note, qr: findings })
  if (!plan) {
    console.error("[campaign-tg] photo brain plan failed — falling back:", error)
    return false
  }
  try {
    await runPhotoPlan(chatId, msg, plan, notes)
  } catch (e) {
    console.error("[campaign-tg] photo brain run failed:", e instanceof Error ? e.message : String(e))
    await tg("sendMessage", {
      chat_id: chatId,
      text: `⚠️ That photo half-worked and then crashed — ${e instanceof Error ? e.message : String(e)}. Check Relationships / your calendar before re-sending it.`,
      reply_to_message_id: msg.message_id,
    })
  }
  return true
}

async function runPhotoPlan(chatId: number, msg: TgMessage, plan: PhotoPlan, qrNotes: string[]): Promise<void> {
  const reply = { reply_to_message_id: msg.message_id, allow_sending_without_reply: true }
  if (plan.kind === "unclear" || (!plan.contacts.length && !plan.events.length)) {
    await tg("sendMessage", {
      chat_id: chatId,
      text: `🤔 ${plan.question ?? "I couldn't tell what you want done with that photo."}\nResend it with a short note — e.g. "add these agents", "lender, tier B" or "put this call on my calendar".${qrNotes.length ? `\nℹ️ ${qrNotes.join("\nℹ️ ")}` : ""}`,
      ...reply,
    })
    return
  }

  // Contacts one at a time, so two copies of the same card in one photo
  // dedupe against each other.
  const contacts: ContactOutcome[] = []
  for (const c of plan.contacts) {
    if (!c.name) {
      const reach = [c.phone ? fmtPhone(c.phone) : null, c.email].filter(Boolean).join(", ")
      contacts.push({ status: "skipped", reason: `Skipped a card with no name${reach ? ` (${reach})` : ""} — resend with the name in the note.` })
      continue
    }
    const tier: Tier = c.tier ?? "C"
    try {
      const dups = await findDuplicates({ name: c.name, phone: c.phone, email: c.email })
      if (dups.length) {
        const pending: ExtractedContact = {
          name: c.name, phone: c.phone, email: c.email, category: c.category, tier: c.tier,
          source: PHOTO_SOURCE, notes: c.notes, otherNames: [], uncertain: c.uncertain,
        }
        await tg("sendMessage", { chat_id: chatId, text: formatPending(pending, dups), ...reply })
        contacts.push({ status: "duplicate", name: c.name })
        continue
      }
      const out = await insertRelationship({
        name: c.name, phone: c.phone, email: c.email, category: c.category, tier,
        source: PHOTO_SOURCE, notes: c.notes,
      })
      if (out.success && out.id) {
        contacts.push({
          status: "added", id: out.id, name: c.name, category: c.category, tier,
          phone: c.phone, email: c.email, alternatives: c.categoryAlternatives, uncertain: c.uncertain,
        })
      } else {
        contacts.push({ status: "failed", name: c.name, error: out.error ?? "insert failed" })
      }
    } catch (e) {
      contacts.push({ status: "failed", name: c.name, error: e instanceof Error ? e.message : String(e) })
    }
  }

  const events: EventOutcome[] = []
  for (const ev of plan.events) {
    try {
      const b = await bookEvent(ev)
      events.push({ line: b.line, undo: b.undo, label: ev.summary.length > 24 ? `${ev.summary.slice(0, 23)}…` : ev.summary })
    } catch (e) {
      events.push({ line: `⚠️ ${ev.summary} — not added to the calendar: ${e instanceof Error ? e.message : String(e)}`, undo: null, label: ev.summary })
    }
  }

  const { text, keyboard } = buildPhotoSummary({ contacts, events, notes: qrNotes, question: plan.question })
  await tg("sendMessage", {
    chat_id: chatId,
    text,
    ...reply,
    disable_web_page_preview: true,
    ...(keyboard.length ? { reply_markup: { inline_keyboard: keyboard } } : {}),
  })
}

/** Reply to a ⏸ PENDING CONTACT message: add / add anyway / update / skip. */
async function handlePendingReply(chatId: number, msg: TgMessage, pendingText: string, body: string): Promise<boolean> {
  const pending = parsePending(pendingText)
  if (!pending) return false
  const b = body.toLowerCase().trim()
  const c = pending.contact
  if (/^(skip|no|cancel|nevermind|never mind)\b/.test(b)) {
    await tg("sendMessage", { chat_id: chatId, text: "👍 Skipped — nothing written.", reply_to_message_id: msg.message_id })
    return true
  }
  if (/^(update|re-?tier|retier)\b/.test(b)) {
    const id8 = pending.dupIds[0]
    const tierM = /\b([a-e])\b/i.exec(b.replace(/^(update|re-?tier|retier)/, ""))
    const tier = (tierM ? tierM[1].toUpperCase() : c.tier ?? "C") as Tier
    if (!id8) {
      await tg("sendMessage", { chat_id: chatId, text: "⚠️ No existing contact to update in that message.", reply_to_message_id: msg.message_id })
      return true
    }
    const dups = await findDuplicates(c)
    const target = dups.find((d) => d.id.startsWith(id8))
    if (!target) {
      await tg("sendMessage", { chat_id: chatId, text: "⚠️ Couldn't find that existing contact anymore.", reply_to_message_id: msg.message_id })
      return true
    }
    const out = await retierRelationship(target.id, tier)
    await tg("sendMessage", {
      chat_id: chatId,
      text: out.success ? `✅ ${target.name} re-tiered to ${tier}.` : `❌ Update failed — ${out.error}`,
      reply_to_message_id: msg.message_id,
    })
    return true
  }
  if (/^(add|yes|go|add anyway|add it|add as new)\b/.test(b) || /^(a|add)$/.test(b)) {
    // Tier override inline: "add as B"
    const tierM = /\b(?:as|tier|level)\s+([a-e])\b/i.exec(b)
    if (tierM) c.tier = tierM[1].toUpperCase() as Tier
    // A photo-brain card may have neither phone nor email (it's added anyway
    // and flagged); the older flows still require one.
    if (!c.name || !c.category || (!c.phone && !c.email && c.source !== PHOTO_SOURCE)) {
      await tg("sendMessage", { chat_id: chatId, text: "⚠️ That pending contact is missing required fields — re-send the screenshot.", reply_to_message_id: msg.message_id })
      return true
    }
    await addContactAndReport(chatId, msg.message_id, c)
    return true
  }
  await tg("sendMessage", {
    chat_id: chatId,
    text: 'Reply "add anyway", "update" (optionally with a tier letter), or "skip".',
    reply_to_message_id: msg.message_id,
  })
  return true
}

function extractPhone(text: string): string | null {
  const m = text.match(/\((\d{3})\)\s?(\d{3})-(\d{4})/)
  return m ? `${m[1]}${m[2]}${m[3]}` : null
}

// Lead-line alerts embed the lead phone in E.164 ("+1408…") or, for
// email/DM leads, as "(xxx) xxx-xxxx" under a "New … lead" header.
function leadPhoneFromAlert(text: string): string | null {
  const e164 = text.match(/\+\d{10,15}/)?.[0]
  if (e164) return normalizeE164(e164) || e164
  const header = /\bnew (lead|[\w ]*lead|recording)\b/i.test(text) && !/agents line/i.test(text)
  const ten = header ? extractPhone(text) : null
  return ten ? `+1${ten}` : null
}

// The Relationships contact on an office-line or agents-line alert that
// predates telegram_alert_subjects, read from the alert's text.
async function legacyRelationshipSubject(text: string): Promise<AlertSubject | null> {
  const sb = getLeadsClient()
  if (/(Office|Business card) line (text|call)/i.test(text)) {
    const { officeAlertContact } = await import("@/lib/office-reply")
    const c = await officeAlertContact(sb, text.replace(/(Office|Business card) line call/i, "Business card line text"))
    return c ? { kind: "relationship", relationshipId: c.rel.id, phone: c.to, line: "office" } : null
  }
  if (/Agents line/i.test(text)) {
    const { agentsLineAbout } = await import("@/lib/agentsLineInbound")
    return agentsLineAbout(sb, extractPhone(text))
  }
  return null
}

// What a bare "Draft:" means: write the reply the message plainly calls for.
const BLANK_DRAFT_GIST = "No specific guidance from Ryan. Read their latest message and write the natural, obvious next reply in his voice: answer what they asked or said, move the conversation forward, and don't invent any facts, numbers or commitments."

// Market-cycle Disagree note: a reply to the ✋ prompt (or to the card
// itself, or typed right after the tap) → ryan_note on that checkpoint.
// true = handled.
async function cycleNoteReply(
  chatId: number,
  msg: TgMessage,
  body: string,
  repliedText: string,
  repliedTgId: number,
  openPrompt: { promptMid: number; cardMid: number } | null
): Promise<boolean> {
  if (!(/^✋ What's off with the market-cycle checkpoint|^📊 Market cycle —/.test(repliedText) || openPrompt)) return false
  const bot = currentBot()
  const cardMid = openPrompt?.cardMid ?? (await cardForReplyPrompt(repliedTgId, bot).catch(() => null)) ?? repliedTgId
  const date = await storeRyanNote(getLeadsClient(), tgMessageKey(bot, cardMid), body).catch((e) => {
    console.error("[cycle] storeRyanNote:", e instanceof Error ? e.message : String(e))
    return null
  })
  if (!date) return false
  await tg("sendMessage", { chat_id: chatId, text: `📝 Noted on the ${date} checkpoint — it goes in front of the next review.`, reply_to_message_id: msg.message_id })
  return true
}

// Inbox Agent message (filing proposal / interview question / rules doc /
// open loop / deal screen): the reply is a correction or an answer, never
// something to send. true = handled.
async function inboxReply(chatId: number, msg: TgMessage, body: string, repliedTgId: number): Promise<boolean> {
  const inboxRef = await findInboxByTgMessage(repliedTgId, currentBot())
  if (!inboxRef) return false
  // A question ("what did Lisa say about the per diem?") is answered from
  // the thread; a deal follow-up after 👀 gets Sonnet + the OM; anything
  // else is a correction/answer. Slow paths ack first and finish in
  // waitUntil so Telegram never re-delivers the update.
  const isQuestion = looksLikeQuestion(body) && !/^(done|snooze)\b/i.test(body)
  const slow = isQuestion || inboxRef.kind === "screen" || inboxRef.kind === "draft"
  if (slow) await tg("sendMessage", { chat_id: chatId, text: inboxRef.kind === "draft" && !isQuestion ? "✍️ Redrafting…" : inboxRef.kind === "screen" && !isQuestion ? "🔎 Digging in…" : "🔎 Checking the thread…", reply_to_message_id: msg.message_id })
  const job = (async () => {
    const answer = isQuestion ? await answerInboxQuestion(inboxRef, body) : await recordInboxReply(inboxRef, body)
    await tg("sendMessage", { chat_id: chatId, text: answer, reply_to_message_id: msg.message_id, disable_web_page_preview: true })
    if (!isQuestion && inboxRef.kind === "interview") waitUntil(advanceSetup().catch((e) => console.error("[inbox] advanceSetup:", e instanceof Error ? e.message : String(e))))
  })()
  if (slow) {
    waitUntil(job.catch(async (e) => {
      await tg("sendMessage", { chat_id: chatId, text: `⚠️ Couldn't answer — ${e instanceof Error ? e.message : String(e)}`, reply_to_message_id: msg.message_id })
    }))
  } else await job
  return true
}

// Market-cycle card ✋ Disagree (briefs/BRIEF_MARKET_CYCLE_TRACKER_2026-11-01.md
// §3.5): a force-reply prompt bound to the card; the typed answer lands
// on the checkpoint as ryan_note (reply branch below).
async function cycleDisagreeTap(cb: TgCallback, chatId: number): Promise<void> {
  const id = cb.data.slice(CYCLE_DISAGREE_PREFIX.length)
  const cp = /^[0-9a-f-]{36}$/.test(id) ? await checkpointById(getLeadsClient(), id).catch(() => null) : null
  await tg("answerCallbackQuery", { callback_query_id: cb.id, text: cp ? "Tell me what's off" : "⚠️ Checkpoint not found" })
  const cardMid = cb.message?.message_id
  if (cp && typeof cardMid === "number") {
    const sent = await tg("sendMessage", {
      chat_id: chatId,
      text: `✋ What's off with the market-cycle checkpoint of ${cp.date}? Your note is stored on it and shown at the next review.`,
      reply_to_message_id: cardMid,
      reply_markup: { force_reply: true, input_field_placeholder: "What's off?" },
    })
    const promptMid = sent?.result?.message_id
    if (typeof promptMid === "number") await bindReplyPrompt(promptMid, cardMid, currentBot()).catch((e) => console.error("[cycle] bindReplyPrompt:", e instanceof Error ? e.message : String(e)))
  }
}

// Inbox Agent (2026-09-24): filing approvals, interview answers, open
// loops, deal screens. Supabase-only here; the Mac mini worker executes.
async function inboxTap(cb: TgCallback, chatId: number | undefined): Promise<void> {
  // ✉️ Reply on a deal card: Sonnet + the thread takes 10-30 s — ack now,
  // draft in the background, post the draft card with Send/Edit/Dismiss.
  const sr = /^ix:sr:([0-9a-f-]{36})$/.exec(cb.data)
  if (sr) {
    await tg("answerCallbackQuery", { callback_query_id: cb.id, text: "Drafting…" })
    await tg("sendMessage", { chat_id: chatId, text: "✍️ Drafting a reply in your voice…", reply_to_message_id: cb.message?.message_id })
    waitUntil(draftDealReply(sr[1]).then(async (out) => {
      if (!out.ok) await tg("sendMessage", { chat_id: chatId, text: `⚠️ Couldn't draft — ${out.error}`, reply_to_message_id: cb.message?.message_id })
    }))
    return
  }
  const out = await handleInboxCallback(cb.data)
  // Setup answers advance the queue right away (next question, or the
  // convention write-up in the background) instead of waiting for the
  // worker's 5-minute pass.
  if (/^ix:i[os]:/.test(cb.data)) waitUntil(advanceSetup().catch((e) => console.error("[inbox] advanceSetup:", e instanceof Error ? e.message : String(e))))
  await tg("answerCallbackQuery", { callback_query_id: cb.id, text: out.toast })
  if (out.clearButtons) {
    await tg("editMessageReplyMarkup", { chat_id: chatId, message_id: cb.message?.message_id, reply_markup: { inline_keyboard: [] } })
  }
  if (out.text) {
    const sent = await tg("sendMessage", {
      chat_id: chatId,
      text: out.text,
      reply_to_message_id: cb.message?.message_id,
      ...(out.buttons ? { reply_markup: { inline_keyboard: out.buttons.map((r) => r.map((b) => ({ text: b.text, callback_data: b.data }))) } } : {}),
      // force_reply: the phone opens the reply box on this prompt by itself;
      // bindReplyPrompt ties the prompt back to the card (2026-10-18).
      ...(out.promptReply ? { reply_markup: { force_reply: true, input_field_placeholder: out.promptReply.slice(0, 64) } } : {}),
    })
    const promptMid = sent?.result?.message_id
    const cardMid = cb.message?.message_id
    if (out.promptReply && typeof promptMid === "number" && typeof cardMid === "number") {
      await bindReplyPrompt(promptMid, cardMid, currentBot()).catch((e) => console.error("[inbox] bindReplyPrompt:", e instanceof Error ? e.message : String(e)))
    }
  }
}

// Helper-bot (@LRGHelperBot) updates the side agent forwards (2026-12-09).
// Only the flows of the cards the helper bot sends: inbox-agent taps (morning
// brief 🧹, open-loop cards, event cards), the market-cycle ✋ Disagree, and
// typed answers to those cards / their prompts. Runs inside
// botScope.run("helper"), so every reply goes out from the helper bot.
// Anything else → handled: false and the side agent answers it itself
// ("mini status", "status", …). Never reaches the lead-texting branches.
async function handleHelperUpdate(update: TgUpdate): Promise<NextResponse> {
  const done = (handled: boolean) => NextResponse.json({ ok: true, handled })
  const allowedChat = process.env.TELEGRAM_CHAT_ID
  const cb = update.callback_query
  if (cb?.data) {
    const chatId = cb.message?.chat?.id
    if (allowedChat && String(chatId) !== String(allowedChat)) return done(true)
    if (cb.data.startsWith(CYCLE_DISAGREE_PREFIX) && typeof chatId === "number") {
      await cycleDisagreeTap(cb as TgCallback, chatId)
      return done(true)
    }
    if (cb.data.startsWith(INBOX_CB_PREFIX)) {
      await inboxTap(cb as TgCallback, chatId)
      return done(true)
    }
    await tg("answerCallbackQuery", { callback_query_id: cb.id, text: "That button doesn't work from the helper bot." })
    return done(true)
  }
  const msg = update.message
  const chatId = msg?.chat?.id
  if (!msg || typeof chatId !== "number") return done(false)
  if (allowedChat && String(chatId) !== String(allowedChat)) return done(true)
  const body = (msg.text || "").trim()
  if (!body) return done(false)
  const repliedText = msg.reply_to_message?.text || msg.reply_to_message?.caption || ""
  const openPrompt = typeof msg.reply_to_message?.message_id === "number" ? null : await takeOpenReplyPrompt("helper").catch(() => null)
  const repliedTgId = msg.reply_to_message?.message_id ?? openPrompt?.cardMid
  if (typeof repliedTgId !== "number") return done(false)
  if (await cycleNoteReply(chatId, msg, body, repliedText, repliedTgId, openPrompt)) return done(true)
  if (await inboxReply(chatId, msg, body, repliedTgId)) return done(true)
  return done(false)
}

export async function POST(request: Request) {
  const secret = process.env.CAMPAIGN_TG_SECRET
  if (!secret) {
    console.error("[campaign-tg] CAMPAIGN_TG_SECRET not set — rejecting")
    return new NextResponse("not configured", { status: 503 })
  }
  if (request.headers.get("x-telegram-bot-api-secret-token") !== secret) {
    return new NextResponse("forbidden", { status: 401 })
  }

  let update: TgUpdate
  try {
    update = (await request.json()) as TgUpdate
  } catch {
    return NextResponse.json({ ok: true })
  }
  // The side agent forwards helper-bot updates here with this header (same
  // secret as Telegram's own webhook call, checked above).
  const fromHelper = request.headers.get("x-lrg-bot") === "helper"
  if (typeof update.update_id === "number" && isDup(`${fromHelper ? "helper" : "marketing"}:${update.update_id}`)) return NextResponse.json({ ok: true, handled: true })
  if (fromHelper) return botScope.run("helper", () => handleHelperUpdate(update))

  const allowedChat = process.env.TELEGRAM_CHAT_ID

  // ---- Button taps: instant, zero-token ----
  const cb = update.callback_query
  if (cb?.data) {
    const chatId = cb.message?.chat?.id
    if (allowedChat && String(chatId) !== String(allowedChat)) return NextResponse.json({ ok: true })
    // Deal tracker cards (briefs/BRIEF_deal-tracker-build_2026-11-30.md):
    // ✅ Send nudge · Pause 30 days · Pass · I'll call. A send can take ~35 s
    // (the Mac mini's iMessage → SMS fallback), so the work runs in waitUntil;
    // handleDealCallback answers the tap first.
    // Ladder buttons on an agent alert (2026-12-06): A · B · C warm · Let go.
    // One tap moves the card; the buttons stay so he can change his mind.
    if (cb.data.startsWith(LADDER_CB_PREFIX)) {
      const pick = parseLadderCallback(cb.data)
      const out = pick ? await setLadder(getLeadsClient(), pick.id, pick.ladder) : { ok: false, error: "bad button" }
      // Tapping the rung the card is already on (the ● button) changes no
      // button, and the small toast is easy to miss — Ryan 2026-12-09 tapped
      // "● C warm" and saw nothing happen. Same rung → a popup he dismisses.
      const alreadyOn = (cb.message?.reply_markup?.inline_keyboard ?? []).flat().some((b) => b.callback_data === cb.data && b.text.startsWith("●"))
      const text = !out.ok || !pick
        ? `Didn't save: ${out.error ?? "unknown"}`
        : alreadyOn
          ? `✓ Saved — ${out.name ?? "the card"} is on ${LADDER_LABEL[pick.ladder]}${pick.ladder === "C" ? ", gets the warm emails" : ""}.`
          : `${out.name ?? "Card"} → ${LADDER_LABEL[pick.ladder]}`
      await tg("answerCallbackQuery", { callback_query_id: cb.id, text, show_alert: !out.ok || alreadyOn })
      if (out.ok && pick && !alreadyOn && typeof chatId === "number" && cb.message?.message_id) {
        await tg("editMessageReplyMarkup", { chat_id: chatId, message_id: cb.message.message_id, reply_markup: { inline_keyboard: [ladderButtons(pick.id, pick.ladder).map((b) => ({ text: b.text, callback_data: b.data }))] } })
      }
      return NextResponse.json({ ok: true })
    }
    if (cb.data.startsWith(DEAL_CB_PREFIX)) {
      waitUntil(handleDealCallback(cb).catch((e) => console.error("[campaign-tg] deal callback failed:", e instanceof Error ? e.message : String(e))))
      return NextResponse.json({ ok: true })
    }
    // Offer bot (briefs/OFFER_BOT.md): ✅ Generate / ✏️ Edit / ❌ Cancel on
    // the review card. Generation (template → fill → PDF to Ryan → Drive)
    // runs in waitUntil; any failure comes back as a ⚠️ message.
    if (cb.data.startsWith(OFFER_CB_PREFIX) && typeof chatId === "number") {
      const cardId = cb.message?.message_id
      const out = await handleOfferCallback(chatId, cb.data, cardId)
      await tg("answerCallbackQuery", { callback_query_id: cb.id, text: out.toast })
      if (out.clearButtons) {
        await tg("editMessageReplyMarkup", { chat_id: chatId, message_id: cardId, reply_markup: { inline_keyboard: [] } })
      }
      if (out.text) await tg("sendMessage", { chat_id: chatId, text: out.text, reply_to_message_id: cardId })
      if (out.background) {
        waitUntil(out.background().catch(async (e) => {
          console.error("[campaign-tg] offer callback failed:", e instanceof Error ? e.message : String(e))
          await tg("sendMessage", { chat_id: chatId, text: `⚠️ Offer action failed — ${e instanceof Error ? e.message : String(e)}`, reply_to_message_id: cardId })
        }))
      }
      return NextResponse.json({ ok: true })
    }
    // "mini reboot" confirmation (2026-10-30): a real machine restart only
    // happens on the ✅ tap; everything on the mini is down ~3 min.
    if ((cb.data === "mini:reboot:yes" || cb.data === "mini:reboot:no") && typeof chatId === "number") {
      const yes = cb.data.endsWith(":yes")
      await tg("answerCallbackQuery", { callback_query_id: cb.id, text: yes ? "Rebooting…" : "Cancelled" })
      await tg("editMessageReplyMarkup", { chat_id: chatId, message_id: cb.message?.message_id, reply_markup: { inline_keyboard: [] } })
      if (yes) waitUntil(runMini(chatId, "reboot", cb.message?.message_id))
      else await tg("sendMessage", { chat_id: chatId, text: "❌ Reboot cancelled — nothing happened.", reply_to_message_id: cb.message?.message_id })
      return NextResponse.json({ ok: true })
    }
    // Self-heal ask (2026-11-06): the mini's watchdog sends this button when new
    // chats can't start but a chat is mid-task. "Not now" changes nothing — the
    // watchdog still restarts on its own once the running chats finish.
    if ((cb.data === "mini:restart:yes" || cb.data === "mini:restart:no") && typeof chatId === "number") {
      const yes = cb.data.endsWith(":yes")
      await tg("answerCallbackQuery", { callback_query_id: cb.id, text: yes ? "Restarting…" : "OK" })
      await tg("editMessageReplyMarkup", { chat_id: chatId, message_id: cb.message?.message_id, reply_markup: { inline_keyboard: [] } })
      if (yes) waitUntil(runMini(chatId, "restart", cb.message?.message_id))
      else await tg("sendMessage", { chat_id: chatId, text: "👍 Leaving it. I'll restart it myself as soon as the running chats finish.", reply_to_message_id: cb.message?.message_id })
      return NextResponse.json({ ok: true })
    }
    // Appointment / calendar ↩️ Undo (2026-11-05, lib/appointments): takes
    // the appointment off the lead card and deletes the calendar event; a
    // calendar-only event (no lead named) is just deleted.
    if ((cb.data.startsWith(APPT_UNDO_PREFIX) || cb.data.startsWith(CAL_UNDO_PREFIX)) && typeof chatId === "number") {
      const forLead = cb.data.startsWith(APPT_UNDO_PREFIX)
      const id = cb.data.slice((forLead ? APPT_UNDO_PREFIX : CAL_UNDO_PREFIX).length)
      const cardId = cb.message?.message_id
      await tg("answerCallbackQuery", { callback_query_id: cb.id, text: "Undoing…" })
      waitUntil((async () => {
        let out: { ok: boolean; label: string }
        if (forLead) {
          out = /^[0-9a-f-]{36}$/.test(id) ? await undoAppointment(getLeadsClient(), id) : { ok: false, label: "bad button" }
        } else {
          const del = await deleteCalendarEvent(id)
          out = del.success ? { ok: true, label: "removed from your calendar" } : { ok: false, label: `couldn't remove the calendar event (${del.error})` }
        }
        if (out.ok) await tg("editMessageReplyMarkup", { chat_id: chatId, message_id: cardId, reply_markup: { inline_keyboard: [] } })
        const label = out.label.charAt(0).toUpperCase() + out.label.slice(1)
        await tg("sendMessage", { chat_id: chatId, text: out.ok ? `↩️ ${label}.` : `⚠️ ${label}.`, reply_to_message_id: cardId, disable_web_page_preview: true })
      })().catch((e) => console.error("[campaign-tg] appointment undo failed:", e instanceof Error ? e.message : String(e))))
      return NextResponse.json({ ok: true })
    }
    // Photo-brain summary buttons (2026-11-18, lib/photoBrain): "Sarah→Investor"
    // re-categorizes the card the photo just added; "↩️ Sarah" deletes it
    // (only a card the photo flow made in the last 7 days).
    const relCat = new RegExp(`^${REL_CAT_PREFIX}([0-9a-f-]{36}):([A-Za-z]+)$`).exec(cb.data)
    const relDel = new RegExp(`^${REL_DEL_PREFIX}([0-9a-f-]{36})$`).exec(cb.data)
    if ((relCat || relDel) && typeof chatId === "number") {
      const cardId = cb.message?.message_id
      const id = (relCat ?? relDel)![1]
      let ok: boolean
      let msgText: string
      if (relCat) {
        const out = await recategorizeRelationship(id, relCat[2])
        ok = out.success
        msgText = out.success ? `✅ ${out.name || "Contact"} → ${out.category}` : `⚠️ Not changed — ${out.error}`
      } else {
        const out = await deleteRelationship(id)
        ok = out.success
        msgText = out.success ? `↩️ Removed ${out.name || "that contact"}` : `⚠️ Not removed — ${out.error}`
      }
      await tg("answerCallbackQuery", { callback_query_id: cb.id, text: msgText.slice(0, 190) })
      if (ok) {
        // Drop the buttons that no longer apply: all of this contact's after a
        // delete, its category choices after a re-categorize.
        const rows = cb.message?.reply_markup?.inline_keyboard ?? []
        const keep = rows
          .map((row) => row.filter((b) => {
            const d = b.callback_data ?? ""
            if (!d.includes(id)) return true
            return relCat ? d.startsWith(REL_DEL_PREFIX) : false
          }))
          .filter((row) => row.length)
        await tg("editMessageReplyMarkup", { chat_id: chatId, message_id: cardId, reply_markup: { inline_keyboard: keep } })
      }
      await tg("sendMessage", { chat_id: chatId, text: msgText, reply_to_message_id: cardId, allow_sending_without_reply: true })
      return NextResponse.json({ ok: true })
    }
    // Signed contract ↩️ Undo (2026-11-09, lib/deals): the e-sign service's
    // "fully signed" card carries it — takes Pending + the terms off the lead.
    if (cb.data.startsWith("dealundo:") && typeof chatId === "number") {
      const id = cb.data.slice("dealundo:".length)
      const cardId = cb.message?.message_id
      await tg("answerCallbackQuery", { callback_query_id: cb.id, text: "Undoing…" })
      const { undoContract } = await import("@/lib/deals")
      const out = /^[0-9a-f-]{36}$/.test(id) ? await undoContract(getLeadsClient(), id) : { ok: false, label: "bad button" }
      if (out.ok) await tg("editMessageReplyMarkup", { chat_id: chatId, message_id: cardId, reply_markup: { inline_keyboard: [] } })
      await tg("sendMessage", { chat_id: chatId, text: out.ok ? `↩️ ${out.label}.` : `⚠️ ${out.label}.`, reply_to_message_id: cardId })
      return NextResponse.json({ ok: true })
    }
    // Daily lead-status summary (2026-10-24): ↩️ Undo puts one automatic
    // move back and makes Ryan's status stick (lib/leadStatus).
    if (cb.data.startsWith("lsundo:")) {
      const eventId = cb.data.slice("lsundo:".length)
      const { undoStatusEvent } = await import("@/lib/leadStatus")
      const out = /^[0-9a-f-]{36}$/.test(eventId)
        ? await undoStatusEvent(getLeadsClient(), eventId)
        : { ok: false, error: "bad button" }
      await tg("answerCallbackQuery", { callback_query_id: cb.id, text: out.ok ? `↩️ ${out.label}` : `⚠️ ${out.error}` })
      if (out.ok) await tg("sendMessage", { chat_id: chatId, text: `↩️ Undone — ${out.label}.`, reply_to_message_id: cb.message?.message_id })
      return NextResponse.json({ ok: true })
    }
    if (cb.data.startsWith(CYCLE_DISAGREE_PREFIX) && typeof chatId === "number") {
      await cycleDisagreeTap(cb as TgCallback, chatId)
      return NextResponse.json({ ok: true })
    }
    if (cb.data.startsWith(INBOX_CB_PREFIX)) {
      await inboxTap(cb as TgCallback, chatId)
      return NextResponse.json({ ok: true })
    }
    // Lead-line 📞 Call (website-lead alerts + ladder reminders, 2026-11-02):
    // the same recorded relay as the card's Call button — rings Ryan's cell,
    // then dials the lead from the line they know.
    if (cb.data.startsWith(LEAD_CALL_CB_PREFIX)) {
      const digits = cb.data.slice(LEAD_CALL_CB_PREFIX.length)
      await tg("answerCallbackQuery", { callback_query_id: cb.id, text: "Calling your cell now — answer to connect." })
      const out = await startLeadCall({ phone: digits, source: null })
      let label = `+1${digits}`
      if (out.ok) {
        try {
          const name = await lookupLeadName(getLeadsClient(), `+1${digits}`)
          if (name) label = name
        } catch {
          /* label stays as the phone */
        }
      }
      await tg("sendMessage", {
        chat_id: chatId,
        text: out.ok
          ? `📞 Calling your cell now — answer and you'll be connected to ${label}.`
          : `⚠️ Couldn't start the call — ${out.error}`,
        reply_to_message_id: cb.message?.message_id,
      })
      return NextResponse.json({ ok: true })
    }
    const call = /^call:(\d{10})$/.exec(cb.data)
    // Phase B one-tap batch approval (2026-08-21): "bapprove:YYYY-MM-DD"
    const bapprove = /^bapprove:(\d{4}-\d{2}-\d{2})$/.exec(cb.data)
    if (bapprove) {
      await tg("answerCallbackQuery", { callback_query_id: cb.id, text: "Approving batch…" })
      const out = await approveBatch(bapprove[1])
      if (out.success) {
        await tg("editMessageReplyMarkup", { chat_id: chatId, message_id: cb.message?.message_id, reply_markup: { inline_keyboard: [] } })
      }
      await tg("sendMessage", {
        chat_id: chatId,
        text: out.success
          ? `✅ ${out.approved} email${out.approved === 1 ? "" : "s"} approved — they'll go out at random minutes between 7am and 5pm PT on the next weekday. Reply "pause campaign" any time to stop them.`
          : `⚠️ Not approved — ${out.error}`,
        reply_to_message_id: cb.message?.message_id,
      })
      return NextResponse.json({ ok: true })
    }
    const dsend = /^dsend:([0-9a-f-]{36})$/.exec(cb.data)
    const ddisc = /^ddisc:([0-9a-f-]{36})$/.exec(cb.data)
    // Reply Planner drafts (lead alerts): ✅ send / 🔁 redraft / ❌ dismiss.
    const rsend = /^rsend:([0-9a-f-]{36})$/.exec(cb.data)
    const rredo = /^rredo:([0-9a-f-]{36})$/.exec(cb.data)
    const rdisc = /^rdisc:([0-9a-f-]{36})$/.exec(cb.data)
    if (rsend) {
      await tg("answerCallbackQuery", { callback_query_id: cb.id, text: "Sending…" })
      const out = await sendPlannerDraft(rsend[1])
      if (out.ok) {
        await tg("editMessageReplyMarkup", { chat_id: chatId, message_id: cb.message?.message_id, reply_markup: { inline_keyboard: [] } })
      }
      await tg("sendMessage", {
        chat_id: chatId,
        text: out.ok ? `✅ Sent to ${out.label}${out.planNote ? ` · ${out.planNote}` : ""}` : `⚠️ Not sent — ${out.error}`,
        reply_to_message_id: cb.message?.message_id,
      })
      return NextResponse.json({ ok: true })
    }
    if (rredo) {
      await tg("answerCallbackQuery", { callback_query_id: cb.id, text: "Redrafting…" })
      waitUntil((async () => {
        const out = await redraftFromTelegram(rredo[1], null, cb.message?.message_id)
        if (!out.ok) await tg("sendMessage", { chat_id: chatId, text: `⚠️ Couldn't redraft — ${out.error}`, reply_to_message_id: cb.message?.message_id })
      })())
      return NextResponse.json({ ok: true })
    }
    if (rdisc) {
      await tg("answerCallbackQuery", { callback_query_id: cb.id, text: "Dismissed" })
      await dismissPlannerDraft(rdisc[1])
      return NextResponse.json({ ok: true })
    }
    if (call) {
      await tg("answerCallbackQuery", { callback_query_id: cb.id, text: "Calling your cell now — answer to connect." })
      const out = await startAgentsLineRelayCall(call[1])
      await tg("sendMessage", {
        chat_id: chatId,
        text: out.success
          ? `📞 Calling your cell now — answer and you'll be connected to ${out.label}.`
          : `⚠️ Couldn't start the call — ${out.error}`,
      })
    } else if (dsend) {
      await tg("answerCallbackQuery", { callback_query_id: cb.id, text: "Sending…" })
      const out = await sendPendingDraft(dsend[1])
      if (out.success) {
        await tg("editMessageReplyMarkup", { chat_id: chatId, message_id: cb.message?.message_id, reply_markup: { inline_keyboard: [] } })
      }
      await tg("sendMessage", {
        chat_id: chatId,
        text: out.success ? `✅ Emailed ${out.label} — same thread, from ${out.mailbox ?? "info@"}.` : `⚠️ Not sent — ${out.error}`,
        reply_to_message_id: cb.message?.message_id,
      })
    } else if (/^capply:/.test(cb.data)) {
      const id = cb.data.slice(7)
      await tg("answerCallbackQuery", { callback_query_id: cb.id, text: "Applying…" })
      const out = await applyTemplateCopy(id)
      if (out.success) {
        await tg("editMessageReplyMarkup", { chat_id: chatId, message_id: cb.message?.message_id, reply_markup: { inline_keyboard: [] } })
      }
      await tg("sendMessage", {
        chat_id: chatId,
        text: out.success
          ? `✅ T${out.touch} template updated — ${out.redrafted} queued draft${out.redrafted === 1 ? "" : "s"} re-rendered with the new copy. All future T${out.touch} emails use it.`
          : `⚠️ Not applied — ${out.error}`,
        reply_to_message_id: cb.message?.message_id,
      })
    } else if (/^cdisc:/.test(cb.data)) {
      const id = cb.data.slice(6)
      await tg("answerCallbackQuery", { callback_query_id: cb.id, text: "Discarding…" })
      const out = await discardTemplateCopy(id)
      if (out.success) {
        await tg("editMessageReplyMarkup", { chat_id: chatId, message_id: cb.message?.message_id, reply_markup: { inline_keyboard: [] } })
      }
      await tg("sendMessage", {
        chat_id: chatId,
        text: out.success ? "🗑 Copy edit discarded — template unchanged." : `⚠️ ${out.error}`,
        reply_to_message_id: cb.message?.message_id,
      })
    } else if (ddisc) {
      await tg("answerCallbackQuery", { callback_query_id: cb.id, text: "Discarding…" })
      const out = await discardPendingDraft(ddisc[1])
      if (out.success) {
        await tg("editMessageReplyMarkup", { chat_id: chatId, message_id: cb.message?.message_id, reply_markup: { inline_keyboard: [] } })
      }
      await tg("sendMessage", {
        chat_id: chatId,
        text: out.success ? `🗑 Draft discarded — nothing sent.` : `⚠️ ${out.error}`,
        reply_to_message_id: cb.message?.message_id,
      })
    } else {
      await tg("answerCallbackQuery", { callback_query_id: cb.id, text: "Unknown action" })
    }
    return NextResponse.json({ ok: true })
  }

  // ---- Typed replies to an alert ----
  const msg = update.message
  const chatId = msg?.chat?.id
  if (!msg || typeof chatId !== "number") return NextResponse.json({ ok: true })
  if (allowedChat && String(chatId) !== String(allowedChat)) return NextResponse.json({ ok: true })

  // ---- Photo → photo brain (2026-11-18; contact intake since 2026-08-20) ----
  // Every image goes to the planner (lib/photoBrain): cards, a table of cards,
  // a QR on someone's phone, a text thread about a call, an event flyer — no
  // caption needed. If the planner can't run, the old caption routing takes
  // over (calendar word → handleCalendar, else contact intake).
  // Ack Telegram immediately and finish in the background (waitUntil keeps
  // the function alive) — a slow vision call must never make Telegram
  // re-deliver the update, which would double-add the contact.
  if (msg.photo?.length || (msg.document?.mime_type ?? "").startsWith("image/")) {
    const caption = msg.caption ?? ""
    const job = (async () => {
      let handled = false
      try {
        handled = await handlePhotoBrain(chatId, msg)
      } catch (e) {
        console.error("[campaign-tg] photo brain threw — falling back:", e instanceof Error ? e.message : String(e))
      }
      if (!handled) await (CALENDAR_INTENT_RE.test(caption) ? handleCalendar(chatId, msg, caption) : handleContactPhoto(chatId, msg))
    })()
    waitUntil(
      job.catch(async (e) => {
        console.error("[campaign-tg] photo job failed:", e instanceof Error ? e.message : String(e))
        await tg("sendMessage", { chat_id: chatId, text: `⚠️ Photo handling crashed — ${e instanceof Error ? e.message : String(e)}`, reply_to_message_id: msg.message_id })
      })
    )
    return NextResponse.json({ ok: true })
  }

  let body = (msg.text || "").trim()
  const repliedText = msg.reply_to_message?.text || msg.reply_to_message?.caption || ""
  // Who the replied-to alert is about, when it recorded that (lib/alertSubject,
  // 2026-11-10). Looked up once, on demand.
  let subjectLookup: Promise<AlertSubject | null> | null = null
  const repliedSubject = () => {
    const mid = msg.reply_to_message?.message_id
    if (typeof mid !== "number") return Promise.resolve(null)
    subjectLookup ??= alertSubjectFor(mid)
    return subjectLookup
  }
  if (!body) return NextResponse.json({ ok: true })

  // "mini" / "mini status|cleanup|restart|reboot" (2026-10-30). restart = the
  // Remote Control connection only (~1 min); reboot = the whole machine, behind
  // a ✅ button. Checked first so a reply-to-alert never routes it elsewhere.
  const miniCmd = /^\/?mini(?:@\w+)?(?:\s+(status|cleanup|clean\s*up|clean|restart|reboot|reset)(?:\s+(?:now|please))?)?\s*$/i.exec(body)
  if (miniCmd) {
    const word = (miniCmd[1] || "status").toLowerCase().replace(/\s+/g, "")
    const verb = word === "reset" ? "restart" : word.startsWith("clean") ? "cleanup" : (word as "status" | "restart" | "reboot")
    if (verb === "reboot") {
      await tg("sendMessage", {
        chat_id: chatId,
        text: "⚠️ Reboot the Mac mini? Everything on it stops for about 3 minutes — Jackie, text sync, e-sign, every open mini chat. Try “mini restart” first if you haven't. Boot-check texts you when it's back.",
        reply_to_message_id: msg.message_id,
        reply_markup: { inline_keyboard: [[{ text: "✅ Reboot", callback_data: "mini:reboot:yes" }, { text: "❌ Cancel", callback_data: "mini:reboot:no" }]] },
      })
      return NextResponse.json({ ok: true })
    }
    if (verb !== "status") {
      await tg("sendMessage", {
        chat_id: chatId,
        text: verb === "restart"
          ? "⏳ Restarting the Mac mini bridge… every open Mac mini chat drops; reopen the one you need after."
          : "⏳ Archiving idle Mac mini chats…",
        reply_to_message_id: msg.message_id,
      })
    }
    waitUntil(runMini(chatId, verb, msg.message_id))
    return NextResponse.json({ ok: true })
  }

  // ---- Deal tracker: a typed reply to a nudge card = the new nudge wording ----
  // Matched by message id (the deal's latest card), so a reply to any other
  // alert is untouched. Above every send path: the wording must never go out
  // as a text from the generic reply handling.
  if (typeof msg.reply_to_message?.message_id === "number" && (await handleDealDraftReply(msg))) {
    return NextResponse.json({ ok: true })
  }

  // ---- Market-cycle owned-property registry (CYCLE_REGISTRY=on only) ----
  // "own add <address> <zip> [held|for_sale|home]" · "own sold <address>" ·
  // "own list" — the fallback for what the inbox agent's settlement-statement
  // hook misses. One-line reply. With the flag off this is not a command and the
  // text falls through exactly as before.
  if (cycleRegistryOn()) {
    const own = parseOwnCommand(body) as OwnCommand | null
    if (own) {
      let text: string
      try {
        text = await runOwnCommand(own)
      } catch (e) {
        console.error("[campaign-tg] registry command failed:", e instanceof Error ? e.message : String(e))
        text = `⚠️ Registry: ${e instanceof Error ? e.message : String(e)}`
      }
      await tg("sendMessage", { chat_id: chatId, text, reply_to_message_id: msg.message_id })
      return NextResponse.json({ ok: true })
    }
  }

  // ---- Offer bot (briefs/OFFER_BOT.md, 2026-10-15) ----
  // /offer_help · /offer [terms] · a reply to one of the bot's own offer
  // messages (review card, "What should change?", a field question, the
  // "Terms?" prompt). Sits ABOVE every send path: an answer like "John and
  // Mary Smith" must never go out as an SMS, and the reply-to check is by
  // message id, so a reply to a lead alert is untouched.
  const offerFail = (what: string) => async (e: unknown) => {
    console.error(`[campaign-tg] offer ${what} failed:`, e instanceof Error ? e.message : String(e))
    await tg("sendMessage", { chat_id: chatId, text: `⚠️ Offer ${what} failed — ${e instanceof Error ? e.message : String(e)}`, reply_to_message_id: msg.message_id })
  }
  if (/^\/offer_help(@\w+)?\s*$/i.test(body)) {
    await sendOfferHelp(chatId, msg.message_id)
    return NextResponse.json({ ok: true })
  }
  const offerCmd = /^\/offer(?:@\w+)?(?:\s+([\s\S]+))?$/i.exec(body)
  if (offerCmd) {
    const terms = (offerCmd[1] ?? "").trim()
    if (!terms) {
      waitUntil(promptForTerms(chatId, msg.message_id).catch(offerFail("prompt")))
      return NextResponse.json({ ok: true })
    }
    await tg("sendMessage", { chat_id: chatId, text: "⏳ Reading the terms…", reply_to_message_id: msg.message_id })
    waitUntil(startOffer(chatId, terms, msg.message_id).catch(offerFail("parse")))
    return NextResponse.json({ ok: true })
  }
  const offerRepliedId = msg.reply_to_message?.message_id
  if (typeof offerRepliedId === "number") {
    const draft = await getOfferDraft()
    if (draft && isOfferMessage(draft, offerRepliedId)) {
      await tg("sendMessage", { chat_id: chatId, text: draft.status === "awaiting_terms" ? "⏳ Reading the terms…" : "⏳ Updating the draft…", reply_to_message_id: msg.message_id })
      waitUntil(applyOfferText(chatId, draft, body, msg.message_id).catch(offerFail("update")))
      return NextResponse.json({ ok: true })
    }
  }

  // Campaign kill switch + status (Phase B guardrails, 2026-08-21).
  if (/^(pause|stop|halt) (the )?campaign\b/i.test(body)) {
    await setPaused(true, "manual (Telegram)", "ryan")
    await tg("sendMessage", { chat_id: chatId, text: "⏸ Campaign paused — no emails will send until you reply \"resume campaign\". Approved + scheduled emails stay queued.", reply_to_message_id: msg.message_id })
    return NextResponse.json({ ok: true })
  }
  if (/^(resume|unpause|start) (the )?campaign\b/i.test(body)) {
    await setPaused(false, "manual (Telegram)", "ryan")
    await tg("sendMessage", { chat_id: chatId, text: "▶️ Campaign resumed — the engine picks up approved emails on its next pass (every 20 min, weekdays 7am-5pm PT).", reply_to_message_id: msg.message_id })
    return NextResponse.json({ ok: true })
  }
  if (/^campaign status\b/i.test(body)) {
    const line = await campaignStatusLine()
    await tg("sendMessage", { chat_id: chatId, text: `📊 ${line}`, reply_to_message_id: msg.message_id })
    return NextResponse.json({ ok: true })
  }

  // Auto-approve switch (autopilot brief 2026-10-15, Task 1): "auto T1 on",
  // "auto T2 off", "auto status". `on` re-pins the touch to the current
  // PROMPT_VERSION; a later prompt change re-gates it until the next "on".
  if (/^auto\s+status\b/i.test(body)) {
    await tg("sendMessage", { chat_id: chatId, text: `🔁 ${await autoSendStatusLine()}`, reply_to_message_id: msg.message_id })
    return NextResponse.json({ ok: true })
  }
  // "canary2 <address> <app password>" — the second-canary enrolment is a
  // later brief (autopilot brief, Task 7: out of scope here). Acknowledge so
  // the credentials never fall through to a send path.
  if (/^canary2\b/i.test(body)) {
    await tg("sendMessage", { chat_id: chatId, text: "noted — build pending. Canary two (enrolled-contact canary for T2) is the next brief; T2 stays gated until it clears.", reply_to_message_id: msg.message_id })
    return NextResponse.json({ ok: true })
  }
  // Jackie's kill switch (2026-10-27): "jackie on" / "jackie off" /
  // "jackie status". Turns Jackie on the mailer lines on/off (lib/jackie.ts); off = every
  // missed call goes to Ryan's voicemail as before.
  const jackieCmd = /^jackie\s+(on|off|status)\b/i.exec(body)
  if (jackieCmd) {
    const verb = jackieCmd[1].toLowerCase()
    try {
      const { getJackieFlip, setJackieFlip } = await import("@/lib/jackie")
      const sb = getLeadsClient()
      const flip = verb === "status" ? await getJackieFlip(sb) : await setJackieFlip(sb, verb === "on")
      const since = flip.changed_at
        ? ` (since ${new Date(flip.changed_at).toLocaleString("en-US", { timeZone: "America/Los_Angeles", dateStyle: "medium", timeStyle: "short" })})`
        : ""
      await tg("sendMessage", {
        chat_id: chatId,
        text: flip.on
          ? `🤖 Jackie is ON${since}. She picks up every call you miss on the mailer lines (NOO Q4, MFM, Legacy). Relationships contacts and anyone who asked off the list still get your voicemail.`
          : `📴 Jackie is OFF${since}. Every missed call goes to your voicemail.`,
        reply_to_message_id: msg.message_id,
      })
    } catch (e) {
      await tg("sendMessage", { chat_id: chatId, text: `⚠️ jackie ${verb} failed — ${e instanceof Error ? e.message : String(e)}`, reply_to_message_id: msg.message_id })
    }
    return NextResponse.json({ ok: true })
  }
  const autoCmd = /^auto\s+t\s*(\d{1,2})\s+(on|off)\b/i.exec(body)
  if (autoCmd) {
    const touch = Number(autoCmd[1])
    const on = autoCmd[2].toLowerCase() === "on"
    try {
      const row = await setAutoTouch(touch, on, "ryan")
      await tg("sendMessage", {
        chat_id: chatId,
        text: on
          ? `✅ T${touch} is auto — new T${touch} drafts go straight to approved (pinned to prompt ${row.pinned_prompt_version ?? "?"}; a prompt change re-gates it).\n${describeAutoSend(row)}`
          : `🔒 T${touch} is gated — new T${touch} drafts wait for your ✅ at the daily mint.\n${describeAutoSend(row)}`,
        reply_to_message_id: msg.message_id,
      })
    } catch (e) {
      await tg("sendMessage", { chat_id: chatId, text: `⚠️ auto T${touch} ${on ? "on" : "off"} failed — ${e instanceof Error ? e.message : String(e)}`, reply_to_message_id: msg.message_id })
    }
    return NextResponse.json({ ok: true })
  }

  // Per-sender controls (September rebuild item 3, 2026-09-05). The sender
  // token is a label ("buys" / "offers") or the mailbox address; anything
  // that doesn't resolve falls through to the other handlers untouched.
  //   pause buys [why] · resume offers · canary buys primary|promotions|spam [YYYY-MM-DD]
  //   reputation offers high|medium|low|bad
  const senderCmd = /^(pause|stop|halt|resume|unpause|canary|reputation|postmaster)\s+(\S+)\s*(.*)$/i.exec(body)
  const senderRef = senderCmd ? resolveSender(senderCmd[2]) : null
  if (senderCmd && senderRef) {
    const verb = senderCmd[1].toLowerCase()
    const rest = senderCmd[3].trim()
    const who = `${senderRef.label} (${senderRef.email})`
    try {
      if (verb === "pause" || verb === "stop" || verb === "halt") {
        await setSenderPaused(senderRef.email, true, rest ? `manual: ${rest}` : "manual (Telegram)", "ryan")
        await tg("sendMessage", { chat_id: chatId, text: `⏸ ${who} paused — no emails from that mailbox until you reply "resume ${senderRef.label}". Its approved emails stay queued; the other sender is unaffected.`, reply_to_message_id: msg.message_id })
      } else if (verb === "resume" || verb === "unpause") {
        await setSenderPaused(senderRef.email, false, "manual (Telegram)", "ryan")
        await tg("sendMessage", { chat_id: chatId, text: `▶️ ${who} resumed — the engine picks its approved emails up on the next pass.`, reply_to_message_id: msg.message_id })
      } else if (verb === "canary") {
        const [verdict, day] = rest.split(/\s+/)
        if (!verdict) {
          await tg("sendMessage", { chat_id: chatId, text: `Where did the ${senderRef.label} canary land? Reply "canary ${senderRef.label} primary", "… promotions" or "… spam" (add YYYY-MM-DD for an earlier day).`, reply_to_message_id: msg.message_id })
        } else {
          const out = await recordCanaryVerdict(senderRef.email, verdict, day)
          await tg("sendMessage", { chat_id: chatId, text: `🐤 ${who} canary ${out.day}: ${verdict.toLowerCase()} recorded. Last 3: ${out.recent.join(", ")}. The ramp needs 3 Primary in a row to advance; Spam 2 days running pauses the sender.`, reply_to_message_id: msg.message_id })
        }
      } else {
        const level = rest.split(/\s+/)[0]
        if (!level) {
          await tg("sendMessage", { chat_id: chatId, text: `What does Postmaster show for ${senderRef.label}? Reply "reputation ${senderRef.label} high", "… medium", "… low" or "… bad".`, reply_to_message_id: msg.message_id })
        } else {
          const st = await recordPostmaster(senderRef.email, level, "ryan")
          await tg("sendMessage", { chat_id: chatId, text: `📮 ${who} Postmaster reputation recorded: ${st.postmaster?.reputation}. (Advisory until the Postmaster gate is switched on in config/campaign-senders.json.)`, reply_to_message_id: msg.message_id })
        }
      }
    } catch (e) {
      await tg("sendMessage", { chat_id: chatId, text: `⚠️ ${verb} ${senderRef.label} failed — ${e instanceof Error ? e.message : String(e)}`, reply_to_message_id: msg.message_id })
    }
    return NextResponse.json({ ok: true })
  }

  // "cal: <what/when>" / "add to calendar …" / "put this on my calendar …"
  // → Google Calendar event. Standalone text, no reply-to needed.
  //
  // 2026-09-09: the phrase no longer has to START the message. "Monday I
  // have a meeting with my cpa at 11am please add to my calendar" fell
  // through to the help text because the old regex was anchored at ^. A
  // standalone message that mentions the calendar anywhere is a calendar
  // request; replies to alerts keep the explicit prefix so "call him about
  // the calendar invite" on a lead alert isn't hijacked.
  const explicitCalendar = /^(cal(endar)?:|add (this |it )?to (my )?calendar\b|put (this |it )?on (my )?calendar\b|schedule:)/i.test(body)
  const impliedCalendar = !msg.reply_to_message && /\b(calendar|cal:)/i.test(body)
  if (explicitCalendar || impliedCalendar) {
    waitUntil(
      handleCalendar(chatId, msg, body).catch(async (e) => {
        console.error("[campaign-tg] calendar failed:", e instanceof Error ? e.message : String(e))
        await tg("sendMessage", { chat_id: chatId, text: `⚠️ Calendar add crashed — ${e instanceof Error ? e.message : String(e)}`, reply_to_message_id: msg.message_id })
      })
    )
    return NextResponse.json({ ok: true })
  }

  // Reply to a ⏸ PENDING CONTACT prompt → add anyway / update / skip.
  if (repliedText && (await handlePendingReply(chatId, msg, repliedText, body))) {
    return NextResponse.json({ ok: true })
  }

  // "name: Dave Chen, agent, tier B" / "rename: …" / "this is: …" in reply
  // to an alert that carries a phone → rename that Relationships card
  // (2026-10-06, Ryan: business-card callers land as "(408) 513-4444" and
  // he names them from his phone). Sits ABOVE every send path on purpose:
  // the office-line alert embeds "+1408…", so without this branch the name
  // would go out as an SMS to the caller from the lead line.
  const rename = parseRenameCommand(body)
  if (rename) {
    const e164 = (await repliedSubject())?.phone ?? repliedText.match(/\+\d{10,15}/)?.[0]
    const phone10 = e164 ? e164.replace(/\D/g, "").slice(-10) : extractPhone(repliedText)
    if (!repliedText || !phone10) {
      await tg("sendMessage", {
        chat_id: chatId,
        text: "⚠️ Reply to the call/text alert for that number with name: <Full Name>[, type, tier] — e.g. name: Dave Chen, agent, tier B.",
        reply_to_message_id: msg.message_id,
      })
      return NextResponse.json({ ok: true })
    }
    const out = await renameRelationshipByPhone(phone10, rename, { force: rename.verb === "rename" })
    const fmt = `(${phone10.slice(0, 3)}) ${phone10.slice(3, 6)}-${phone10.slice(6)}`
    let text: string
    if (out.success && out.merged) {
      // The name already had a card → the placeholder folded into it
      // (2026-10-15). The 🔗 message is what a "main" reply parses.
      text = formatMergedMessage(out)
    } else if (out.success) {
      const meta = [out.category, out.tier ? `tier ${out.tier}` : null].filter(Boolean).join(", ")
      text = `✏️ ${out.previous && out.previous !== fmt ? out.previous : fmt} → <b>${out.name}</b>${meta ? ` (${meta})` : ""} — Relationships card updated.`
    } else if (out.reason === "ambiguous") {
      const cards = out.candidates
        .map((c) => `${c.phone ? fmtPhone(c.phone.replace(/\D/g, "").slice(-10)) : "no phone"} · ${c.category ?? "—"}/${c.tier ?? "—"}`)
        .join(", ")
      text = `⚠️ ${out.candidates.length} cards are named ${rename.name} — ${cards}. Rename it from the Relationships tab.`
    } else if (out.reason === "has_name") {
      text = `⚠️ ${fmt} is already <b>${out.current}</b>. Reply "rename: ${rename.name}" to overwrite.`
    } else if (out.reason === "not_found") {
      text = `⚠️ No Relationships contact with ${fmt} — if that's a lead, rename it from the Leads tab.`
    } else {
      text = `⚠️ Rename failed — ${out.error}`
    }
    await tg("sendMessage", { chat_id: chatId, text, parse_mode: "HTML", reply_to_message_id: msg.message_id })
    return NextResponse.json({ ok: true })
  }

  // "main" in reply to the bot's 🔗 merged message → the added number
  // becomes the one the Call button dials; the old main is kept as an
  // extra (2026-10-15). Both numbers come back out of the replied text.
  // Stays above the send paths like the rename branch — a bare "main"
  // must never go out as a text.
  if (isMainCommand(body)) {
    const merged = parseMergedMessage(repliedText)
    let text: string
    if (!merged) {
      text = "⚠️ Reply \"main\" to a 🔗 merged message — that's the one that knows which number to swap in."
    } else {
      const out = await makeMainPhone(merged.mainPhone, merged.addedPhone)
      text = out.success
        ? `📞 Call button now dials ${fmtPhone(out.phone)} for ${out.name}; ${fmtPhone(out.kept)} kept as an extra.`
        : `⚠️ Couldn't change the main number — ${out.error}`
    }
    await tg("sendMessage", { chat_id: chatId, text, reply_to_message_id: msg.message_id })
    return NextResponse.json({ ok: true })
  }

  // "copy: T2 <guidance>" — TEMPLATE-level edit (2026-08-06, Ryan: "handle
  // everything inside Telegram... change the copy... at the template
  // level"). Standalone command, no reply-to needed. Approval-gated: the
  // preview posts with [✅ Apply] [❌ Discard]; apply also re-renders the
  // touch's un-sent queue so nothing sends with stale wording.
  if (/^copy:?(\s|$)/i.test(body)) {
    const m = /^copy:?\s*t?\s*(\d{1,2})\s+([\s\S]+)$/i.exec(body)
    if (!m) {
      await tg("sendMessage", {
        chat_id: chatId,
        text: "⚠️ Nothing changed. Usage: copy: T2 <what to change> — e.g. copy: T2 shorten the middle paragraph and mention 1031 buyers.",
        reply_to_message_id: msg.message_id,
      })
      return NextResponse.json({ ok: true })
    }
    const out = await reviseTemplateCopy({ touch: Number(m[1]), guidance: m[2].trim() })
    if (!out.success || !out.eventId) {
      await tg("sendMessage", { chat_id: chatId, text: `⚠️ Couldn't rewrite — ${out.error}`, reply_to_message_id: msg.message_id })
      return NextResponse.json({ ok: true })
    }
    await postCopyPreview(chatId, msg.message_id, out)
    return NextResponse.json({ ok: true })
  }

  // Inbox Agent typed commands (2026-09-24): inbox / open / file <addr> /
  // find <words> / rules / screen <text> / inbox pause|resume / fetch [url]
  // (2026-10-12). Standalone, no reply-to. Anything unrecognised falls through untouched.
  if (!msg.reply_to_message && /^(inbox\b|open$|file\s|find\s|rules$|screen\s|fetch(\s|$)|(pause|stop|resume|start) inbox$|what'?s (open|waiting))/i.test(body)) {
    const job = (async () => {
      const out = await handleInboxCommand(body)
      if (!out) return
      await tg("sendMessage", {
        chat_id: chatId,
        text: out.text,
        parse_mode: "HTML",
        disable_web_page_preview: true,
        reply_to_message_id: msg.message_id,
        ...(out.buttons ? { reply_markup: { inline_keyboard: out.buttons.map((r) => r.map((b) => ({ text: b.text, callback_data: b.data }))) } } : {}),
      })
    })()
    waitUntil(job.catch(async (e) => {
      await tg("sendMessage", { chat_id: chatId, text: `⚠️ Inbox command failed — ${e instanceof Error ? e.message : String(e)}`, reply_to_message_id: msg.message_id })
    }))
    return NextResponse.json({ ok: true })
  }

  // Offer bot: a standalone text while a question or an edit is open is the
  // answer (brief step 4 — Ryan doesn't always tap-and-reply). Only those
  // two states; a card in review takes changes by reply or ✏️.
  if (!msg.reply_to_message) {
    const draft = await getOfferDraft()
    if (draft && (draft.status === "awaiting_terms" || draft.status === "awaiting_field" || draft.status === "awaiting_edit")) {
      await tg("sendMessage", { chat_id: chatId, text: draft.status === "awaiting_terms" ? "⏳ Reading the terms…" : "⏳ Updating the draft…", reply_to_message_id: msg.message_id })
      waitUntil(applyOfferText(chatId, draft, body, msg.message_id).catch(offerFail("update")))
      return NextResponse.json({ ok: true })
    }
  }

  if (!msg.reply_to_message) {
    // Nothing above claimed it. Before the help text, read it as a calendar
    // event (2026-11-05: "Add an appointment with … tomorrow Friday at 5 PM"
    // has no calendar keyword and got the help text). Two-word messages
    // skip the model.
    if (body.split(/\s+/).length >= 3) {
      waitUntil(
        handleCalendar(chatId, msg, body, { fallback: true }).catch(async (e) => {
          console.error("[campaign-tg] fallback calendar failed:", e instanceof Error ? e.message : String(e))
          await tg("sendMessage", { chat_id: chatId, text: HELP_TEXT, reply_to_message_id: msg.message_id })
        })
      )
      return NextResponse.json({ ok: true })
    }
    await tg("sendMessage", { chat_id: chatId, text: HELP_TEXT, reply_to_message_id: msg.message_id })
    return NextResponse.json({ ok: true })
  }

  // "draft:" with no guidance must NEVER fall through to the literal-send
  // paths — Robert Moreno and Marisela Molina both received an email whose
  // entire body was "draft:" (2026-08-03/06). Until 2026-11-19 it was
  // refused; now (Ryan: "I just want to put draft blank") a bare "Draft:"
  // gets a default gist so it takes the normal draft paths below — every one
  // posts a draft for ✅, nothing is sent as-is.
  if (/^draft:?\s*$/i.test(body)) body = `draft: ${BLANK_DRAFT_GIST}`

  // Reply to a posted DRAFT message = revision feedback (2026-07-29, the
  // Pamela 4plex/8plex fix). Claude rewrites with the old draft + feedback,
  // the old version is superseded (buttons cleared), v2 posts fresh buttons.
  // A plain message (no reply attached) typed within 30 min of tapping an
  // inbox-agent "tell me…" button is the answer to that prompt — Ryan
  // dismissed the reply box, or the app lost it (2026-10-18).
  const openPrompt = typeof msg.reply_to_message?.message_id === "number" ? null : await takeOpenReplyPrompt().catch(() => null)
  const repliedTgId = msg.reply_to_message?.message_id ?? openPrompt?.cardMid
  if (typeof repliedTgId === "number") {
    // Market-cycle Disagree note: a reply to the ✋ prompt (or to the card
    // itself, or typed right after the tap) → ryan_note on that checkpoint.
    if (await cycleNoteReply(chatId, msg, body, repliedText, repliedTgId, openPrompt)) return NextResponse.json({ ok: true })
    // Reply Planner draft (lead alert): the reply text is Ryan's "why" —
    // redraft with it and post v2. Checked first so the lead-phone branch
    // below never sends his note to the lead as a text.
    const planner = await findPlannerDraftByTgMessage(repliedTgId)
    if (planner) {
      waitUntil((async () => {
        const out = await redraftFromTelegram(planner.id, body, msg.message_id)
        if (!out.ok) await tg("sendMessage", { chat_id: chatId, text: `⚠️ Couldn't redraft — ${out.error}`, reply_to_message_id: msg.message_id })
      })())
      return NextResponse.json({ ok: true })
    }
    // Inbox Agent message (filing proposal / interview question / rules doc /
    // open loop / deal screen): the reply is a correction or an answer, never
    // something to send. Same "check before the phone branch" rule.
    if (await inboxReply(chatId, msg, body, repliedTgId)) return NextResponse.json({ ok: true })
    const known = await findDraftByTgMessage(repliedTgId)
    if (known && (known.triage === "pending_copy" || known.triage.startsWith("copy_"))) {
      // Reply to a template-copy preview = template tweaks. Live pending
      // edit → revise it. Stale preview (already applied/discarded/
      // superseded) → start a FRESH edit of that touch's CURRENT template
      // from the reply (2026-08-06, Ryan: "i just want to be able to reply
      // to the message instead of copy: as a command").
      const out =
        known.triage === "pending_copy"
          ? await reviseTemplatePending({ eventId: known.eventId, feedback: body })
          : known.touch
            ? await reviseTemplateCopy({ touch: known.touch, guidance: body.replace(/^copy:\s*/i, "") })
            : { success: false as const, error: "couldn't tell which touch that preview was for — use copy: T2 <changes>" }
      if (!out.success || !out.eventId) {
        await tg("sendMessage", { chat_id: chatId, text: `⚠️ Couldn't revise — ${out.error}`, reply_to_message_id: msg.message_id })
        return NextResponse.json({ ok: true })
      }
      if ("oldTgMessageId" in out && out.oldTgMessageId) {
        await tg("editMessageReplyMarkup", { chat_id: chatId, message_id: out.oldTgMessageId, reply_markup: { inline_keyboard: [] } })
      }
      await postCopyPreview(chatId, msg.message_id, out)
      return NextResponse.json({ ok: true })
    }
    if (known) {
      const out = await reviseCampaignDraft({ eventId: known.eventId, feedback: body })
      if (!out.success || !out.eventId) {
        await tg("sendMessage", {
          chat_id: chatId,
          text: `⚠️ Couldn't revise — ${out.error}`,
          reply_to_message_id: msg.message_id,
        })
        return NextResponse.json({ ok: true })
      }
      if (out.oldTgMessageId) {
        await tg("editMessageReplyMarkup", { chat_id: chatId, message_id: out.oldTgMessageId, reply_markup: { inline_keyboard: [] } })
      }
      await postDraft(chatId, msg.message_id, out)
      return NextResponse.json({ ok: true })
    }
    // Draft posted before revisions shipped (no tg_message_id linkage)
    if (/^📝 Draft for /.test(repliedText)) {
      await tg("sendMessage", {
        chat_id: chatId,
        text: "⚠️ That draft is from before revisions shipped — reply to the agent's alert with draft: <guidance> for a fresh one.",
        reply_to_message_id: msg.message_id,
      })
      return NextResponse.json({ ok: true })
    }
  }

  // The alert says who it's about (lib/alertSubject): Draft:, a typed text
  // and "call him" all go through lib/alertReply — one path for every lead
  // and Relationships alert, whatever its wording. Older alerts (no record)
  // fall through to the text parsing below.
  let subject = await repliedSubject()
  // An AGENT REPLY alert (line "campaign", 2026-11-11): Draft: and a typed
  // reply go to the campaign drafter / sender with the contact found through
  // the card. "call her", and a card no campaign contact links to, keep the
  // AGENT REPLY branch below (by the name in the alert), as before.
  const campaignAlert = subject?.kind === "relationship" && subject.line === "campaign"
  if (subject?.kind === "relationship" && campaignAlert) {
    const { replyIntent, campaignContactForCard, usesLegacyCampaignPath } = await import("@/lib/alertReply")
    const { intent } = replyIntent(body)
    const contact = intent === "call" ? null : await campaignContactForCard(subject.relationshipId)
    if (usesLegacyCampaignPath(intent, !!contact)) subject = null
  }
  if (subject) {
    const { replyIntent, draftForSubject, callSubject, textSubject } = await import("@/lib/alertReply")
    const { intent, gist } = replyIntent(body)
    if (intent === "draft") {
      // The campaign drafter never said "Drafting…" — its draft is the reply.
      if (!campaignAlert) await tg("sendMessage", { chat_id: chatId, text: "✍️ Drafting…", reply_to_message_id: msg.message_id })
      waitUntil((async () => {
        const err = await draftForSubject(subject, gist, msg.message_id)
        if (err) await tg("sendMessage", { chat_id: chatId, text: err, reply_to_message_id: msg.message_id })
      })().catch(async (e) => {
        await tg("sendMessage", { chat_id: chatId, text: `⚠️ Couldn't draft — ${e instanceof Error ? e.message : String(e)}`, reply_to_message_id: msg.message_id })
      }))
      return NextResponse.json({ ok: true })
    }
    const text = intent === "call" ? await callSubject(subject) : await textSubject(subject, body)
    await tg("sendMessage", { chat_id: chatId, text, parse_mode: "HTML", reply_to_message_id: msg.message_id })
    return NextResponse.json({ ok: true })
  }

  // "draft: <guidance>" → Claude composes a full email in Ryan's voice;
  // posted back with [✅ Send] [❌ Discard]. Only the ✅ tap sends. Checked
  // BEFORE the phone branch so guidance is never blasted out as a raw SMS.
  const draftMatch = /^draft:\s*([\s\S]+)$/i.exec(body)
  if (draftMatch) {
    // Alerts posted before alerts recorded their person (2026-11-10): an
    // office-line or agents-line alert for a Relationships contact is read
    // from its text, then drafted the same way as a recorded one.
    const legacy = await legacyRelationshipSubject(repliedText).catch((e) => {
      console.error("[campaign-tg] legacy draft lookup:", e instanceof Error ? e.message : String(e))
      return null
    })
    if (legacy) {
      const { draftForSubject } = await import("@/lib/alertReply")
      await tg("sendMessage", { chat_id: chatId, text: "✍️ Drafting…", reply_to_message_id: msg.message_id })
      waitUntil((async () => {
        const err = await draftForSubject(legacy, draftMatch[1].trim(), msg.message_id)
        if (err) await tg("sendMessage", { chat_id: chatId, text: err, reply_to_message_id: msg.message_id })
      })().catch(async (e) => {
        await tg("sendMessage", { chat_id: chatId, text: `⚠️ Couldn't draft — ${e instanceof Error ? e.message : String(e)}`, reply_to_message_id: msg.message_id })
      }))
      return NextResponse.json({ ok: true })
    }
    const nameMatch = /AGENT REPLY[^—]*—\s*(.+?)\s*\(after T/i.exec(repliedText)
    // Lead alert (text / call / voicemail / email lead): the coach writer
    // drafts from his gist and posts it with ✅/🔁/❌ — never sent as-is.
    const draftLeadPhone = nameMatch ? null : leadPhoneFromAlert(repliedText)
    if (draftLeadPhone) {
      await tg("sendMessage", { chat_id: chatId, text: "✍️ Drafting…", reply_to_message_id: msg.message_id })
      waitUntil((async () => {
        const out = await coachDraftFromTelegram(draftLeadPhone, draftMatch[1].trim(), msg.message_id)
        if (!out.ok) await tg("sendMessage", { chat_id: chatId, text: `⚠️ Couldn't draft — ${out.error}`, reply_to_message_id: msg.message_id })
      })().catch(async (e) => {
        await tg("sendMessage", { chat_id: chatId, text: `⚠️ Couldn't draft — ${e instanceof Error ? e.message : String(e)}`, reply_to_message_id: msg.message_id })
      }))
      return NextResponse.json({ ok: true })
    }
    if (!nameMatch) {
      await tg("sendMessage", {
        chat_id: chatId,
        text: "⚠️ Drafting works on lead alerts and email AGENT REPLY alerts — reply to one of those with draft: <guidance>.",
        reply_to_message_id: msg.message_id,
      })
      return NextResponse.json({ ok: true })
    }
    const contactName = nameMatch[1].trim()
    const out = await draftCampaignEmail({ contactName, guidance: draftMatch[1] })
    if (!out.success || !out.eventId) {
      await tg("sendMessage", {
        chat_id: chatId,
        text: `⚠️ Couldn't draft — ${out.error}`,
        reply_to_message_id: msg.message_id,
      })
      return NextResponse.json({ ok: true })
    }
    await postDraft(chatId, msg.message_id, out)
    return NextResponse.json({ ok: true })
  }

  // Email AGENT REPLY alerts decide FIRST (2026-10-02): typed replies SEND
  // as a threaded email from the mailbox that received the reply; "call
  // her" relays by the contact's phone on file. This used to sit behind
  // extractPhone(), which grabbed the first "(xxx) xxx-xxxx" in the alert —
  // Grail's alert quoted our own email ("text me at (650) 910-4007"), so
  // Ryan's reply went to Twilio as a text from the agents line to itself
  // (error 21266) instead of to her. An agent who writes their cell in a
  // reply would have hit the same thing.
  const emailAlert = /AGENT REPLY[^—]*—\s*(.+?)\s*\(after T/i.exec(repliedText)
  if (emailAlert) {
    const contactName = emailAlert[1].trim()
    if (CALL_INTENT_RE.test(body)) {
      const phone = await contactPhoneByName(contactName)
      if (phone) {
        const out = await startAgentsLineRelayCall(phone)
        await tg("sendMessage", {
          chat_id: chatId,
          text: out.success
            ? `📞 Calling your cell now — answer and you'll be connected to ${out.label}.`
            : `⚠️ Couldn't start the call — ${out.error}`,
          reply_to_message_id: msg.message_id,
        })
      } else {
        await tg("sendMessage", { chat_id: chatId, text: `⚠️ No phone on file for ${contactName}.`, reply_to_message_id: msg.message_id })
      }
      return NextResponse.json({ ok: true })
    }
    const out = await sendCampaignEmailReply({ contactName, body })
    await tg("sendMessage", {
      chat_id: chatId,
      text: out.success
        ? `✅ Emailed ${out.label} — same thread, from ${out.mailbox ?? "info@"}.`
        : `⚠️ Not sent — ${out.error}`,
      reply_to_message_id: msg.message_id,
    })
    return NextResponse.json({ ok: true })
  }

  // Office-line text alerts ("💬 Office line text — …", posted by this bot
  // via sendTelegramAlert) for a Relationships contact (2026-10-26): the
  // reply goes back out on the office line they texted, logged as a
  // relationship touch — never the lead-line path below (650 line + a leads
  // row). Not a Relationships contact → falls through unchanged.
  if (/(Office|Business card) line text/i.test(repliedText)) {
    const { replyToOfficeLineText, officeReplyMessage } = await import("@/lib/office-reply")
    const office = await replyToOfficeLineText(getLeadsClient(), repliedText, body)
    if (office.handled) {
      await tg("sendMessage", { chat_id: chatId, text: officeReplyMessage(office), parse_mode: "HTML", reply_to_message_id: msg.message_id })
      return NextResponse.json({ ok: true })
    }
  }

  // Lead-line alerts (Leads tab — /api/leads/sms, /voice, /email, recordings,
  // DNC) post from this bot since 2026-08-27 (Ryan retired Thadius). They
  // embed the lead phone in E.164 ("+1408…") or, for email/DM leads, as
  // "(xxx) xxx-xxxx" under a "New … lead" header. Replies go out on the LEAD
  // line via sendLeadSms (DNC guard, timeline row, cadence reset) — never the
  // agents line. Same path as the old /api/telegram/webhook bridge.
  const leadPhone = leadPhoneFromAlert(repliedText)
  if (leadPhone) {
    // "call her back" on a lead alert places the card's recorded call
    // instead of texting those words to the lead.
    if (CALL_INTENT_RE.test(body)) {
      const out = await startLeadCall({ phone: leadPhone, source: null })
      await tg("sendMessage", {
        chat_id: chatId,
        text: out.ok
          ? `📞 Calling your cell now — answer and you'll be connected to ${leadPhone}.`
          : `⚠️ Couldn't start the call — ${out.error}`,
        reply_to_message_id: msg.message_id,
      })
      return NextResponse.json({ ok: true })
    }
    const result = await sendLeadSms({ phone: leadPhone, message: body, source: null })
    let label = leadPhone
    if (result.success) {
      try {
        const name = await lookupLeadName(getLeadsClient(), leadPhone)
        if (name) label = `${name} (${leadPhone})`
      } catch {
        /* label stays as the phone */
      }
    }
    await tg("sendMessage", {
      chat_id: chatId,
      text: result.success
        ? `✅ Sent to ${label} from the lead line${result.logError ? "  ⚠️ (logged with a warning)" : ""}`
        : `⚠️ Not sent — ${result.error || "unknown error"}`,
      reply_to_message_id: msg.message_id,
    })
    return NextResponse.json({ ok: true })
  }

  const to10 = extractPhone(repliedText)
  if (!to10) {
    await tg("sendMessage", {
      chat_id: chatId,
      text: "⚠️ No phone number in that alert — reply to a call/text/voicemail/email alert.",
      reply_to_message_id: msg.message_id,
    })
    return NextResponse.json({ ok: true })
  }

  if (CALL_INTENT_RE.test(body)) {
    const out = await startAgentsLineRelayCall(to10)
    await tg("sendMessage", {
      chat_id: chatId,
      text: out.success
        ? `📞 Calling your cell now — answer and you'll be connected to ${out.label}.`
        : `⚠️ Couldn't start the call — ${out.error}`,
      reply_to_message_id: msg.message_id,
    })
    return NextResponse.json({ ok: true })
  }

  const out = await sendAgentsLineText({ to10, body })
  const fmt = `(${to10.slice(0, 3)}) ${to10.slice(3, 6)}-${to10.slice(6)}`
  await tg("sendMessage", {
    chat_id: chatId,
    text: out.success
      ? `✅ Texted ${out.contactName ? `${out.contactName} ` : ""}${fmt} from the agents line`
      : `⚠️ Not sent — ${out.error}`,
    reply_to_message_id: msg.message_id,
  })
  return NextResponse.json({ ok: true })
}
