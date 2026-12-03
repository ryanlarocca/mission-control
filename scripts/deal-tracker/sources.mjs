// Deal tracker — where thread messages come from. Every source turns its rows
// into the same shape: { at, from: "ryan" | "them", text, source }.
//   texts  — The Pile on the mini (GET /pile/texts), one request per check
//   email  — Gmail threads.get as the deal's mailbox
//   lines  — relationship_touches (business-line texts, modality sms)

export const SIDECAR = "http://localhost:5799"
export const TEXTS_TIMEOUT_MS = 8000
export const ACTIVE_STATES = ["your_move", "their_move", "paused"]
export const TEXT_CHANNELS = ["cell", "cell_group"]

export const last10 = (s) => String(s ?? "").replace(/\D/g, "").slice(-10)

/** Oldest watch_through among the active text-channel deals, or null (skip the request). */
export function textsSince(deals) {
  const ws = deals
    .filter((d) => ACTIVE_STATES.includes(d.state) && TEXT_CHANNELS.includes(d.channel))
    .map((d) => Date.parse(d.watch_through))
    .filter(Number.isFinite)
  return ws.length ? new Date(Math.min(...ws)).toISOString() : null
}

/** Does a /pile/texts row belong to this deal's thread? */
export function textRowMatches(row, deal) {
  if (!row) return false
  if (deal.channel === "cell_group") return !!deal.chat_key && row.group?.chat === deal.chat_key
  if (deal.channel === "cell") {
    const p = last10(deal.contact_phone)
    return row.group == null && p.length === 10 && last10(row.number) === p
  }
  return false
}

export function textRowToMessage(row) {
  return { at: row.at, from: row.from_me ? "ryan" : "them", text: row.text ?? "", source: "texts" }
}

/**
 * One GET /pile/texts with an 8 s timeout. Never throws:
 *   { ok: true, rows } | { ok: false, error }
 */
export async function fetchTexts({ fetch: f = fetch, since, limit = 2000, phone = null, timeoutMs = TEXTS_TIMEOUT_MS, base = SIDECAR }) {
  const u = new URL(`${base}/pile/texts`)
  if (since) u.searchParams.set("since", since)
  if (phone) u.searchParams.set("phone", phone)
  u.searchParams.set("limit", String(limit))
  const ac = new AbortController()
  let timer
  try {
    const timeout = new Promise((_, rej) => {
      timer = setTimeout(() => {
        ac.abort()
        rej(new Error(`timed out after ${timeoutMs / 1000}s`))
      }, timeoutMs)
    })
    const res = await Promise.race([f(u.toString(), { signal: ac.signal }), timeout])
    if (!res.ok) return { ok: false, error: `pile/texts HTTP ${res.status}` }
    const rows = await Promise.race([res.json(), timeout])
    if (!Array.isArray(rows)) return { ok: false, error: "pile/texts did not return a list" }
    return { ok: true, rows }
  } catch (e) {
    return { ok: false, error: e?.message || String(e) }
  } finally {
    clearTimeout(timer)
  }
}

// ------------------------------------------------------------------ email

function header(headers, name) {
  const h = (headers || []).find((x) => x.name?.toLowerCase() === name.toLowerCase())
  return h?.value || ""
}
export function emailOf(from) {
  const m = /<([^>]+)>/.exec(from || "")
  return (m ? m[1] : from || "").trim().toLowerCase()
}

/** Gmail thread (threads.get data) → messages. "From him" = From is one of `ours`. */
export function threadToMessages(thread, ours) {
  const own = new Set([...ours].map((x) => String(x || "").toLowerCase()).filter(Boolean))
  return (thread?.messages || [])
    .filter((m) => !(m.labelIds || []).includes("DRAFT"))
    .map((m) => ({
      at: m.internalDate ? new Date(Number(m.internalDate)).toISOString() : null,
      from: own.has(emailOf(header(m.payload?.headers, "From"))) ? "ryan" : "them",
      text: decodeSnippet(m.snippet || ""),
      source: "email",
      id: m.id,
    }))
    .filter((m) => m.at)
}

/**
 * Email that isn't on the deal's saved thread (2026-12-02: Tami sent the Nola inspection
 * reports as a NEW email and the tracker never saw it). Addresses compare without dots or
 * +tags in the local part (tamilantis@ = tami.lantis@); the display name counts too.
 */
export function normEmail(addr) {
  const a = String(addr || "").trim().toLowerCase()
  const at = a.lastIndexOf("@")
  if (at < 1) return a
  return a.slice(0, at).split("+")[0].replace(/\./g, "") + a.slice(at)
}

function nameOf(from) {
  const m = /^\s*"?([^"<]*?)"?\s*</.exec(from || "")
  return (m ? m[1] : "").trim().toLowerCase()
}

function addressList(v) {
  return String(v || "").split(",").map((x) => ({ email: normEmail(emailOf(x)), name: nameOf(x) }))
}

