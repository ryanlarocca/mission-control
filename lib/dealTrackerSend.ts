// Deal tracker — send the drafted nudge in the deal's own thread (server only;
// 2026-11-30, briefs/BRIEF_deal-tracker-build_2026-11-30.md). Called by the ✅
// Send nudge button (lib/dealTrackerTelegram) and POST /api/deal-tracker
// {action:"send"}. Nothing here runs without one of those two.
//
//   email       reply-all in gmail_thread_id from `mailbox` (DWD client)
//   cell        Mac mini sidecar POST /send       {phone, message}
//   cell_group  Mac mini sidecar POST /send-group {chatGuid, message, allowGreen:true}
//   line        the Relationships business-line senders (office line / agents line)
//
// A send never changes the clock (clock_at / nudge_stage / next_nudge_on):
// it logs nudge_sent, sets last_msg_* and moves watch_through to now so the
// watcher doesn't read the nudge back as a fresh message from him.
// Double taps: claimSend (conditional update on sending_at) lets one caller
// through; nudgeAlreadySent stops a second send of the same card / wording.

import type { SupabaseClient } from "@supabase/supabase-js"
import { enterTheirMove, fmtLine, type DealActor, type DealEventKind, type DealPatch, type TrackedDeal } from "./dealTracker"
import { claimSend, getDeal, logDealEvent, nudgeAlreadySent, releaseSend, updateDeal } from "./dealTrackerDb"

export interface SendOutcome {
  ok: boolean
  /** true when this send was his reply on a your-move deal: it is now their move, fresh clock */
  nowTheirMove?: boolean
  /** how it went out, for the card line: "iMessage" · "SMS" · "group text" · "email from …" · "text from (408) …" */
  service?: string
  error?: string
}

/** What sendNudge needs from the database (a fake in tests). */
export interface SendStore {
  get(id: string): Promise<TrackedDeal | null>
  claim(id: string, now: Date): Promise<boolean>
  release(id: string): Promise<void>
  alreadySent(id: string): Promise<boolean>
  update(id: string, patch: DealPatch, now: Date): Promise<void>
  log(id: string, kind: DealEventKind, actor: DealActor, detail: Record<string, unknown>): Promise<void>
}

/** One send per channel (a fake in tests). */
export type SendTransport = (deal: TrackedDeal, text: string) => Promise<SendOutcome>

export interface SendNudgeOpts {
  store?: SendStore
  transport?: SendTransport
  now?: () => Date
  actor?: DealActor
  /** The card that was tapped: it must still be the deal's latest card (its draft is the one shown). */
  cardMessageId?: number | null
}

export function supabaseSendStore(sb: SupabaseClient): SendStore {
  return {
    get: (id) => getDeal(sb, id),
    claim: (id, now) => claimSend(sb, id, now),
    release: (id) => releaseSend(sb, id),
    alreadySent: (id) => nudgeAlreadySent(sb, id),
    update: async (id, patch, now) => { await updateDeal(sb, id, patch, now) },
    log: (id, kind, actor, detail) => logDealEvent(sb, id, kind, actor, detail),
  }
}

const CLOSED = new Set(["passed", "dead", "contract"])

