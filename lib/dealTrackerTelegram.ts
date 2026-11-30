// Deal tracker — Telegram side of the campaign-bot webhook (server only;
// 2026-11-30, briefs/BRIEF_deal-tracker-build_2026-11-30.md). The Mac mini
// watcher posts the cards; this file handles what comes back:
//
//   • dt:<a>:<uuid> button taps — s ✅ Send nudge · p Pause 30 days · x Pass ·
//     c I'll call. After a tap the card keeps its text, gets one result line,
//     and loses its buttons (kept after "I'll call" minus that button, and
//     after a failed send).
//   • A typed reply to a nudge card → the new nudge wording, verbatim; the
//     card is redrawn in place to show it.

import type { SupabaseClient } from "@supabase/supabase-js"
import {
  buttonsFor,
  enterTheirMove,
  nudgeCardText,
  parseDealCallback,
  parseNudgeHeader,
  pacificDate,
  tapResultLine,
  type CardKind,
  type InlineButton,
  type TrackedDeal,
} from "./dealTracker"
import { applyDealAction, getDeal, getDealByCard, logDealEvent, updateDeal } from "./dealTrackerDb"
import { sendNudge, supabaseSendStore } from "./dealTrackerSend"

type Entity = Record<string, unknown>
type Keyboard = Array<Array<{ text: string; callback_data?: string }>>

export interface DealCallbackQuery {
  id?: string
  data?: string
  message?: {
    message_id?: number
    chat?: { id?: number }
    text?: string
    entities?: Entity[]
    reply_markup?: { inline_keyboard?: Keyboard }
  }
}

export interface DealReplyMessage {
  message_id?: number
  chat?: { id?: number }
  text?: string
  reply_to_message?: { message_id?: number; text?: string }
}

/** Telegram Bot API call (Marketing bot). null on any failure — never throws. */
export type TgCall = (method: string, body: Record<string, unknown>) => Promise<{ ok?: boolean; result?: { message_id?: number } } | null>

const defaultTg: TgCall = async (method, body) => {
  const token = process.env.CAMPAIGN_BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN
  if (!token) return null
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
    return (await res.json()) as { ok?: boolean; result?: { message_id?: number } }
  } catch (e) {
    console.error(`[deal-tracker] tg ${method} failed:`, e instanceof Error ? e.message : String(e))
    return null
  }
}

async function client(): Promise<SupabaseClient> {
  return (await import("./leads")).getLeadsClient()
}

/** Keep the card's text (and its formatting) and add one line; set the buttons. */
async function appendLine(tg: TgCall, cb: DealCallbackQuery, line: string, keyboard: InlineButton[][]): Promise<void> {
  const chatId = cb.message?.chat?.id
  const mid = cb.message?.message_id
  if (typeof chatId !== "number" || typeof mid !== "number") return
  const text = cb.message?.text
  if (text) {
    // Appending at the end leaves every entity offset where it was.
    const out = await tg("editMessageText", {
      chat_id: chatId,
      message_id: mid,
      text: `${text}\n${line}`,
      ...(cb.message?.entities?.length ? { entities: cb.message.entities } : {}),
      reply_markup: { inline_keyboard: keyboard },
      disable_web_page_preview: true,
    })
    if (out?.ok) return
  }
  // No text to keep, or the edit was refused: buttons + the line as a reply.
  await tg("editMessageReplyMarkup", { chat_id: chatId, message_id: mid, reply_markup: { inline_keyboard: keyboard } })
  await tg("sendMessage", { chat_id: chatId, text: line, reply_to_message_id: mid, allow_sending_without_reply: true })
}

function kindOfCard(cb: DealCallbackQuery, deal: TrackedDeal): CardKind {
  const hasSend = (cb.message?.reply_markup?.inline_keyboard ?? []).some((r) => r.some((b) => (b.callback_data ?? "").startsWith("dt:s:")))
  if (hasSend) return "nudge"
  return deal.card_kind === "owed" ? "owed" : "reply"
}

