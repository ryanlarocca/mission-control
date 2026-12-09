// Shared Gmail sender for the agent campaign (engine + test batches).
//
// One auth path: service account with domain-wide delegation, impersonating a
// mailbox on the lrghomes Workspace tenant (*@lrghomes.com,
// *@lrghomesbuys.com, *@lrghomesoffers.com). DWD is per customer, so the
// secondary domains inherit the grant — verified 2026-09-03 via
// scripts/check-dwd-scopes.mjs (gmail.modify mints for all three;
// gmail.send is NOT granted but messages.send works under gmail.modify).
//
// The consumer-Gmail OAuth path (ryan.lrghomes@gmail.com, 2026-08-21) was
// retired 2026-09-01 and removed 2026-09-06 (September rebuild, item 4). That
// address never sends again; a request to authenticate as any mailbox outside
// the tenant is refused here, before any credential is touched.
import { createHmac } from "node:crypto"
import { google } from "googleapis"
import emailMime from "./email-mime.js"
import { splitColdSignature, signatureHtml, signatureText, buildSignedMime } from "./email-signature.mjs"
const { buildEmailMime, bodyToHtml } = emailMime

export const GMAIL_SCOPES = ["https://www.googleapis.com/auth/gmail.modify"]

/** Domains the DWD grant can impersonate. Keep in sync with OWN_DOMAINS in lib/campaignInbox.ts and ALLOWED_DOMAINS in scripts/add-email-mailbox.mjs. */
export const TENANT_DOMAINS = ["lrghomes.com", "lrghomesbuys.com", "lrghomesoffers.com"]

export function isTenantMailbox(mailbox) {
  const m = String(mailbox || "").trim().toLowerCase()
  const at = m.lastIndexOf("@")
  return at > 0 && TENANT_DOMAINS.includes(m.slice(at + 1))
}

/** Authenticated Gmail client for `mailbox` (DWD; tenant mailboxes only). */
export async function gmailClientFor(mailbox) {
  if (!isTenantMailbox(mailbox)) {
    throw new Error(`refusing to authenticate as ${mailbox}: not on the lrghomes Workspace tenant (${TENANT_DOMAINS.join(", ")}) — the consumer-Gmail sender was retired 2026-09-01`)
  }
  const keyJson = process.env.GOOGLE_SERVICE_ACCOUNT_KEY
  if (!keyJson) throw new Error("GOOGLE_SERVICE_ACCOUNT_KEY not set")
  const credentials = JSON.parse(keyJson)
  const auth = new google.auth.JWT({
    email: credentials.client_email,
    key: credentials.private_key,
    scopes: GMAIL_SCOPES,
    subject: String(mailbox).trim().toLowerCase(),
  })
  await auth.authorize()
  return google.gmail({ version: "v1", auth })
}

export function unsubToken(contactId) {
  const secret = process.env.CAMPAIGN_UNSUB_SECRET || ""
  return `${contactId}.${createHmac("sha256", secret).update(contactId).digest("hex").slice(0, 32)}`
}

/**
 * Full RFC822 message for a campaign send. `contactId` + CAMPAIGN_UNSUB_SECRET
 * → RFC 8058 one-click List-Unsubscribe headers; pass `unsubHeaders:false`
 * to suppress them. The engine passes false on every touch unless
 * CAMPAIGN_UNSUB_HEADERS=1 (2026-09-24: the 8/21 test showed the headers
 * alone flip Primary → Promotions; the body's "reply remove" line is the
 * opt-out).
 */
export function buildCampaignMime({ from, to, subject, body, contactId, unsubHeaders = true, extraHeaders = [] }) {
  const headers = [...extraHeaders]
  if (unsubHeaders && contactId && process.env.CAMPAIGN_UNSUB_SECRET) {
    const url = `https://mission-control-three-chi.vercel.app/api/campaign/unsub/${unsubToken(contactId)}`
    headers.push(`List-Unsubscribe: <mailto:${from}?subject=unsubscribe>, <${url}>`)
    headers.push("List-Unsubscribe-Post: List-Unsubscribe=One-Click")
  }
  // Ryan 2026-12-08: the stock signature becomes a real block (photo, name,
  // phone). Drafts keep the plain text; it is swapped here. NO website link on
  // cold: judge-inbox tests 12-8 — photo+link → Spam, link only → Spam, photo
  // only → Inbox, old signature → Inbox (lrghomes.com's July reputation). The
  // warm email (offers) carries the link and landed Inbox.
  const sig = splitColdSignature(body)
  if (sig) {
    const opts = { phone: sig.phone, phoneLabel: "Call or text: ", footer: sig.footer, link: false }
    return buildSignedMime({
      headers: [`From: Ryan LaRocca <${from}>`, `To: ${to}`, `Subject: ${subject}`, ...headers],
      text: `${sig.main}\n\n${signatureText(opts)}`,
      html: `${bodyToHtml(sig.main)}${signatureHtml(opts)}`,
    })
  }
  return buildEmailMime({ from: `Ryan LaRocca <${from}>`, to, subject, body, extraHeaders: headers })
}

export function b64url(s) {
  return Buffer.from(s).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

/** Send one message as `from`. Returns Gmail's {id, threadId}. */
export async function sendCampaignMessage(gmail, args) {
  const raw = b64url(buildCampaignMime(args))
  const res = await gmail.users.messages.send({ userId: "me", requestBody: { raw } })
  return res.data
}
