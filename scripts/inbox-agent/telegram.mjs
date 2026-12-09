// Inbox Agent — Telegram sender. HTML parse mode with a plain-text retry,
// inline keyboards, and document upload for the rules file.
//
// Two bots (2026-12-09, Ryan: "The Marketing bot is for marketing only"):
// `bot: "helper"` sends from @LRGHelperBot (OPS_BOT_TOKEN) — the morning
// brief, its open-loop cards and the event-watcher cards; everything else
// still goes out from the Marketing bot. A bot can only edit / reply to its
// own messages, so rows that keep a tg_message_id also keep tg_bot
// ('helper' | null) and every edit / reply passes it back here. Taps on
// helper cards reach Mission Control through the side agent.
import { warn } from "./env.mjs"

function token(bot = "marketing") {
  return bot === "helper"
    ? process.env.OPS_BOT_TOKEN || process.env.CAMPAIGN_BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN
    : process.env.CAMPAIGN_BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN
}

/** The bot helper-bound cards really go out on — "helper" only once
 *  OPS_BOT_TOKEN is set — and so the tg_bot value to store with them
 *  ("helper" | null). Same rule as lib/tgBots sendingBot. */
export function helperBot() {
  return process.env.OPS_BOT_TOKEN ? "helper" : "marketing"
}
export function tgBotColumn(bot) {
  return bot === "helper" ? "helper" : null
}
function chatId() {
  return process.env.TELEGRAM_CHAT_ID
}

export function esc(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
}

async function call(method, body, bot = "marketing") {
  const t = token(bot)
  if (!t || !chatId()) {
    warn("telegram not configured (CAMPAIGN_BOT_TOKEN/TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID)")
    return null
  }
  try {
    const res = await fetch(`https://api.telegram.org/bot${t}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId(), ...body }),
    })
    const json = await res.json()
    if (!json.ok) warn(`telegram ${method} rejected:`, json.description)
    return json
  } catch (e) {
    warn(`telegram ${method} failed:`, e.message)
    return null
  }
}

/** One inline button: {text, data} → callback button, {text, url} → URL button
 *  (link-fetch cards open the DocuSign envelope straight from Telegram). */
export function tgButton(b) {
  return b.url ? { text: b.text, url: b.url } : { text: b.text, callback_data: b.data }
}
export function tgKeyboard(rows) {
  return { inline_keyboard: rows.map((r) => r.map(tgButton)) }
}

/** rows = [[{text,data} | {text,url}], ...]. Returns message_id or null. */
export async function tgSend(text, { rows = [], replyTo = null, html = true, dryRun = false, bot = "marketing" } = {}) {
  if (dryRun) {
    console.log("---- TELEGRAM (dry run) ----\n" + text + (rows.length ? "\nbuttons: " + JSON.stringify(rows) : ""))
    return null
  }
  const reply_markup = rows.length ? tgKeyboard(rows) : undefined
  const base = { text: text.slice(0, 4000), reply_markup, disable_web_page_preview: true }
  if (replyTo) Object.assign(base, { reply_to_message_id: replyTo, allow_sending_without_reply: true })
  let out = await call("sendMessage", html ? { ...base, parse_mode: "HTML" } : base, bot)
  if (html && out && !out.ok) {
    out = await call("sendMessage", { ...base, text: base.text.replace(/<[^>]+>/g, "") }, bot)
  }
  return out?.result?.message_id ?? null
}

/**
 * A machine-health line from the helper bot (OPS_BOT_TOKEN, falling back to the
 * Marketing bot like lib/leads opsAlertBotToken). No buttons, nothing about a person.
 */
export async function opsSend(text, { dryRun = false } = {}) {
  if (dryRun) {
    console.log("---- OPS TELEGRAM (dry run) ----\n" + text)
    return null
  }
  const t = process.env.OPS_BOT_TOKEN || token()
  if (!t || !chatId()) {
    warn("ops telegram not configured (OPS_BOT_TOKEN/CAMPAIGN_BOT_TOKEN + TELEGRAM_CHAT_ID)")
    return null
  }
  try {
    const res = await fetch(`https://api.telegram.org/bot${t}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId(), text: String(text).slice(0, 4000), parse_mode: "HTML", disable_web_page_preview: true }),
    })
    const json = await res.json()
    if (!json.ok) warn("ops telegram rejected:", json.description)
    return json?.result?.message_id ?? null
  } catch (e) {
    warn("ops telegram failed:", e.message)
    return null
  }
}

/** Rewrite a card in place (💸 Paid → the confirmation says so). Buttons replaced by `rows` (none by default). */
export async function tgEditText(messageId, text, { rows = [], dryRun = false } = {}) {
  if (dryRun) {
    console.log(`---- TELEGRAM EDIT (dry run) ${messageId} ----\n` + text + (rows.length ? "\nbuttons: " + JSON.stringify(rows) : ""))
    return null
  }
  if (!messageId) return null
  const base = { message_id: messageId, text: text.slice(0, 4000), reply_markup: tgKeyboard(rows), disable_web_page_preview: true }
  let out = await call("editMessageText", { ...base, parse_mode: "HTML" })
  if (out && !out.ok) out = await call("editMessageText", { ...base, text: base.text.replace(/<[^>]+>/g, "") })
  return out?.ok ? messageId : null
}

/** `bot` = the bot that sent the card (the row's tg_bot: "helper" or null). */
export async function tgClearButtons(messageId, bot = "marketing") {
  if (!messageId) return
  await call("editMessageReplyMarkup", { message_id: messageId, reply_markup: { inline_keyboard: [] } }, bot === "helper" ? "helper" : "marketing")
}

/** Upload a text/markdown file. Returns message_id or null. */
export async function tgSendDocument(filename, content, caption, { rows = [], dryRun = false } = {}) {
  if (dryRun) {
    console.log(`---- TELEGRAM DOCUMENT (dry run) ${filename} ----\n${caption}\n${content.slice(0, 2000)}…`)
    return null
  }
  const t = token()
  if (!t || !chatId()) return null
  const form = new FormData()
  form.append("chat_id", chatId())
  form.append("document", new Blob([content], { type: "text/markdown" }), filename)
  if (caption) form.append("caption", caption.slice(0, 1000))
  if (rows.length) {
    form.append("reply_markup", JSON.stringify(tgKeyboard(rows)))
  }
  try {
    const res = await fetch(`https://api.telegram.org/bot${t}/sendDocument`, { method: "POST", body: form })
    const json = await res.json()
    if (!json.ok) warn("telegram sendDocument rejected:", json.description)
    return json?.result?.message_id ?? null
  } catch (e) {
    warn("telegram sendDocument failed:", e.message)
    return null
  }
}
