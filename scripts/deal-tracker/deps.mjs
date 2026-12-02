// Deal tracker — the real dependencies on the mini: the inbox agent's Supabase
// client and settings store, its Telegram helpers (Marketing bot for cards, the
// ops bot for machine alerts), its DWD Gmail client and its model client.
import fs from "node:fs"
import path from "node:path"
import { MAILBOX, REPO_ROOT, log, sb, warn } from "../inbox-agent/env.mjs"
import { opsSend, tgClearButtons, tgSend } from "../inbox-agent/telegram.mjs"
import { SETTINGS_KEY } from "./watch.mjs"

const ACTIVE = ["your_move", "their_move", "paused"]

function campaignConfig() {
  try {
    return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "config/email-campaigns.json"), "utf-8"))
  } catch (e) {
    warn("deal tracker: config/email-campaigns.json unreadable:", e.message)
    return {}
  }
}

async function getSetting() {
  const { data, error } = await sb().from("inbox_settings").select("value").eq("key", SETTINGS_KEY).maybeSingle()
  if (error) throw new Error(`inbox_settings read ${SETTINGS_KEY}: ${error.message}`)
  return data?.value || {}
}
async function setSetting(patch) {
  const value = { ...(await getSetting()), ...patch }
  const { error } = await sb().from("inbox_settings").upsert({ key: SETTINGS_KEY, value, updated_at: new Date().toISOString() })
  if (error) throw new Error(`inbox_settings write ${SETTINGS_KEY}: ${error.message}`)
}

const store = {
  async listDeals() {
    const { data, error } = await sb().from("tracked_deals").select("*").in("state", ACTIVE).order("clock_at", { ascending: true }).limit(1000)
    if (error) throw new Error(`tracked_deals read: ${error.message}`)
    return data || []
  },
  async updateDeal(id, patch) {
    const { error } = await sb().from("tracked_deals").update(patch).eq("id", id)
    if (error) throw new Error(`tracked_deals update ${id}: ${error.message}`)
  },
  async insertEvent(row) {
    const { error } = await sb().from("tracked_deal_events").insert(row)
    if (error) warn(`deal tracker: event ${row.kind} for ${row.deal_id} not logged:`, error.message)
  },
  async lineTouches(relationshipIds, sinceIso) {
    if (!relationshipIds.length) return []
    const { data, error } = await sb()
      .from("relationship_touches")
      .select("relationship_id, occurred_at, action, modality, message, twilio_number")
      .in("relationship_id", relationshipIds)
      .eq("modality", "sms")
      .in("action", ["inbound", "sent"])
      .gt("occurred_at", sinceIso)
      .order("occurred_at", { ascending: true })
      .limit(2000)
    if (error) throw new Error(`relationship_touches read: ${error.message}`)
    return data || []
  },
  /** Same row lib/alertSubject.ts rememberAlertSubject writes. */
  async rememberSubject(row) {
    const { error } = await sb().from("telegram_alert_subjects").upsert(row, { onConflict: "message_id" })
    if (error) warn("deal tracker: alert subject not stored:", error.message)
  },
  getSetting,
  setSetting,
}

const gmailClients = new Map()
async function gmailThread(mailbox, threadId) {
  const { gmailClient } = await import("../inbox-agent/gmail.mjs")
  if (!gmailClients.has(mailbox)) gmailClients.set(mailbox, gmailClient(mailbox))
  const gmail = await gmailClients.get(mailbox)
  const { data } = await gmail.users.threads.get({ userId: "me", id: threadId, format: "metadata", metadataHeaders: ["From", "To", "Cc", "Subject", "Date"] })
  return data
}

/** Messages matching a Gmail query (metadata only, newest 20). */
async function gmailSearch(mailbox, q) {
  const { gmailClient } = await import("../inbox-agent/gmail.mjs")
  if (!gmailClients.has(mailbox)) gmailClients.set(mailbox, gmailClient(mailbox))
  const gmail = await gmailClients.get(mailbox)
  const { data } = await gmail.users.messages.list({ userId: "me", q, maxResults: 20 })
  const out = []
  for (const { id } of data.messages || []) {
    const { data: m } = await gmail.users.messages.get({ userId: "me", id, format: "metadata", metadataHeaders: ["From", "To", "Cc", "Subject", "Date"] })
    out.push(m)
  }
  return out
}

async function complete(args) {
  const llm = await import("../inbox-agent/llm.mjs")
  return llm.complete(args)
}

export function realDeps() {
  return {
    store,
    telegram: {
      send: (text, { rows = [] } = {}) => tgSend(text, { rows }),
      clearButtons: (id) => tgClearButtons(id),
    },
    ops: (text) => opsSend(text),
    fetch: (...a) => fetch(...a),
    gmailThread,
    gmailSearch,
    complete,
    now: () => new Date(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    log,
    warn,
    inboxMailbox: MAILBOX,
    campaignConfig: campaignConfig(),
  }
}
