// Deal tracker — the watcher pass (briefs/BRIEF_deal-tracker-build_2026-11-30.md, Task 3).
// Runs inside the inbox agent's pass on the mini (and standalone via run.mjs).
//
//   1. read thread messages (texts + email at most every 14 min; business lines every pass)
//   2. apply them with the clock rules → your move / their move
//   3. morning batch (first pass ≥ 08:00 Pacific, once a day): unpause → auto-pause →
//      held reply cards → owed reminders → nudge cards, one header line first
//   4. reply cards right away for new "your move" deals, unless quiet hours (21:00–07:00)
//
// Every side effect goes through `deps` so tests inject fakes and --dry-run prints.
import { advanceNudge, applyMessages, batchDue, callHoldOk, isQuietHours, owedDue, pacificDate, unpausePatch } from "./clock.mjs"
import { alertSubjectRow, batchHeader, buttonsFor, nudgeCardText, owedCardText, replyCardText } from "./cards.mjs"
import { draftNudge } from "./draft.mjs"
import { ACTIVE_STATES, TEXT_CHANNELS, contactQuery, fetchTexts, last10, messageWithContact, normEmail, ourMailboxes, streetTag, textRowMatches, textRowToMessage, textsSince, threadToMessages, touchesToMessages } from "./sources.mjs"

export const CHECK_EVERY_MS = 14 * 60 * 1000
export const TEXT_FAILS_BEFORE_ALERT = 4
export const POST_GAP_MS = 400
export const INSTANT_REPLY_CARDS = false
export const TEXTS_OVERLAP_MS = 3 * 60 * 60 * 1000
export const SETTINGS_KEY = "deal_tracker"

/**
 * Wrap the real deps so every write and every Telegram post is printed instead
 * of done. Reads (deals, texts, Gmail, the draft call) still run.
 */
export function dryDeps(deps) {
  const print = deps.print || ((s) => console.log(s))
  let fakeId = 0
  return {
    ...deps,
    store: {
      ...deps.store,
      updateDeal: async (id, patch) => print(`[dry-run] UPDATE tracked_deals ${id} ${JSON.stringify(patch)}`),
      insertEvent: async (row) => print(`[dry-run] INSERT tracked_deal_events ${JSON.stringify(row)}`),
      rememberSubject: async (row) => print(`[dry-run] UPSERT telegram_alert_subjects ${JSON.stringify(row)}`),
      setSetting: async (patch) => print(`[dry-run] inbox_settings.${SETTINGS_KEY} ← ${JSON.stringify(patch)}`),
    },
    telegram: {
      send: async (text, { rows = [] } = {}) => {
        fakeId -= 1
        print(`---- DEAL CARD (dry run, would be message ${fakeId}) ----\n${text}${rows.length ? "\nbuttons: " + JSON.stringify(rows) : ""}`)
        return fakeId
      },
      clearButtons: async (id) => print(`[dry-run] clear buttons on Telegram message ${id}`),
    },
    ops: async (text) => print(`---- OPS ALERT (dry run) ----\n${text}`),
    sleep: async () => {},
  }
}

function makeCtx(deps, opts) {
  const now = deps.now ? deps.now() : new Date()
  return {
    deps,
    opts,
    now,
    nowIso: now.toISOString(),
    today: pacificDate(now),
    log: deps.log || (() => {}),
    warn: deps.warn || (() => {}),
    posted: 0,
    stats: { applied: 0, replyCards: 0, owed: 0, nudges: 0, autoPaused: 0, unpaused: 0, batch: false, textsChecked: false, textsError: null },
  }
}

async function update(ctx, deal, patch) {
  if (!patch || !Object.keys(patch).length) return
  const full = { ...patch, updated_at: ctx.nowIso }
  Object.assign(deal, full)
  await ctx.deps.store.updateDeal(deal.id, full)
}

async function event(ctx, deal, kind, detail = {}) {
  await ctx.deps.store.insertEvent({ deal_id: deal.id, kind, actor: "system", detail })
}

/** Post one card (400 ms after the previous post in this pass). Returns the message id or null. */
async function post(ctx, deal, kind, text) {
  const { telegram, store, sleep } = ctx.deps
  if (ctx.posted > 0 && sleep) await sleep(POST_GAP_MS)
  ctx.posted++
  const id = await telegram.send(text, { rows: kind === "header" ? [] : buttonsFor(kind, deal.id, deal.channel) })
  if (kind === "header" || id === null || id === undefined) return id ?? null
  // The old card for this deal loses its buttons: one live card per deal.
  if (deal.card_message_id && deal.card_message_id !== id) await safe(ctx, "clear old card", () => telegram.clearButtons(deal.card_message_id))
  const row = alertSubjectRow(id, deal, ctx.deps.inboxMailbox)
  if (row) await safe(ctx, "alert subject", () => store.rememberSubject(row))
  return id
}

