// Deal tracker — draft HIS reply to their message, for a your-move card
// (server only; 2026-11-30). ✍️ on the card → this → the draft shows on the
// card → ✅ sends it in the same thread. Nothing here sends anything.

import type { TrackedDeal } from "./dealTracker"
import { pacificDate } from "./dealTracker"

export interface ThreadMsg { at: string; from: "ryan" | "them"; text: string }

export const REPLY_SYSTEM = `You write one reply that a real-estate investor (the owner) will send, after he reads and approves it, to someone who brought him a property deal. They wrote last; this is his answer.

Rules:
- Sound like the owner's own messages in the thread you are shown: same tone, same length, same greeting habits.
- A text: 1–3 short sentences. An email: 2–5 plain sentences, no numbered or bulleted lists, no sign-off block, no subject line.
- Answer what they actually said. If they asked him to call, or said they have an update, ask what the update is or say he will call; do not invent a time.
- If their message needs a decision only he can make (a price, yes or no on a property he has not looked at), do not decide for him: ask the one question that moves it forward (the price, the address, the condition, whether it is off-market).
- Never state a price, offer, term or date that is not already in the thread or the deal facts.
- NEVER apologize and never explain a slow reply ("sorry for the delay", "been buried", "sorry for the slow reply" are banned), however long it has been. He writes from strength: after a long gap he simply picks the conversation back up, the way a busy buyer would (how's it going, seeing anything new, what happened with that one).
- Never invent facts or names. NEVER write a phone number or a link.
- In a group text, address the group.
Output only the message text, nothing else.`

const PHONE_RE = /(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}/
const LINK_RE = /\bhttps?:\/\/|\bwww\./i

export function replyPrompt(deal: TrackedDeal, thread: ThreadMsg[], today: string): string {
  const kind = deal.channel === "email" ? "an email reply in the same thread" : deal.channel === "cell_group" ? "a group text" : "a text message"
  const money = (n: number | null) => (n == null ? null : `$${Number(n).toLocaleString("en-US")}`)
  const facts = [
    `Property: ${deal.address}`,
    `Contact: ${deal.contact_name}`,
    money(deal.ask_price) && `Their asking price: ${money(deal.ask_price)}`,
    money(deal.my_price) && `The owner's number: ${money(deal.my_price)}`,
    deal.price_note && `Price note: ${deal.price_note}`,
    deal.notes && `Notes: ${deal.notes.slice(0, 500)}`,
  ].filter(Boolean)
  const lines = thread.slice(-14).map((m) => `${m.from === "ryan" ? "OWNER" : "THEM"} (${m.at.slice(0, 10)}): ${m.text.replace(/\s+/g, " ").slice(0, 700)}`)
  if (!lines.length && deal.last_msg_text) lines.push(`THEM (${(deal.last_msg_at ?? "").slice(0, 10)}): ${deal.last_msg_text}`)
  return [
    `Write ${kind}. Today is ${today}; every message shows its date, so work out how long ago things happened and never call old events recent.`,
    "",
    "Deal facts:",
    ...facts,
    "",
    "The thread so far (oldest first):",
    lines.length ? lines.join("\n") : "(no messages available)",
  ].join("\n")
}

export function replyAcceptable(text: string, deal: Pick<TrackedDeal, "channel">): boolean {
  const t = text.trim()
  if (!t) return false
  if (PHONE_RE.test(t) || LINK_RE.test(t)) return false
  if (/^\s*(?:[-*•]|\d+[.)])\s/m.test(t)) return false
  return t.length <= (deal.channel === "email" ? 1500 : 500)
}

const TAPBACK_RE = /^(Liked|Loved|Disliked|Laughed at|Emphasized|Questioned|Reacted\s.+?\sto)\s+[“"]/

/** The thread's recent messages (oldest first). Never throws; [] when it can't be read. */
export async function fetchDealThread(deal: TrackedDeal, now: Date = new Date()): Promise<ThreadMsg[]> {
  try {
    if (deal.channel === "cell" || deal.channel === "cell_group") {
      const base = (process.env.SIDECAR_URL || "http://localhost:5799").replace(/\/+$/, "")
      const { sidecarHeaders } = await import("./sidecar")
      const u = new URL(`${base}/pile/texts`)
      u.searchParams.set("since", new Date(now.getTime() - 90 * 86_400_000).toISOString())
      const ten = (deal.contact_phone ?? "").replace(/\D/g, "").slice(-10)
      if (deal.channel === "cell") {
        if (ten.length !== 10) return []
        u.searchParams.set("phone", ten)
        u.searchParams.set("groups", "0")
        u.searchParams.set("limit", "40")
      } else u.searchParams.set("limit", "1500")
      const res = await fetch(u.toString(), { headers: sidecarHeaders(), signal: AbortSignal.timeout(12_000), cache: "no-store" })
      if (!res.ok) return []
      const rows = (await res.json()) as Array<{ at: string; from_me: boolean; text: string | null; group: { chat: string } | null }>
      return rows
        .filter((r) => (deal.channel === "cell_group" ? r.group?.chat === deal.chat_key : r.group == null))
        .filter((r) => r.text && r.text.trim() && !/^￼+$/.test(r.text.trim()) && !TAPBACK_RE.test(r.text.trim()))
        .map((r) => ({ at: r.at, from: r.from_me ? ("ryan" as const) : ("them" as const), text: r.text as string }))
        .sort((a, b) => (a.at < b.at ? -1 : 1))
        .slice(-14)
    }
    if (deal.channel === "email" && deal.gmail_thread_id && deal.mailbox) {
      const { getGmailClient } = await import("./gmail")
      const { isOwnMailbox } = await import("./relationshipEmail")
      const gmail = getGmailClient(deal.mailbox)
      const { data } = await gmail.users.threads.get({ userId: "me", id: deal.gmail_thread_id, format: "metadata", metadataHeaders: ["From"] })
      const mailbox = deal.mailbox.toLowerCase()
      return (data.messages ?? []).map((m) => {
        const from = ((m.payload?.headers ?? []).find((h) => String(h.name).toLowerCase() === "from")?.value ?? "").toLowerCase()
        const addr = /<([^>]+)>/.exec(from)?.[1] ?? from.trim()
        return {
          at: new Date(Number(m.internalDate ?? 0)).toISOString(),
          from: addr === mailbox || isOwnMailbox(addr) ? ("ryan" as const) : ("them" as const),
          text: (m.snippet ?? "").replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&"),
        }
      })
    }
  } catch (e) {
    console.error("[deal-tracker] thread read failed:", e instanceof Error ? e.message : String(e))
  }
  return []
}

/** Draft his reply. Never throws: { text } or { error }. */
export async function draftReply(deal: TrackedDeal, now: Date = new Date()): Promise<{ text?: string; error?: string }> {
  const thread = await fetchDealThread(deal, now)
  try {
    const { completeText, SONNET } = await import("./llm")
    const out = await completeText({
      model: SONNET,
      system: REPLY_SYSTEM,
      prompt: replyPrompt(deal, thread, pacificDate(now)),
      maxTokens: 500,
      thinking: false,
      tag: "[deal-tracker/reply]",
      lane: "drafts",
    })
    const text = out.text.trim().replace(/^["“]|["”]$/g, "").trim()
    if (replyAcceptable(text, deal)) return { text }
    return { error: "the draft broke a rule (a phone number, a link or a list) — reply to the card with your own wording" }
  } catch (e) {
    return { error: `the drafter failed (${e instanceof Error ? e.message : String(e)}) — reply to the card with your own wording` }
  }
}
