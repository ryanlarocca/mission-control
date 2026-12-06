import { NextResponse } from "next/server"
import type { NextRequest } from "next/server"
import { verifySessionToken } from "@/lib/session"

const SESSION_COOKIE = "mc_session"
// Only Twilio's webhook callbacks are public. Everything else under
// /api/leads (CRUD, recording-proxy) stays auth-gated.
const PUBLIC_PATHS = [
  "/login",
  "/api/auth",
  "/api/leads/voice",
  "/api/leads/sms",
  // Reply Planner: intake webhooks ask this route to post the plan + draft
  // to Telegram; it checks a shared secret header instead of the cookie.
  "/api/reply/telegram-draft",
  // The drip engine (Mac mini) asks this route to write a queued touch with
  // the Opus writer; same shared-secret header as telegram-draft.
  "/api/reply/drip-draft",
  // The inbox agent (Mac mini) posts ryan@ email with Relationships contacts
  // so their cards learn about it; same shared-secret header as drip-draft.
  "/api/crms/email-sync",
  // The campaign engine (Mac mini) sends due warm texts through this route;
  // same shared-secret header as drip-draft. /api/crms/warm-texts itself
  // (the Text round screen) stays behind the session cookie.
  "/api/crms/warm-texts/tick",
  // …and ryan@ email with leads, so the lead card learns about it (2026-11-17);
  // same shared-secret header.
  "/api/leads/email-sync",
  // The e-sign service (Mac mini) reports sent / signed purchase agreements
  // (lib/deals); same shared-secret header.
  "/api/leads/contract",
  // Twilio fetches these for outbound call relay (initiated from /api/leads/call,
  // which itself stays auth-gated).
  "/api/leads/call/bridge",
  "/api/leads/call/recording",
  "/api/leads/call/status",
  // Same relay for calls placed from the Relationships card (/api/crms/call
  // stays auth-gated).
  "/api/crms/call/bridge",
  "/api/crms/call/recording",
  "/api/crms/call/status",
  // Office-line inbound calls that resolve to a Relationships contact: the
  // <Dial action> (answered → stamp; else voicemail greeting + record).
  "/api/crms/call/inbound",
  // Twilio StatusCallback for Card # texts from /api/crms/send (which stays
  // auth-gated): alerts Telegram on failed/undelivered, nothing else.
  "/api/crms/sms-status",
  // Supabase pg_cron polls this every minute (no cookie): reads the Mac mini's
  // heartbeat row and alerts Telegram once per state change, nothing else.
  "/api/mini/watch",
  // Google Cloud Pub/Sub pushes Gmail-watch notifications here without
  // a session cookie. Auth on this path is enforced by Pub/Sub itself
  // (subscription origin) — see scripts/setup-gmail-watch.js.
  "/api/leads/email",
  // Telegram delivers bot updates (lead-alert replies) here with no session
  // cookie. Auth on this path is the X-Telegram-Bot-Api-Secret-Token header,
  // verified inside the route against TELEGRAM_WEBHOOK_SECRET.
  "/api/telegram/webhook",
  // Agents-line Twilio webhooks (email-campaign brief 2026-07-17): inbound
  // call relay + dial-status/voicemail callbacks (trailing-slash rule covers
  // /voice/status + /voice/recording) and inbound SMS.
  "/api/campaign/voice",
  "/api/campaign/sms",
  // Campaign-bot webhook (auth = secret token verified inside the route).
  "/api/campaign/telegram",
  // lrghomes.com contact form → Mission Control (auth = x-website-secret
  // header checked against WEBSITE_FORM_SECRET inside the route).
  "/api/leads/website-form",
  // Letter QR page (lrghomes.com/q/<code>) — same x-website-secret check inside each route. Not /api/scan/summary or /list (logged-in only).
  // /api/scan/sweep: called by Supabase pg_cron like /api/mini/watch (no input, idempotent).
  "/api/scan/page", "/api/scan/event", "/api/scan/photo", "/api/scan/sweep",
  // GPT-Live phone test line: OpenAI's incoming-call webhook (auth = Standard
  // Webhooks signature verified inside the route).
  "/api/voice-test",
  // Playable voicemail-recording proxy (links in Telegram alerts; the only
  // input is a strictly-validated unguessable RecordingSid).
  "/api/campaign/vm",
  // Offer bot Mini App (briefs/OFFER_BOT.md): the page Telegram opens and
  // its API. Both authenticate with Telegram initData (HMAC, checked inside
  // the route against CAMPAIGN_BOT_TOKEN + TELEGRAM_CHAT_ID), not the cookie.
  "/offer",
  "/api/offer",
  // One-click unsubscribe (RFC 8058) — recipients + mail providers hit this
  // with no session; token is HMAC-signed per contact.
  "/api/campaign/unsub",
  // Mission Control connector for the Claude chat app (MVP 2026-11-29): auth =
  // long secret in the URL, checked inside the route; read-only.
  "/api/mcp",
  // Connector clients probe /.well-known/oauth-* first; they must get a plain
  // 404 ("no sign-in needed"), not a redirect to the login page.
  "/.well-known",
]

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl

  // Allow login page and webhook callbacks through. We match the path
  // exactly OR with a trailing-slash sub-path (e.g. /api/leads/voice plus
  // /api/leads/voice/recording). Plain `startsWith` would let
  // /api/leads/email-reply slip past as if it were /api/leads/email,
  // accidentally making an auth-required mail-sending endpoint public.
  const isPublic = PUBLIC_PATHS.some(p => pathname === p || pathname.startsWith(p + "/"))
  if (isPublic) {
    return NextResponse.next()
  }

  // Verify the signed session token. Pre-fix cookies (whose value was the
  // raw secret) and expired/forged tokens all fail here — see lib/session.ts.
  const session = request.cookies.get(SESSION_COOKIE)?.value
  const secret = process.env.MC_SESSION_SECRET
  const valid = await verifySessionToken(session, secret)

  if (!valid) {
    // An expired session on an API call must NOT be redirected. Next's
    // redirect is a 307, which preserves the method, so the browser re-issues
    // the POST against /login — a page, not a route handler — and gets back
    // "405 Method Not Allowed". Every fetch in the app then surfaces that as
    // its failure message: Ryan clicked Long-Term Nurture on 2026-09-03 and
    // was told "Long-term nurture failed: HTTP 405" when the real problem was
    // simply that he was logged out. Answer API callers with a 401 and a
    // message worth showing; keep the redirect for page navigations, where it
    // is the right behavior.
    if (pathname.startsWith("/api/")) {
      return NextResponse.json(
        { error: "Session expired — reload the page and sign in again." },
        { status: 401 }
      )
    }
    const loginUrl = new URL("/login", request.url)
    loginUrl.searchParams.set("from", pathname)
    return NextResponse.redirect(loginUrl)
  }

  return NextResponse.next()
}

export const config = {
  matcher: [
    // Protect all routes except static assets and public audio
    "/((?!_next/static|_next/image|favicon.ico|fonts|icons|voicemail-).*)",
  ],
}