async function safe(ctx, what, fn) {
  try {
    return await fn()
  } catch (e) {
    ctx.warn(`deal tracker: ${what} failed: ${e?.message || e}`)
    return null
  }
}

// ------------------------------------------------------------------ 1. read

async function readTexts(ctx, deals, settings) {
  const textDeals = deals.filter((d) => TEXT_CHANNELS.includes(d.channel))
  // A quiet deal's watch_through never moves, so on its own "oldest
  // watch_through" would make this request grow by a day every day. Never ask
  // further back than the last good read minus an overlap (the store lags the
  // phone by up to an hour); a deal added with an older watch_through is the
  // one case that reaches further, once.
  const oldest = textsSince(textDeals)
  const floor = settings.texts_ok_at && !textDeals.some((d) => Date.parse(d.created_at) > Date.parse(settings.texts_ok_at))
    ? new Date(Date.parse(settings.texts_ok_at) - TEXTS_OVERLAP_MS).toISOString()
    : null
  const since = oldest && floor && floor > oldest ? floor : oldest
  if (!textDeals.length || !since) return new Map()
  ctx.stats.textsChecked = true
  const res = await fetchTexts({ fetch: ctx.deps.fetch, since, limit: 2000 })
  const { store, ops } = ctx.deps
  if (!res.ok) {
    ctx.stats.textsError = res.error
    const fails = Number(settings.texts_failures || 0) + 1
    ctx.warn(`deal tracker: texts check failed (${fails} in a row): ${res.error}`)
    const patch = { texts_failures: fails }
    if (fails >= TEXT_FAILS_BEFORE_ALERT && !settings.texts_alerted) {
      await safe(ctx, "ops alert", () => ops(`⚠️ Deal tracker can't read your texts from The Pile — ${fails} checks in a row failed (last: ${res.error}). Deals on your cell won't move until it's back.`))
      patch.texts_alerted = true
    }
    await store.setSetting(patch)
    return new Map()
  }
  await store.setSetting({ texts_ok_at: ctx.nowIso, texts_failures: 0, texts_alerted: false })
  const byDeal = new Map()
  for (const d of textDeals) byDeal.set(d.id, res.rows.filter((r) => textRowMatches(r, d)).map(textRowToMessage))
  return byDeal
}

async function readEmail(ctx, deals) {
  const out = new Map()
  for (const d of deals.filter((x) => x.channel === "email" && x.gmail_thread_id)) {
    const mailbox = d.mailbox || ctx.deps.inboxMailbox
    const thread = await safe(ctx, `gmail thread ${d.gmail_thread_id} (${mailbox})`, () => ctx.deps.gmailThread(mailbox, d.gmail_thread_id))
    if (!thread) continue
    out.set(d.id, threadToMessages(thread, ourMailboxes(d, ctx.deps.inboxMailbox, ctx.deps.campaignConfig)))
  }
  await searchContactEmail(ctx, deals, out)
  return out
}

/** New emails with the deal's contact that aren't on the saved thread (new subject, forwarded, other mailbox). */
async function searchContactEmail(ctx, deals, out) {
  if (!ctx.deps.gmailSearch) return
  const live = deals.filter((d) => (d.contact_email || d.contact_name) && !["passed", "dead", "contract"].includes(d.state))
  // One agent, two deals: a search hit only counts for a deal when it names that deal's street.
  const key = (d) => (d.contact_email ? normEmail(d.contact_email) : String(d.contact_name).toLowerCase())
  const shared = new Map()
  for (const d of live) shared.set(key(d), (shared.get(key(d)) || 0) + 1)
  const floor = Date.parse(ctx.nowIso) - 14 * 86400000
  for (const d of live) {
    const since = new Date(Math.max(Date.parse(d.watch_through) || 0, floor)).toISOString()
    const mailbox = d.mailbox || ctx.deps.inboxMailbox
    const q = contactQuery(d, since)
    if (!q) continue
    const hits = await safe(ctx, `gmail search for ${d.id} (${mailbox})`, () => ctx.deps.gmailSearch(mailbox, q))
    if (!hits?.length) continue
    const ours = ourMailboxes(d, ctx.deps.inboxMailbox, ctx.deps.campaignConfig)
    const tag = shared.get(key(d)) > 1 ? streetTag(d) : null
    const keep = hits.filter((m) => messageWithContact(m, d, ours))
      .filter((m) => !tag || `${m.snippet || ""} ${(m.payload?.headers || []).find((x) => x.name === "Subject")?.value || ""}`.toLowerCase().includes(tag))
    if (!keep.length) continue
    const have = out.get(d.id) || []
    const seen = new Set(have.map((x) => x.id))
    const extra = threadToMessages({ messages: keep }, ours).filter((x) => !seen.has(x.id))
    if (extra.length) out.set(d.id, [...have, ...extra])
  }
}