/** Gmail query for anything to/from the deal's contact since `sinceIso`; null when the deal has no email or name to go on. */
export function contactQuery(deal, sinceIso) {
  const terms = []
  if (deal?.contact_email) terms.push(`from:${deal.contact_email}`, `to:${deal.contact_email}`)
  const name = String(deal?.contact_name || "").trim()
  if (name.split(/\s+/).length >= 2 && !/["{}()]/.test(name)) terms.push(`from:"${name}"`, `to:"${name}"`)
  if (!terms.length) return null
  const after = Math.floor(Date.parse(sinceIso) / 1000)
  return `{${terms.join(" ")}}` + (Number.isFinite(after) ? ` after:${after}` : "") + " -in:drafts"
}

/** Is this message between him and the deal's contact? (search hits are re-checked here; Gmail's name match is loose) */
export function messageWithContact(m, deal, ours) {
  // Agent newsletters / promos aren't a reply (Tami's "Holiday Newsletter" matched her name).
  if ((m.labelIds || []).some((l) => ["CATEGORY_PROMOTIONS", "CATEGORY_SOCIAL", "CATEGORY_FORUMS", "SPAM", "TRASH"].includes(l))) return false
  if (/newsletter|unsubscribe/i.test(`${m.snippet || ""} ${header(m.payload?.headers, "Subject")}`)) return false
  const h = m.payload?.headers
  const own = new Set([...ours].map(normEmail))
  const want = deal?.contact_email ? normEmail(deal.contact_email) : null
  const wantName = String(deal?.contact_name || "").trim().toLowerCase()
  const hit = (p) => (want && p.email === want) || (wantName && p.name === wantName)
  const from = { email: normEmail(emailOf(header(h, "From"))), name: nameOf(header(h, "From")) }
  if (own.has(from.email)) return [...addressList(header(h, "To")), ...addressList(header(h, "Cc"))].some(hit)
  return hit(from)
}

/** Street number + first word of the street ("2183 nola"), to tell an agent's deals apart. */
export function streetTag(deal) {
  const m = /^\s*(\d+)\s+([A-Za-z]+)/.exec(deal?.address || "")
  return m ? `${m[1]} ${m[2]}`.toLowerCase() : null
}

export function decodeSnippet(s) {
  return String(s).replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")
}

/** Every mailbox that counts as him: the deal's, the inbox agent's, and config/email-campaigns.json. */
export function ourMailboxes(deal, inboxMailbox, campaignConfig = {}) {
  const out = new Set()
  if (deal?.mailbox) out.add(deal.mailbox.toLowerCase())
  if (inboxMailbox) out.add(inboxMailbox.toLowerCase())
  for (const [addr, v] of Object.entries(campaignConfig || {})) {
    if (addr.includes("@")) out.add(addr.toLowerCase())
    if (v && typeof v.mailbox === "string") out.add(v.mailbox.toLowerCase())
  }
  return out
}

// ------------------------------------------------------------------ business lines

/** relationship_touches rows → messages for one line deal. inbound → them; sent with twilio_number → him. */
export function touchesToMessages(rows, deal) {
  const out = []
  for (const r of rows || []) {
    if (r.relationship_id !== deal.relationship_id) continue
    if (r.modality && r.modality !== "sms") continue
    // A touch on a different business line than the deal's thread is another conversation.
    if (deal.twilio_line && r.twilio_number && last10(r.twilio_number) !== last10(deal.twilio_line)) continue
    if (r.action === "inbound") out.push({ at: r.occurred_at, from: "them", text: r.message ?? "", source: "line" })
    else if (r.action === "sent" && r.twilio_number) out.push({ at: r.occurred_at, from: "ryan", text: r.message ?? "", source: "line" })
  }
  return out.filter((m) => m.at)
}

/**
 * The active tracked deal an inbound email is about, or null. 2026-12-02: Jamie's HomeLight
 * "shared the property packet" emails for 2183 Nola (a deal we're already working, offer going
 * in) were screened as a new "Direct lead" in Telegram. A deal we track is never a new lead.
 * Match: the deal's street ("2183 nola") is in the email's property address, subject or text;
 * or the sender is the deal's contact and the email names no other property.
 */
export function trackedDealFor(email, deals) {
  const from = normEmail(email?.fromEmail)
  const fromName = String(email?.fromName || "").trim().toLowerCase()
  const addr = String(email?.dealAddress || "")
  const hay = `${addr} ${email?.subject || ""} ${String(email?.text || "").slice(0, 4000)}`.toLowerCase()
  for (const d of deals || []) {
    const tag = streetTag(d)
    if (tag) {
      const [num, word] = tag.split(" ")
      if (new RegExp(`(^|\\D)${num}\\s+${word}\\b`).test(hay)) return d
    }
    const isContact = (d.contact_email && from && normEmail(d.contact_email) === from) ||
      (d.contact_name && fromName && String(d.contact_name).trim().toLowerCase() === fromName)
    if (isContact && !addr.trim()) return d
  }
  return null
}