export async function sendNudge(dealId: string, opts: SendNudgeOpts = {}): Promise<SendOutcome> {
  const store = opts.store ?? supabaseSendStore((await import("./leads")).getLeadsClient())
  const transport = opts.transport ?? realTransport
  const clock = opts.now ?? (() => new Date())
  const actor = opts.actor ?? "ryan"

  const deal = await store.get(dealId)
  if (!deal) return { ok: false, error: "deal not found" }
  if (CLOSED.has(deal.state)) return { ok: false, error: `this deal is ${deal.state === "contract" ? "under contract" : deal.state} — nothing sent` }
  const text = (deal.nudge_draft ?? "").trim()
  if (!text) return { ok: false, error: "no nudge drafted yet — reply to the card with the wording first" }
  if (opts.cardMessageId != null && deal.card_message_id !== opts.cardMessageId) {
    return { ok: false, error: "that card is out of date — use the newest card for this deal" }
  }

  if (!(await store.claim(dealId, clock()))) return { ok: false, error: "already sending — give it a few seconds" }
  try {
    if (await store.alreadySent(dealId)) return { ok: false, error: "already sent — reply to the card with new wording to send another" }
    let out: SendOutcome
    try {
      out = await transport(deal, text)
    } catch (e) {
      out = { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
    const at = clock()
    if (!out.ok) {
      await store.log(dealId, "send_failed", actor, { channel: deal.channel, error: out.error ?? "unknown error" })
      return { ok: false, error: out.error || "send failed" }
    }
    // His approved reply on a your-move deal IS his answer: their move, fresh
    // 3-day clock. A nudge on a their-move deal never changes the clock.
    const replied = deal.state === "your_move"
    await store.update(dealId, {
      ...(replied ? enterTheirMove(at) : {}),
      last_msg_at: at.toISOString(),
      last_msg_from: "ryan",
      last_msg_text: text.slice(0, 500),
      watch_through: at.toISOString(),
    }, at)
    await store.log(dealId, "nudge_sent", actor, { channel: deal.channel, service: out.service ?? null, text, card_message_id: deal.card_message_id, reply: replied })
    return { ...out, nowTheirMove: replied }
  } finally {
    await store.release(dealId)
  }
}

// ─── Real transports ───────────────────────────────────────────────────────

const SIDECAR_TIMEOUT_MS = 35_000 // iMessage send + error probe + SMS fallback (same as /api/crms/send)
// The agents line (lib/campaignSms AGENTS_LINE — not exported there).
const AGENTS_LINE = "+16509104007"

function sidecarUrl(): string {
  return (process.env.SIDECAR_URL || "http://localhost:5799").replace(/\/+$/, "")
}

async function postSidecar(path: string, body: Record<string, unknown>): Promise<{ ok: boolean; data: { success?: boolean; service?: string; error?: string }; error?: string }> {
  const { sidecarHeaders } = await import("./sidecar")
  try {
    const res = await fetch(`${sidecarUrl()}${path}`, {
      method: "POST",
      headers: sidecarHeaders(),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(SIDECAR_TIMEOUT_MS),
      cache: "no-store",
    })
    const data = (await res.json().catch(() => ({}))) as { success?: boolean; service?: string; error?: string }
    if (!res.ok || data.success !== true) return { ok: false, data, error: data.error || `the Mac mini said HTTP ${res.status}` }
    return { ok: true, data }
  } catch (e) {
    const name = e instanceof Error ? e.name : ""
    return {
      ok: false,
      data: {},
      error: name === "TimeoutError" || name === "AbortError" ? "the Mac mini didn't answer in 35 seconds — check your phone before trying again" : "couldn't reach the Mac mini",
    }
  }
}

async function sendCell(deal: TrackedDeal, text: string): Promise<SendOutcome> {
  const ten = (deal.contact_phone ?? "").replace(/\D/g, "").slice(-10)
  if (ten.length !== 10) return { ok: false, error: "no phone number on this deal" }
  const { getLeadsClient } = await import("./leads")
  const { checkContactDnc } = await import("./dnc")
  try {
    const dnc = await checkContactDnc(getLeadsClient(), { phone: ten }, "sms")
    if (dnc.dnc) return { ok: false, error: `not texting — ${dnc.why}` }
  } catch (e) {
    return { ok: false, error: `the do-not-contact check failed, so nothing was sent (${e instanceof Error ? e.message : String(e)})` }
  }
  const r = await postSidecar("/send", { phone: ten, message: text })
  return r.ok ? { ok: true, service: r.data.service || "text" } : { ok: false, error: r.error }
}

async function sendGroup(deal: TrackedDeal, text: string): Promise<SendOutcome> {
  if (!deal.chat_guid) return { ok: false, error: "no group chat id on this deal" }
  const r = await postSidecar("/send-group", { chatGuid: deal.chat_guid, message: text, allowGreen: true })
  return r.ok ? { ok: true, service: "group text" } : { ok: false, error: r.error }
}

/** Every address in a header value ("A <a@x>, b@y"), lowercased. */
export function addressesIn(header: string | null | undefined): string[] {
  return Array.from((header ?? "").matchAll(/[^\s<>,;:"()]+@[^\s<>,;:"()]+\.[^\s<>,;:"()]+/g)).map((m) => m[0].toLowerCase())
}

/** Reply-all recipients: From + To of the last message → To, its Cc → Cc, minus our own mailboxes. */
export function replyAllRecipients(
  h: { from?: string | null; to?: string | null; cc?: string | null },
  isOwn: (addr: string) => boolean,
  fallback?: string | null,
): { to: string[]; cc: string[] } {
  const seen = new Set<string>()
  const take = (list: string[]) => list.filter((a) => !isOwn(a) && !seen.has(a) && (seen.add(a), true))
  let to = take([...addressesIn(h.from), ...addressesIn(h.to)])
  let cc = take(addressesIn(h.cc))
  if (!to.length && cc.length) { to = cc; cc = [] }
  if (!to.length && fallback && fallback.includes("@") && !isOwn(fallback.toLowerCase())) to = [fallback.toLowerCase()]
  return { to, cc }
}

/** The From header his earlier messages in the thread used for `mailbox` (keeps his display name); else the bare address. */
export function senderHeaderFor(mailbox: string, fromHeaders: string[]): string {
  for (const f of [...fromHeaders].reverse()) {
    if (!addressesIn(f).includes(mailbox)) continue
    const name = /^\s*"?([^"<]+?)"?\s*</.exec(f)?.[1]?.trim()
    if (name && !/[\r\n]/.test(name)) return `${name} <${mailbox}>`
  }
  return mailbox
}

async function sendEmail(deal: TrackedDeal, text: string): Promise<SendOutcome> {
  const mailbox = (deal.mailbox ?? "").trim().toLowerCase()
  if (!deal.gmail_thread_id || !mailbox) return { ok: false, error: "no email thread on this deal" }
  const { getGmailClient } = await import("./gmail")
  const { buildEmailMime, toGmailRaw } = await import("./emailMime")
  const { emailTouchMessage, isOwnMailbox, replySubject } = await import("./relationshipEmail")
  const { getLeadsClient } = await import("./leads")
  const sb = getLeadsClient()

  if (deal.contact_email) {
    try {
      const { checkContactDnc } = await import("./dnc")
      const dnc = await checkContactDnc(sb, { email: deal.contact_email }, "email")
      if (dnc.dnc) return { ok: false, error: `not emailing — ${dnc.why}` }
    } catch (e) {
      return { ok: false, error: `the do-not-contact check failed, so nothing was sent (${e instanceof Error ? e.message : String(e)})` }
    }
  }

  const gmail = getGmailClient(mailbox)
  let headers: Record<string, string> = {}
  let fromHeader = mailbox
  try {
    const { data } = await gmail.users.threads.get({
      userId: "me",
      id: deal.gmail_thread_id,
      format: "metadata",
      metadataHeaders: ["Message-ID", "References", "Subject", "From", "To", "Cc"],
    })
    const last = (data.messages ?? []).at(-1)
    if (!last) return { ok: false, error: "the email thread is empty" }
    headers = Object.fromEntries((last.payload?.headers ?? []).map((x) => [String(x.name).toLowerCase(), x.value ?? ""]))
    fromHeader = senderHeaderFor(mailbox, (data.messages ?? []).map((m) => (m.payload?.headers ?? []).find((x) => String(x.name).toLowerCase() === "from")?.value ?? ""))
  } catch (e) {
    return { ok: false, error: `couldn't read the email thread in ${mailbox} (${e instanceof Error ? e.message : String(e)})` }
  }

  const own = (a: string) => a === mailbox || isOwnMailbox(a)
  const { to, cc } = replyAllRecipients({ from: headers["from"], to: headers["to"], cc: headers["cc"] }, own, deal.contact_email)
  if (!to.length) return { ok: false, error: "no one to reply to in that thread" }
  const subject = replySubject(headers["subject"])
  const msgId = headers["message-id"] ?? ""
  const references = [headers["references"], msgId].filter(Boolean).join(" ")
  const mime = buildEmailMime({
    from: fromHeader,
    to: to.join(", "),
    subject,
    body: text,
    extraHeaders: [
      ...(cc.length ? [`Cc: ${cc.join(", ")}`] : []),
      ...(msgId ? [`In-Reply-To: ${msgId}`] : []),
      ...(references ? [`References: ${references}`] : []),
    ],
  })
  let sentId: string | null = null
  let sentThread: string | null = null
  try {
    const { data } = await gmail.users.messages.send({ userId: "me", requestBody: { raw: toGmailRaw(mime), threadId: deal.gmail_thread_id } })
    sentId = data.id ?? null
    sentThread = data.threadId ?? null
  } catch (e) {
    return { ok: false, error: `Gmail didn't send it (${e instanceof Error ? e.message : String(e)})` }
  }

  // The same bookkeeping sendRelationshipEmail does after a send: the sent
  // touch (with Gmail ids so the ryan@ email sync doesn't log it twice) and
  // last_contacted_at. Best-effort — the email already went out.
  if (deal.relationship_id) {
    try {
      const { data: rel } = await sb.from("relationships").select("id, tier, category").eq("id", deal.relationship_id).maybeSingle<{ id: string; tier: string | null; category: string | null }>()
      if (rel) {
        const ins = await sb.from("relationship_touches").insert({
          relationship_id: rel.id,
          modality: "email",
          action: "sent",
          message: emailTouchMessage(subject, text),
          tier_at_touch: rel.tier,
          category_at_touch: rel.category,
          gmail_message_id: sentId,
          gmail_thread_id: sentThread,
        })
        if (ins.error) console.error("[deal-tracker] touch insert failed:", ins.error.message)
        const upd = await sb.from("relationships").update({ last_contacted_at: new Date().toISOString() }).eq("id", rel.id)
        if (upd.error) console.error("[deal-tracker] last_contacted_at update failed:", upd.error.message)
      }
    } catch (e) {
      console.error("[deal-tracker] email bookkeeping failed:", e instanceof Error ? e.message : String(e))
    }
  }
  return { ok: true, service: `email from ${mailbox}` }
}

async function sendLine(deal: TrackedDeal, text: string): Promise<SendOutcome> {
  if (!deal.relationship_id) return { ok: false, error: "no card for this line" }
  const { getLeadsClient } = await import("./leads")
  const sb = getLeadsClient()
  const { data: rel, error } = await sb
    .from("relationships")
    .select("id, name, phone, status, tier, category")
    .eq("id", deal.relationship_id)
    .maybeSingle<{ id: string; name: string | null; phone: string | null; status: string | null; tier: string | null; category: string | null }>()
  if (error) return { ok: false, error: `couldn't read the Relationships card (${error.message})` }
  if (!rel) return { ok: false, error: "no card for this line" }
  const to = deal.contact_phone || rel.phone
  if (!to) return { ok: false, error: "no phone number on this deal or its card" }
  if (deal.twilio_line === AGENTS_LINE) {
    const { sendAgentsLineText } = await import("./campaignSms")
    const out = await sendAgentsLineText({ to10: to.replace(/\D/g, "").slice(-10), body: text })
    return out.success ? { ok: true, service: `text from ${fmtLine(AGENTS_LINE)}` } : { ok: false, error: out.error || "the agents line didn't send it" }
  }
  // The office line they last texted, else the card line (lib/office-reply).
  const { sendOfficeText } = await import("./office-reply")
  const out = await sendOfficeText(sb, rel, to, text)
  return out.ok ? { ok: true, service: `text from ${fmtLine(out.from)}` } : { ok: false, error: out.error }
}

export const realTransport: SendTransport = (deal, text) => {
  switch (deal.channel) {
    case "cell": return sendCell(deal, text)
    case "cell_group": return sendGroup(deal, text)
    case "email": return sendEmail(deal, text)
    case "line": return sendLine(deal, text)
    default: return Promise.resolve({ ok: false, error: `unknown channel ${String(deal.channel)}` })
  }
}