async function readLines(ctx, deals) {
  const lineDeals = deals.filter((d) => d.channel === "line" && d.relationship_id)
  if (!lineDeals.length) return new Map()
  const since = new Date(Math.min(...lineDeals.map((d) => Date.parse(d.watch_through) || 0))).toISOString()
  const rows = await safe(ctx, "relationship_touches read", () => ctx.deps.store.lineTouches([...new Set(lineDeals.map((d) => d.relationship_id))], since))
  const out = new Map()
  if (!rows) return out
  for (const d of lineDeals) out.set(d.id, touchesToMessages(rows, d))
  return out
}

// ------------------------------------------------------------------ 2. apply

async function applyAll(ctx, deals, sources) {
  for (const d of deals) {
    const msgs = sources.flatMap((m) => m.get(d.id) || [])
    if (!msgs.length) continue
    const { patch, events } = applyMessages(d, msgs)
    if (!Object.keys(patch).length) continue
    await update(ctx, d, patch)
    for (const e of events) await event(ctx, d, e.kind, e.detail)
    ctx.stats.applied += events.length
  }
}

// ------------------------------------------------------------------ cards

async function postReplyCard(ctx, deal) {
  const id = await post(ctx, deal, "reply", replyCardText(deal))
  if (id === null && !ctx.opts.dry) return ctx.warn(`deal tracker: reply card for ${deal.id} not posted; will retry next pass`)
  await update(ctx, deal, { reply_card_at: ctx.nowIso, card_message_id: id, card_kind: "reply" })
  await event(ctx, deal, "reply_card", { message_id: id })
  ctx.stats.replyCards++
}

async function postOwedCard(ctx, deal) {
  const id = await post(ctx, deal, "owed", owedCardText(deal, ctx.today))
  if (id === null && !ctx.opts.dry) return ctx.warn(`deal tracker: owed card for ${deal.id} not posted`)
  await update(ctx, deal, { owed_reminded_on: ctx.today, card_message_id: id, card_kind: "owed" })
  await event(ctx, deal, "owed_card", { message_id: id })
  ctx.stats.owed++
}

async function postNudgeCard(ctx, deal, step, backFromPause) {
  const thread = await safe(ctx, `thread for ${deal.id}`, () => threadFor(ctx, deal))
  const draft = await draftNudge(deal, thread || [], { complete: ctx.deps.complete, last: step.last, today: ctx.today, warn: ctx.warn })
  const text = nudgeCardText({ ...deal, nudge_draft: draft.text }, { today: ctx.today, last: step.last, backFromPause, fallback: draft.fallback })
  const id = await post(ctx, deal, "nudge", text)
  if (id === null && !ctx.opts.dry) return ctx.warn(`deal tracker: nudge card for ${deal.id} not posted; stays due`)
  await update(ctx, deal, { ...step.patch, nudge_draft: draft.text, card_message_id: id, card_kind: "nudge" })
  await event(ctx, deal, "nudge_card", { message_id: id, day: step.day, stage: step.patch.nudge_stage, last: step.last, fallback: draft.fallback, back_from_pause: !!backFromPause })
  ctx.stats.nudges++
}

/** The thread's recent messages for the draft (60 days). Never throws. */
export async function threadFor(ctx, deal) {
  const since = new Date(ctx.now.getTime() - 60 * 86_400_000).toISOString()
  const { deps } = ctx
  if (deal.channel === "cell" || deal.channel === "cell_group") {
    const res = await fetchTexts({ fetch: deps.fetch, since, limit: 500, phone: deal.channel === "cell" ? last10(deal.contact_phone) : null })
    if (!res.ok) return []
    return res.rows.filter((r) => textRowMatches(r, deal)).map(textRowToMessage).sort((a, b) => (a.at < b.at ? -1 : 1))
  }
  if (deal.channel === "email" && deal.gmail_thread_id) {
    const t = await deps.gmailThread(deal.mailbox || deps.inboxMailbox, deal.gmail_thread_id)
    return threadToMessages(t, ourMailboxes(deal, deps.inboxMailbox, deps.campaignConfig))
  }
  if (deal.channel === "line" && deal.relationship_id) {
    const rows = await deps.store.lineTouches([deal.relationship_id], since)
    return touchesToMessages(rows, deal).sort((a, b) => (a.at < b.at ? -1 : 1))
  }
  return []
}

// ------------------------------------------------------------------ 3. morning batch