/** A dt: button tap. Answers the callback first, then does the work. */
export async function handleDealCallback(cb: DealCallbackQuery, deps: { tg?: TgCall; sb?: SupabaseClient; now?: () => Date } = {}): Promise<void> {
  const tg = deps.tg ?? defaultTg
  const now = deps.now ?? (() => new Date())
  const answer = (text: string) => tg("answerCallbackQuery", { callback_query_id: cb.id, text: text.slice(0, 190) })
  const parsed = parseDealCallback(cb.data)
  if (!parsed) {
    await answer("Unknown action")
    return
  }
  const chatId = cb.message?.chat?.id
  const mid = cb.message?.message_id
  const sb = deps.sb ?? (await client())

  let deal: TrackedDeal | null
  try {
    deal = await getDeal(sb, parsed.id)
  } catch (e) {
    await answer(`⚠️ ${e instanceof Error ? e.message : String(e)}`)
    return
  }
  if (!deal) {
    await answer("⚠️ That deal is gone")
    if (typeof chatId === "number") await tg("editMessageReplyMarkup", { chat_id: chatId, message_id: mid, reply_markup: { inline_keyboard: [] } })
    return
  }
  if (deal.state === "passed" || deal.state === "dead" || deal.state === "contract") {
    await answer(`Already ${deal.state === "contract" ? "under contract" : deal.state}`)
    if (typeof chatId === "number") await tg("editMessageReplyMarkup", { chat_id: chatId, message_id: mid, reply_markup: { inline_keyboard: [] } })
    return
  }

  if (parsed.action === "s") {
    await answer("Sending…")
    const out = await sendNudge(deal.id, { store: supabaseSendStore(sb), cardMessageId: typeof mid === "number" ? mid : null, actor: "ryan", now })
    if (out.ok) {
      await appendLine(tg, cb, tapResultLine({ kind: "sent", how: out.service || "text", at: now(), nowTheirMove: out.nowTheirMove }), [])
    } else if (typeof chatId === "number") {
      // Buttons stay so he can try again.
      await tg("sendMessage", { chat_id: chatId, text: `⚠️ Not sent — ${out.error || "unknown error"}`, reply_to_message_id: mid, allow_sending_without_reply: true })
    }
    return
  }

  if (parsed.action === "r") {
    // ✍️ Draft a text / an email: write his reply, show it on this card, wait for ✅.
    if (deal.state !== "your_move") {
      await answer("It's their move now — nothing to answer")
      return
    }
    await answer("Drafting…")
    const { draftReply } = await import("./dealTrackerDraft")
    const draft = await draftReply(deal, now())
    if (typeof chatId !== "number" || typeof mid !== "number") return
    if (!draft.text) {
      await tg("sendMessage", { chat_id: chatId, text: `⚠️ No draft — ${draft.error}`, reply_to_message_id: mid, allow_sending_without_reply: true })
    }
    let updated: TrackedDeal | null = null
    try {
      // The card becomes the deal's live draft card: typed replies edit the wording, ✅ sends it.
      updated = await updateDeal(sb, deal.id, { nudge_draft: draft.text ?? null, card_message_id: mid, card_kind: "nudge" }, now())
      await logDealEvent(sb, deal.id, "draft_edit", "system", { text: draft.text ?? null, card_message_id: mid, via: "draft_button", error: draft.error ?? null })
    } catch (e) {
      await tg("sendMessage", { chat_id: chatId, text: `⚠️ Couldn't save the draft — ${e instanceof Error ? e.message : String(e)}`, reply_to_message_id: mid, allow_sending_without_reply: true })
      return
    }
    if (!updated) return
    const holding = !!updated.call_hold_until && updated.call_hold_until > pacificDate(now())
    await tg("editMessageText", {
      chat_id: chatId,
      message_id: mid,
      text: nudgeCardText(updated, { now: now(), fallback: !draft.text }),
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: buttonsFor("nudge", updated.id, { withoutCall: holding, replyDraft: true }) },
      disable_web_page_preview: true,
    })
    return
  }

  if (parsed.action === "h") {
    // ✔️ Handled: he dealt with it somewhere else (a call, in person, another chat). Nothing is sent.
    const at = now()
    try {
      await updateDeal(sb, deal.id, { ...enterTheirMove(at), watch_through: at.toISOString() }, at)
      await logDealEvent(sb, deal.id, "outbound", "ryan", { handled: true, via: "telegram", card_message_id: mid ?? null })
    } catch (e) {
      await answer(`⚠️ ${e instanceof Error ? e.message : String(e)}`)
      return
    }
    await answer("Handled — their move")
    await appendLine(tg, cb, tapResultLine({ kind: "handled" }), [])
    return
  }

  const action = parsed.action === "p" ? "pause" : parsed.action === "x" ? "pass" : "call"
  let res
  try {
    res = await applyDealAction(sb, deal.id, action, "ryan", now())
  } catch (e) {
    await answer(`⚠️ ${e instanceof Error ? e.message : String(e)}`)
    return
  }
  if (!res.ok || !res.deal) {
    await answer(`⚠️ ${res.error ?? "didn't work"}`)
    return
  }
  const d = res.deal
  if (action === "pause") {
    await answer("Paused 30 days")
    await appendLine(tg, cb, tapResultLine({ kind: "paused", until: d.paused_until ?? "" }), [])
  } else if (action === "pass") {
    await answer("Passed")
    await appendLine(tg, cb, tapResultLine({ kind: "passed" }), [])
  } else {
    await answer("OK — you're calling")
    const kind = kindOfCard(cb, deal)
    await appendLine(tg, cb, tapResultLine({ kind: "calling", until: d.call_hold_until ?? "" }), buttonsFor(kind, deal.id, { withoutCall: true, channel: deal.channel, replyDraft: kind === "nudge" && deal.state === "your_move" }))
    // His phone dials from a tap on a number in a Telegram message, so the
    // number goes in its own plain message (from the deal row, never model-written).
    const e164 = deal.contact_phone && /^\+1\d{10}$/.test(deal.contact_phone) ? deal.contact_phone : null
    if (typeof chatId === "number") {
      await tg("sendMessage", {
        chat_id: chatId,
        text: e164 ? `📞 Tap to call ${deal.contact_name}: ${e164}` : `📞 No phone number saved for ${deal.contact_name} on this deal — add one in the Deals section.`,
        reply_to_message_id: mid,
        allow_sending_without_reply: true,
      })
    }
  }
}

