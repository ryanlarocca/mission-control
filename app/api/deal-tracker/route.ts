import { NextResponse } from "next/server"
import { getLeadsClient } from "@/lib/leads"
import { buttonsFor, type TrackedDeal } from "@/lib/dealTracker"
import { DEAL_ACTIONS, applyDealAction, createDeal, editDeal, isUuid, listDeals, type DealAction } from "@/lib/dealTrackerDb"
import { sendNudge, supabaseSendStore } from "@/lib/dealTrackerSend"

// Deal tracker (briefs/BRIEF_deal-tracker-build_2026-11-30.md): the Deals
// section at the top of the Relationships tab. Dashboard-authenticated by
// middleware (not a public path).
//   GET  → { yourMove, theirMove, paused, recentClosed }  (closed = last 14 days)
//   POST { action: "create", …fields }            → { ok, deal, passedBefore, warnings }
//        { action: "update", id, …fields }        → { ok, deal }
//        { action: "pause"|"pass"|"call"|"dead"|"contract"|"reopen", id, reason? } → { ok, deal }
//        { action: "send", id }                   → { ok, service } (same path as ✅ Send nudge)
export const dynamic = "force-dynamic"
// A send waits on the Mac mini (iMessage → SMS fallback, up to ~35 s).
export const maxDuration = 60

export async function GET() {
  try {
    const out = await listDeals(getLeadsClient())
    return NextResponse.json(out)
  } catch (err) {
    console.error("deal-tracker GET error:", err)
    return NextResponse.json({ error: err instanceof Error ? err.message : "Failed to load deals" }, { status: 500 })
  }
}

/** A dashboard action closed or changed the deal: take the stale buttons off its latest Telegram card. Best-effort. */
async function syncCardButtons(deal: TrackedDeal): Promise<void> {
  const token = process.env.CAMPAIGN_BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN
  const chatId = process.env.TELEGRAM_CHAT_ID
  if (!token || !chatId || deal.card_message_id == null) return
  const open = deal.state === "their_move" || deal.state === "your_move"
  const holding = !!deal.call_hold_until
  const keyboard = open && holding && deal.card_kind ? buttonsFor(deal.card_kind, deal.id, { withoutCall: true }) : []
  if (open && !holding) return
  try {
    await fetch(`https://api.telegram.org/bot${token}/editMessageReplyMarkup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, message_id: deal.card_message_id, reply_markup: { inline_keyboard: keyboard } }),
    })
  } catch (e) {
    console.error("[deal-tracker] card button sync failed:", e instanceof Error ? e.message : String(e))
  }
}

export async function POST(request: Request) {
  let body: Record<string, unknown>
  try {
    body = (await request.json()) as Record<string, unknown>
    if (!body || typeof body !== "object") throw new Error("not an object")
  } catch {
    return NextResponse.json({ error: "JSON body required" }, { status: 400 })
  }
  const action = body.action
  try {
    const sb = getLeadsClient()

    if (action === "create") {
      const out = await createDeal(sb, body, "ryan")
      if (!out.ok) return NextResponse.json({ ok: false, error: out.error, passedBefore: out.passedBefore }, { status: out.status })
      return NextResponse.json({ ok: true, deal: out.deal, passedBefore: out.passedBefore, warnings: out.warnings })
    }

    if (!isUuid(body.id)) return NextResponse.json({ error: "id required" }, { status: 400 })
    const id = (body.id as string).toLowerCase()

    if (action === "update") {
      const fields = { ...body }
      delete fields.action
      delete fields.id
      const out = await editDeal(sb, id, fields, "ryan")
      if (!out.ok) return NextResponse.json({ ok: false, error: out.error }, { status: out.status })
      return NextResponse.json({ ok: true, deal: out.deal })
    }

    if (action === "send") {
      const out = await sendNudge(id, { store: supabaseSendStore(sb), actor: "ryan" })
      if (!out.ok) return NextResponse.json({ ok: false, error: out.error }, { status: 502 })
      return NextResponse.json({ ok: true, service: out.service })
    }

    if (typeof action === "string" && (DEAL_ACTIONS as readonly string[]).includes(action)) {
      const reason = typeof body.reason === "string" ? body.reason.slice(0, 500) : null
      const out = await applyDealAction(sb, id, action as DealAction, "ryan", new Date(), { reason })
      if (!out.ok || !out.deal) return NextResponse.json({ ok: false, error: out.error }, { status: out.status })
      await syncCardButtons(out.deal)
      return NextResponse.json({ ok: true, deal: out.deal })
    }

    return NextResponse.json({ error: `unknown action: ${String(action)}` }, { status: 400 })
  } catch (err) {
    console.error("deal-tracker POST error:", err)
    return NextResponse.json({ ok: false, error: err instanceof Error ? err.message : "Failed" }, { status: 500 })
  }
}
