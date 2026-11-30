// Deal tracker — the nudge draft. One Sonnet call per nudge card through
// scripts/inbox-agent/llm.mjs `complete` (injected), with a plain fallback
// when the call fails or the wording breaks a hard rule.

export const DRAFT_SYSTEM = `You write one short follow-up message that a real-estate investor (the owner) will send, after he taps a button, to someone who brought him a property deal and has gone quiet.

Rules:
- Sound like the owner's own messages in the thread you are shown: same tone, same length, same greeting habits.
- A text: 1–2 short sentences. An email: 2–4 plain sentences, no numbered or bulleted lists, no sign-off block, no subject line.
- Name the property.
- Restate his number only if he already gave one in the thread or the deal facts.
- Ask one clear question.
- No pressure, never "just checking in" or "circling back". NEVER apologize or explain a slow reply ("sorry for the delay", "been buried" are banned): he writes from strength and simply picks the conversation back up.
- Never invent facts, prices, dates or names.
- NEVER write a phone number or a link.
- Plain punctuation only: no em dashes or semicolons. He types on a phone.
- In a group text, address the group, not one person.
- When told this is the last nudge, say plainly that he will take silence as a no for now.
Output only the message text, nothing else.`

const PHONE_RE = /(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}/
const LINK_RE = /\bhttps?:\/\/|\bwww\.|\b[a-z0-9-]+\.(?:com|net|org|io|co|us|ly)\b/i

/** "Any update on 12 Oak St?" */
export function fallbackDraft(deal) {
  return `Any update on ${deal.address}?`
}

const fmt = (n) => (n === null || n === undefined || n === "" ? null : `$${Number(n).toLocaleString("en-US")}`)

export function draftPrompt(deal, thread, { last = false, today = null } = {}) {
  const kind = deal.channel === "email" ? "an email reply in the same thread" : deal.channel === "cell_group" ? "a group text" : "a text message"
  const facts = [
    `Property: ${deal.address}`,
    `Contact: ${deal.contact_name}`,
    fmt(deal.ask_price) && `Their asking price: ${fmt(deal.ask_price)}`,
    fmt(deal.my_price) && `The owner's number: ${fmt(deal.my_price)}`,
    deal.price_note && `Price note: ${deal.price_note}`,
    deal.notes && `Notes: ${String(deal.notes).slice(0, 500)}`,
  ].filter(Boolean)
  const lines = (thread || []).slice(-12).map((m) => `${m.from === "ryan" ? "OWNER" : "THEM"} (${String(m.at).slice(0, 10)}): ${String(m.text || "").replace(/\s+/g, " ").slice(0, 600)}`)
  return [
    `Write ${kind}.`,
    today ? `Today is ${today}. Every message below shows its date: work out how long ago things happened and never write "yesterday", "last week" or "the other day" unless the dates say so. After a long silence, don't refer to old events as if they were recent.` : "",
    last ? "This is the LAST nudge: say plainly he will take silence as a no for now." : "",
    "",
    "Deal facts:",
    ...facts,
    "",
    "The thread so far (oldest first):",
    lines.length ? lines.join("\n") : "(no messages available)",
  ].filter((x, i) => x !== "" || i > 0).join("\n")
}

/** A draft that breaks a hard rule is never shown as the nudge. */
export function draftAcceptable(text, deal) {
  const t = String(text || "").trim()
  if (!t) return false
  if (PHONE_RE.test(t) || LINK_RE.test(t)) return false
  if (/^\s*(?:[-*•]|\d+[.)])\s/m.test(t)) return false
  if (t.length > (deal.channel === "email" ? 1200 : 400)) return false
  return true
}

/**
 * Draft the nudge. Never throws: { text, fallback }.
 * `complete` is llm.mjs's complete({system, prompt, maxTokens, tag, thinking}).
 */
export async function draftNudge(deal, thread, { complete, last = false, today = null, warn = () => {} }) {
  try {
    const raw = await complete({ system: DRAFT_SYSTEM, prompt: draftPrompt(deal, thread, { last, today }), maxTokens: 400, tag: "[deal-tracker/nudge]", thinking: false })
    const text = String(raw || "").trim().replace(/^["“]|["”]$/g, "").trim()
    if (draftAcceptable(text, deal)) return { text, fallback: false }
    warn(`nudge draft for ${deal.id} broke a rule, using the fallback: ${text.slice(0, 120)}`)
  } catch (e) {
    warn(`nudge draft for ${deal.id} failed: ${e?.message || e}`)
  }
  return { text: fallbackDraft(deal), fallback: true }
}