/** The fixed last line of every nudge card — used to recognize one when the deal lookup fails. */
const NUDGE_CARD_FOOTER = "Reply to this card to change the wording."

/**
 * A typed reply to a nudge card: the text becomes the nudge wording. Returns
 * true when handled (the caller stops). Only reply-to-a-deal's-latest-nudge-
 * card is handled; everything else returns false and falls through.
 */
export async function handleDealDraftReply(
  msg: DealReplyMessage,
  deps: { tg?: TgCall; sb?: SupabaseClient; now?: () => Date; redraft?: (deal: TrackedDeal, gist: string, now: Date) => Promise<{ text?: string; error?: string }> } = {},
): Promise<boolean> {
  const repliedId = msg.reply_to_message?.message_id
  const body = (msg.text ?? "").trim()
  const chatId = msg.chat?.id
  if (typeof repliedId !== "number" || !body || typeof chatId !== "number") return false
  const tg = deps.tg ?? defaultTg
  const now = deps.now ?? (() => new Date())
  const looksLikeNudgeCard = (msg.reply_to_message?.text ?? "").includes(NUDGE_CARD_FOOTER)
  const say = (text: string) => tg("sendMessage", { chat_id: chatId, text, reply_to_message_id: msg.message_id, allow_sending_without_reply: true })

  let deal: TrackedDeal | null
  let sb: SupabaseClient
  try {
    sb = deps.sb ?? (await client())
    deal = await getDealByCard(sb, repliedId)
  } catch (e) {
    // Never let a nudge rewrite fall through to a send path.
    if (!looksLikeNudgeCard) return false
    await say(`⚠️ Couldn't save the new wording — ${e instanceof Error ? e.message : String(e)}. Nothing was sent.`)
    return true
  }
  if (!deal) {
    if (!looksLikeNudgeCard) return false
    await say("⚠️ That card is out of date — reply to the newest card for this deal. Nothing was sent.")
    return true
  }
  if (deal.state === "passed" || deal.state === "dead" || deal.state === "contract") {
    await say(`That deal is ${deal.state === "contract" ? "under contract" : deal.state} — nothing saved, nothing sent.`)
    return true
  }

  const at = now()
  // What he types is a gist (Ryan 2026-11-30: "a gist is appropriate always"):
  // the drafter rewrites the message from it. If the rewrite fails, his words
  // go on the card as typed, and the card says so.
  const redraft = await (deps.redraft ?? (await import("./dealTrackerDraft")).redraftFromGist)(deal, body, at)
  const wording = (redraft.text ?? body).slice(0, 3000)
  let updated: TrackedDeal | null
  try {
    updated = await updateDeal(sb, deal.id, { nudge_draft: wording, card_message_id: repliedId, card_kind: "nudge" }, at)
  } catch (e) {
    await say(`⚠️ Couldn't save the new wording — ${e instanceof Error ? e.message : String(e)}. Nothing was sent.`)
    return true
  }
  if (!updated) {
    await say("⚠️ That deal is gone. Nothing was sent.")
    return true
  }
  await logDealEvent(sb, deal.id, "draft_edit", "ryan", { text: updated.nudge_draft, gist: body.slice(0, 2000), rewrite_error: redraft.error ?? null, card_message_id: repliedId, via: "telegram" })

  const header = parseNudgeHeader(msg.reply_to_message?.text)
  const holding = !!updated.call_hold_until && updated.call_hold_until > pacificDate(at)
  const edited = await tg("editMessageText", {
    chat_id: chatId,
    message_id: repliedId,
    text: nudgeCardText(updated, { day: header.day, last: header.last, backFromPause: header.backFromPause, now: at }),
    parse_mode: "HTML",
    reply_markup: { inline_keyboard: buttonsFor("nudge", updated.id, { withoutCall: holding, replyDraft: updated.state === "your_move" }) },
    disable_web_page_preview: true,
  })
  const how = redraft.text ? "Rewritten from your note" : `Couldn't rewrite it (${redraft.error}), so your words are on the card as typed`
  await say(edited?.ok
    ? `✏️ ${how}:\n\n${wording}\n\nTap ✅ Send on the card, or reply to the card again to change it.`
    : `✏️ ${how} (the card couldn't be redrawn):\n\n${wording}\n\nTap ✅ Send on the card to send it.`)
  return true
}