const byClock = (a, b) => (Date.parse(a.clock_at) || 0) - (Date.parse(b.clock_at) || 0)

async function morningBatch(ctx, deals) {
  const { today } = ctx
  ctx.stats.batch = true
  // Mark the day first: a crash halfway through must not post the batch twice.
  await ctx.deps.store.setSetting({ batch_on: today })

  // a. unpause
  const back = new Set()
  for (const d of deals.filter((x) => x.state === "paused" && x.paused_until && x.paused_until <= today)) {
    await update(ctx, d, unpausePatch(ctx.nowIso, today))
    await event(ctx, d, "unpause", { paused_until_was: d.paused_until ?? null })
    back.add(d.id)
    ctx.stats.unpaused++
  }

  // b. auto-pause + which nudges are due
  const nudges = []
  for (const d of deals.filter((x) => x.state === "their_move")) {
    const step = advanceNudge(d, today)
    if (!step) continue
    if (step.action === "auto_pause") {
      const oldCard = d.card_message_id
      await update(ctx, d, step.patch)
      await event(ctx, d, "auto_pause", { paused_until: step.patch.paused_until, after: "last nudge card unanswered" })
      if (oldCard) await safe(ctx, "clear auto-paused card", () => ctx.deps.telegram.clearButtons(oldCard))
      ctx.stats.autoPaused++
    } else nudges.push({ deal: d, step })
  }

  // c + d. you owe: held reply cards, then owed reminders
  const owed = deals.filter((x) => owedDue(x, today))
  const owe = owed.map((d) => ({ d, kind: "owed" })).sort((a, b) => byClock(a.d, b.d))
  nudges.sort((a, b) => byClock(a.deal, b.deal))

  const header = batchHeader({ owe: owe.length, nudges: nudges.length, paused: ctx.stats.autoPaused })
  if (header) await post(ctx, null, "header", header)
  for (const o of owe) await (o.kind === "reply" ? postReplyCard(ctx, o.d) : postOwedCard(ctx, o.d))
  for (const n of nudges) await postNudgeCard(ctx, n.deal, n.step, back.has(n.deal.id))
}

// ------------------------------------------------------------------ the pass

/**
 * One watcher pass. deps:
 *   store     { listDeals, updateDeal, insertEvent, lineTouches, rememberSubject, getSetting, setSetting }
 *   telegram  { send(text, {rows}) → message id | null, clearButtons(id) }
 *   ops(text) machine alert (never the Marketing bot)
 *   fetch, gmailThread(mailbox, threadId), complete(args), now(), sleep(ms), log, warn,
 *   inboxMailbox, campaignConfig
 * opts: { dry, batchNow, textsNow }
 */
export async function runDealTracker(rawDeps, opts = {}) {
  const deps = opts.dry ? dryDeps(rawDeps) : rawDeps
  const ctx = makeCtx(deps, opts)
  const settings = (await deps.store.getSetting()) || {}
  const deals = ((await deps.store.listDeals()) || []).filter((d) => ACTIVE_STATES.includes(d.state))

  const checkDue = opts.textsNow || !settings.checked_at || ctx.now.getTime() - Date.parse(settings.checked_at) >= CHECK_EVERY_MS
  const sources = []
  if (checkDue && deals.some((d) => TEXT_CHANNELS.includes(d.channel) || d.channel === "email")) {
    await deps.store.setSetting({ checked_at: ctx.nowIso })
    sources.push(await readTexts(ctx, deals, settings))
    sources.push(await readEmail(ctx, deals))
  }
  sources.push(await readLines(ctx, deals))
  await applyAll(ctx, deals, sources)

  if (opts.batchNow || batchDue(ctx.now, settings.batch_on)) await morningBatch(ctx, deals)

  // Instant "they replied" cards are OFF (Ryan 2026-11-30): the deal still
  // flips to your move on the page; Telegram hears about it only in the next
  // morning's batch if it is still unanswered. Set INSTANT_REPLY_CARDS to
  // bring them back.
  if (INSTANT_REPLY_CARDS && !isQuietHours(ctx.now)) {
    for (const d of deals.filter((x) => x.state === "your_move" && !x.reply_card_at && callHoldOk(x, ctx.today)).sort(byClock)) await postReplyCard(ctx, d)
  }
  ctx.log(`deal tracker: ${deals.length} active · ${ctx.stats.applied} new messages · ${ctx.stats.replyCards} reply cards · ${ctx.stats.owed} owed · ${ctx.stats.nudges} nudges · ${ctx.stats.autoPaused} auto-paused${ctx.stats.batch ? " · morning batch" : ""}${opts.dry ? " (dry run)" : ""}`)
  return ctx.stats
}
