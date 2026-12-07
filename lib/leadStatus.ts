import type { SupabaseClient } from "@supabase/supabase-js"
import {
  fetchClusterHistory,
  getLeadsClient,
  haltOutreachForCluster,
  isOutbound,
  type LeadStatus,
  type Temperature,
} from "@/lib/leads"
import { isAnonymousCaller } from "@/lib/anonymous"
import { completeText, extractJsonObject, hasLlmKey, SONNET } from "@/lib/llm"

// Automatic lead status (Ryan 2026-10-24). Ryan stopped keeping New / Active
// / Nurture current by hand — "busy work". The rules, agreed in chat:
//
//   → Active   the person is a LEAD: owns a property, wants to sell soon
//              enough to work now (~12 months), open to Ryan's kind of offer.
//              Also any milestone (appointment / offer / pending).
//   → Nurture  "not now" / "maybe next year" / retail-only and won't budge /
//              a polite no; OR quiet: Ryan reached out and got no reply for
//              30 days (quiet only ever moves Active → Nurture, never Dead).
//              Also a price gap (2026-11-14): Ryan gave his number, they
//              want far more and the talk ended there — Nurture even though
//              an offer was made. The judge brings them back to Follow Ups
//              six months later.
//   → Dead     sold the property / doesn't own it, or wrong person. Removal
//              requests already go Dead through the DNC path (unchanged).
//
// Guardrails: a status Ryan set by hand wins until something new happens on
// the cluster; DNC clusters and Pending / Closed deals are never touched;
// every move is logged in lead_status_events and summarised once a day on
// Telegram with an undo button (lib/leadStatusDigest).
//
// Status lives where the card reads it: the cluster's most recent INBOUND
// row (LeadsTab groupLeads → statusSource). Status does NOT touch drips:
// Ryan retired "Active pauses the drip" the same night (only Dead stops one,
// DRIP_STOP_STATUSES).
//
// LEAD_AUTO_STATUS=on applies moves. Anything else runs in shadow: the move
// is logged with applied=false and nothing changes — that is how the first
// cleanup list for Ryan was built before he switched it on.

export const QUIET_DAYS = 30

export type LeadStage = "lead" | "not_now" | "price_gap" | "sold" | "wrong_person" | "unclear"
export type AutoRule = "lead" | "not_now" | "price_gap" | "sold" | "wrong_person" | "quiet_30d"

export function autoStatusEnabled(): boolean {
  return (process.env.LEAD_AUTO_STATUS || "").trim().toLowerCase() === "on"
}

export interface ClusterRow {
  id: string
  created_at: string
  twilio_number: string | null
  caller_phone: string | null
  email: string | null
  gmail_thread_id?: string | null
  name?: string | null
  status: LeadStatus
  is_dnc?: boolean | null
  is_junk?: boolean | null
  status_set_by?: string | null
  status_set_at?: string | null
  became_lead_at?: string | null
  appointment_at?: string | null
  pending_at?: string | null
  deal_closed_at?: string | null
  offer_verbalized_at?: string | null
  temperature?: Temperature | null
  recommended_followup_date?: string | null
  lead_type?: string | null
}

const CLUSTER_COLS =
  "id, created_at, twilio_number, caller_phone, email, gmail_thread_id, name, status, is_dnc, is_junk, status_set_by, status_set_at, became_lead_at, appointment_at, pending_at, deal_closed_at, offer_verbalized_at, temperature, recommended_followup_date, lead_type"

// The card made from a scanned letter (lib/scanCard, lead_type 'scan') is
// neither the person talking nor Ryan reaching out: never a timestamp for
// the quiet rule or temperature cooling.
const talked = (rows: ClusterRow[]) => rows.filter((r) => r.lead_type !== "scan")

/** Every row of the person `row` belongs to — same keying as the card. */
export async function fetchClusterRows(sb: SupabaseClient, row: { id: string; caller_phone: string | null; email: string | null; gmail_thread_id?: string | null }): Promise<ClusterRow[]> {
  let q = sb.from("leads").select(CLUSTER_COLS)
  if (row.caller_phone && !isAnonymousCaller(row.caller_phone)) q = q.eq("caller_phone", row.caller_phone)
  else if (row.gmail_thread_id) q = q.eq("gmail_thread_id", row.gmail_thread_id)
  else if (row.email) q = q.ilike("email", row.email)
  else q = q.eq("id", row.id)
  const { data, error } = await q.order("created_at", { ascending: true }).limit(500)
  if (error) throw new Error(`cluster read failed: ${error.message}`)
  return (data ?? []) as ClusterRow[]
}

/** The row the card's status chip reads and the dropdown writes. */
export function statusAnchor(rows: ClusterRow[]): ClusterRow | null {
  if (rows.length === 0) return null
  const newestFirst = [...rows].sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
  return newestFirst.find((r) => !isOutbound(r)) ?? newestFirst[0]
}

export interface ClusterFacts {
  current: LeadStatus
  isDnc: boolean
  dealLocked: boolean          // pending or closed — Ryan's call only
  hasMilestone: boolean        // appointment / offer / pending
  ryanSetAt: number | null     // when Ryan last set the status by hand
  latestEventAt: number        // newest row of any direction
}

export function clusterFacts(rows: ClusterRow[], anchor: ClusterRow): ClusterFacts {
  return {
    current: anchor.status,
    isDnc: rows.some((r) => !!r.is_dnc),
    dealLocked: rows.some((r) => !!r.pending_at || !!r.deal_closed_at),
    hasMilestone: rows.some((r) => !!r.appointment_at || !!r.offer_verbalized_at || !!r.pending_at),
    ryanSetAt: anchor.status_set_by === "ryan" && anchor.status_set_at ? new Date(anchor.status_set_at).getTime() : null,
    latestEventAt: Math.max(...rows.map((r) => new Date(r.created_at).getTime())),
  }
}

/** Pure: given the AI's read of the person, where should the status go?
 *  null = leave it alone. */
export function decideStageMove(facts: ClusterFacts, stage: LeadStage): { to: LeadStatus; rule: AutoRule } | null {
  if (facts.isDnc || facts.dealLocked) return null
  // Ryan's hand-set status holds until something new happened after it.
  if (facts.ryanSetAt != null && facts.latestEventAt <= facts.ryanSetAt) return null
  const cur = facts.current
  // An offer on the card keeps a soft no Active — except the no that IS the
  // answer to that offer (price_gap; Anthony, 2026-11-14).
  const effective: LeadStage = facts.hasMilestone && stage !== "sold" && stage !== "wrong_person" && stage !== "price_gap" ? "lead" : stage
  switch (effective) {
    case "lead":
      return cur === "active" ? null : { to: "active", rule: "lead" }
    case "not_now":
    case "price_gap":
      return cur === "new" || cur === "contacted" || cur === "active" ? { to: "nurture", rule: effective } : null
    case "sold":
    case "wrong_person":
      return cur === "dead" ? null : { to: "dead", rule: effective }
    default:
      return null
  }
}

/** Pure: the 30-day quiet rule for an Active person. Clock starts at Ryan's
 *  first outreach after their last message (or at his hand-set, if later). */
// `personal` = Ryan's personal-cell texts with this person from The Pile
// (chat.db on the mini). Those never reach `leads`, so without them a seller
// Ryan texts from his own phone looked "quiet for 159 days" (Candace,
// 2026-10-24 — they had texted four days earlier).
export interface PersonalTexts { inbound: number[]; outbound: number[] }

export function decideQuietMove(rows: ClusterRow[], facts: ClusterFacts, now: number, personal?: PersonalTexts | null): { to: LeadStatus; rule: AutoRule; since: number } | null {
  if (facts.current !== "active" || facts.isDnc || facts.dealLocked) return null
  // A callback date still ahead = an agreed "call me in January", not a
  // seller who went quiet (a Cupertino seller, 2026-12-06: said "that
  // would be great" to a January call, moved to Nurture 30 days later). The
  // date decides; once it passes with nothing from them, the rule applies.
  if (rows.some((r) => r.recommended_followup_date && Date.parse(r.recommended_followup_date) > now)) return null
  const inbound = [...talked(rows).filter((r) => !isOutbound(r)).map((r) => new Date(r.created_at).getTime()), ...(personal?.inbound ?? [])]
  const lastInbound = inbound.length ? Math.max(...inbound) : 0
  const outbound = [...talked(rows).filter((r) => isOutbound(r)).map((r) => new Date(r.created_at).getTime()), ...(personal?.outbound ?? [])]
  const chases = outbound.filter((t) => t > lastInbound)
  if (chases.length === 0) return null // Ryan never reached out — Follow Ups owns it
  let since = Math.min(...chases)
  if (facts.ryanSetAt != null && facts.ryanSetAt > since) since = facts.ryanSetAt
  return now - since >= QUIET_DAYS * 86_400_000 ? { to: "nurture", rule: "quiet_30d", since } : null
}

const STAGE_PROMPT = (history: string, today: string) => `You are reading the full history between Ryan (LRG Homes, a cash home buyer who mails letters to homeowners) and one person who responded. Messages marked (ryan) are Ryan's side; (lead) are theirs. Calls are transcripts; texts and emails are as written.

TODAY IS ${today}.

Decide where this person stands RIGHT NOW, judged mostly by the latest exchanges:

- "lead": they own a property (the mailed one or another) and want to sell soon enough to work on now — roughly within 12 months — and they are open to Ryan's kind of offer (as-is cash, or willing to hear a number / talk numbers). Asking for an offer, inviting a call to discuss selling, or still going back and forth on price all count. A first message like "I own 123 Main and I'm interested in selling, call me" is a lead.
- "not_now": a real owner who isn't a seller for Ryan right now — "maybe in a few years", "not interested right now", "just curious what it's worth", wants full retail and won't budge, someone else decides, or they went cold after earlier interest and said so. A polite or rude "no" without asking to be removed is also not_now. Ryan passing counts too: if, after hearing about the property, Ryan tells them it isn't a fit for him (too nice / already updated, not what he buys, the numbers don't work for him) and doesn't keep talking price on it, the person is not_now even if they still wanted an offer.
- "price_gap": Ryan gave them his number (an offer or a price range) and they turned it down as far too low — they want much more, or point to an appraisal / retail value well above it — and the conversation ended there, with neither side still working on price ("sorry to bother you, thanks for your time"). Only when that is where things stand now: if they are still negotiating, countered with a number Ryan is considering, or came back afterwards wanting to talk, they are a "lead".
- "sold": they no longer own the property (sold it, lost it, transferred it) and mention nothing else they own.
- "wrong_person": not the owner and not connected to the property — a tenant, wrong number, someone who got the letter by mistake. An agent or relative ACTING FOR the owner is not wrong_person; judge the owner's intent instead.
- "unclear": not enough to tell (a hang-up, a one-word message, only Ryan's side, a voicemail greeting).

Be conservative with "sold" and "wrong_person" — when in doubt use "unclear" or "not_now".

Respond with ONLY a JSON object: {"stage": "lead" | "not_now" | "price_gap" | "sold" | "wrong_person" | "unclear", "reason": "one short sentence quoting or paraphrasing what they said"}

HISTORY (oldest → newest):
"""
${history}
"""`

/** The model reads the whole cluster and returns the person's stage. Sonnet
 *  with thinking since 2026-11-07 (API cost audit): a five-way sort, run on
 *  every new call and by the nightly sweep. */
export async function judgeLeadStage(history: string): Promise<{ stage: LeadStage; reason: string } | null> {
  if (!hasLlmKey() || !history.trim()) return null
  const today = new Date().toISOString().slice(0, 10)
  const out = await completeText({ model: SONNET, prompt: STAGE_PROMPT(history, today), maxTokens: 8192, tag: "[lead-stage]" })
  if (!out.text || out.truncated) return null
  const parsed = JSON.parse(extractJsonObject(out.text)) as { stage?: unknown; reason?: unknown }
  const stages: LeadStage[] = ["lead", "not_now", "price_gap", "sold", "wrong_person", "unclear"]
  const stage = stages.includes(parsed.stage as LeadStage) ? (parsed.stage as LeadStage) : "unclear"
  const reason = typeof parsed.reason === "string" ? parsed.reason.trim().slice(0, 300) : ""
  return { stage, reason }
}

/** Write a status change the way the card does + log it. `applied=false`
 *  logs a shadow move without touching the lead. */
export async function applyStatusChange(
  sb: SupabaseClient,
  args: {
    rows: ClusterRow[]
    anchor: ClusterRow
    to: LeadStatus
    source: "ryan" | "auto" | "milestone" | "undo"
    rule?: AutoRule | null
    reason?: string | null
    applied?: boolean
  },
): Promise<string | null> {
  const applied = args.applied ?? true
  const from = args.anchor.status
  if (applied) {
    const now = new Date().toISOString()
    let write = sb
      .from("leads")
      .update({ status: args.to, status_set_by: args.source === "undo" ? "ryan" : args.source, status_set_at: now })
      .eq("id", args.anchor.id)
    // An automatic move never lands on a DNC'd row. The auto-status read can
    // predate an opt-out being marked a second earlier — Victoria Evans
    // 2026-11-19: DNC set Dead at :48.9, the judge (reading from before)
    // wrote Nurture over it at :49.5.
    if (args.source === "auto") write = write.eq("is_dnc", false)
    const { data: wrote, error } = await write.select("id")
    if (error) throw new Error(`status write failed: ${error.message}`)
    if (!wrote?.length) return null
    if (args.to === "active") await stampBecameLead(sb, args.rows)
    // An automatic move to Nurture / Dead also cools the card's chip: it reads
    // the newest row that has a temperature, which can be an older "hot" call
    // from before the no (Mary, 2026-11-11: Ryan passed on the house and the
    // card still said Hot). Undo restores the status, not the temperature.
    // Nurture is left to the judge (scripts/judge.js), which rates hot / warm /
    // cold from the whole thread — "call me in four months" is a Warm nurture,
    // and cooling it here would undo that the next morning.
    if (args.source === "auto" && args.to === "dead") {
      const { error: tErr } = await sb.from("leads").update({ temperature: "cold" }).eq("id", args.anchor.id)
      if (tErr) console.error("[lead-status] temperature write failed:", tErr.message)
    }
    if (args.to === "dead") {
      await haltOutreachForCluster(sb, { id: args.anchor.id, caller_phone: args.anchor.caller_phone, email: args.anchor.email, status: "dead" })
    }
  }
  const { data, error: evErr } = await sb
    .from("lead_status_events")
    .insert({ lead_id: args.anchor.id, from_status: from, to_status: args.to, source: args.source, rule: args.rule ?? null, reason: args.reason ?? null, applied })
    .select("id")
    .single()
  if (evErr) console.error("[lead-status] event log failed:", evErr.message)
  return (data?.id as string | undefined) ?? null
}

/** became_lead_at is "ever a lead": set once, cluster-wide, never cleared. */
export async function stampBecameLead(sb: SupabaseClient, rows: ClusterRow[]): Promise<void> {
  if (rows.some((r) => r.became_lead_at)) {
    const first = rows.map((r) => r.became_lead_at).filter((v): v is string => !!v).sort()[0]
    const missing = rows.filter((r) => !r.became_lead_at).map((r) => r.id)
    if (missing.length) await sb.from("leads").update({ became_lead_at: first }).in("id", missing)
    return
  }
  const { error } = await sb.from("leads").update({ became_lead_at: new Date().toISOString() }).in("id", rows.map((r) => r.id))
  if (error) console.error("[lead-status] became_lead_at write failed:", error.message)
}

/** Ryan changed the dropdown (PATCH /api/leads): log it and make it stick. */
export async function recordManualStatus(sb: SupabaseClient, leadId: string, from: LeadStatus | null, to: LeadStatus): Promise<void> {
  const now = new Date().toISOString()
  await sb.from("leads").update({ status_set_by: "ryan", status_set_at: now }).eq("id", leadId)
  await sb.from("lead_status_events").insert({ lead_id: leadId, from_status: from, to_status: to, source: "ryan" })
  const { data: row } = await sb.from("leads").select("id, caller_phone, email, gmail_thread_id").eq("id", leadId).maybeSingle()
  if (!row) return
  const rows = await fetchClusterRows(sb, row)
  // The card can edit a row that isn't the person's status row (Follow Ups
  // sends its representative row). The rules read the anchor, so Ryan's
  // choice has to land there too — a Palo Alto seller 2026-11-11: marked Dead on
  // the card, the anchor stayed Active, the quiet sweep moved her to Nurture.
  const anchor = statusAnchor(rows)
  if (anchor && anchor.id !== leadId) {
    const { error } = await sb.from("leads").update({ status: to, status_set_by: "ryan", status_set_at: now }).eq("id", anchor.id)
    if (error) console.error("[lead-status] anchor mirror failed:", error.message)
  }
  if (to === "active") await stampBecameLead(sb, rows)
}

/** After any new call / text / email on a person: read the history and move
 *  the status if the rules say so. Best-effort — never throws. */
export async function runAutoStatusForLead(leadId: string): Promise<{ moved: boolean; to?: LeadStatus; rule?: AutoRule; reason?: string; applied?: boolean } | null> {
  try {
    const sb = getLeadsClient()
    const { data: row } = await sb.from("leads").select("id, caller_phone, email, gmail_thread_id").eq("id", leadId).maybeSingle()
    if (!row) return null
    const rows = await fetchClusterRows(sb, row)
    const anchor = statusAnchor(rows)
    if (!anchor) return null
    if (rows.every((r) => r.is_junk)) return null
    const facts = clusterFacts(rows, anchor)
    if (facts.isDnc || facts.dealLocked) return { moved: false }
    if (facts.ryanSetAt != null && facts.latestEventAt <= facts.ryanSetAt) return { moved: false }

    const history = await fetchClusterHistory(sb, { callerPhone: row.caller_phone && !isAnonymousCaller(row.caller_phone) ? row.caller_phone : null, email: row.email })
    // Anonymous / thread-only clusters: fall back to the row's own text.
    const text = history ?? (await sb.from("leads").select("message").eq("id", leadId).maybeSingle()).data?.message ?? ""
    const judged = await judgeLeadStage(String(text))
    if (!judged) return { moved: false }
    const move = decideStageMove(facts, judged.stage)
    if (!move) return { moved: false }
    const applied = autoStatusEnabled()
    await applyStatusChange(sb, { rows, anchor, to: move.to, source: "auto", rule: move.rule, reason: judged.reason, applied })
    console.log(`[lead-status] ${anchor.id} ${anchor.status} → ${move.to} (${move.rule}${applied ? "" : ", shadow"}): ${judged.reason}`)
    return { moved: applied, to: move.to, rule: move.rule, reason: judged.reason, applied }
  } catch (e) {
    console.error(`[lead-status] auto status failed for ${leadId}:`, e instanceof Error ? e.message : String(e))
    return null
  }
}

/** Daily: every Active person who went quiet for 30 days after Ryan reached
 *  out → Nurture. No AI. Returns the moves (applied or shadow). */
export async function runQuietSweep(
  sb: SupabaseClient,
  // personalByPhone: last-10-digit phone → that person's personal-cell texts
  // (from The Pile, sent by the mini's daily script). Missing = unknown.
  opts: { now?: number; apply?: boolean; personalByPhone?: Record<string, PersonalTexts> } = {},
): Promise<{ leadId: string; name: string | null; days: number }[]> {
  const now = opts.now ?? Date.now()
  const apply = opts.apply ?? autoStatusEnabled()
  const actives: { id: string; caller_phone: string | null; email: string | null; gmail_thread_id: string | null }[] = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb
      .from("leads")
      .select("id, caller_phone, email, gmail_thread_id")
      .eq("status", "active")
      .order("id", { ascending: true })
      .range(from, from + 999)
    if (error) throw new Error(error.message)
    actives.push(...(data ?? []))
    if (!data || data.length < 1000) break
  }
  const seen = new Set<string>()
  const moves: { leadId: string; name: string | null; days: number }[] = []
  for (const a of actives) {
    const rows = await fetchClusterRows(sb, a)
    const anchor = statusAnchor(rows)
    if (!anchor || seen.has(anchor.id)) continue
    seen.add(anchor.id)
    if (anchor.status !== "active") continue
    const facts = clusterFacts(rows, anchor)
    const p10 = (anchor.caller_phone || "").replace(/\D/g, "").slice(-10)
    const quiet = decideQuietMove(rows, facts, now, p10 ? opts.personalByPhone?.[p10] : null)
    if (!quiet) continue
    const days = Math.floor((now - quiet.since) / 86_400_000)
    const name = rows.map((r) => r.name).reverse().find((n) => n && n.trim()) ?? null
    await applyStatusChange(sb, { rows, anchor, to: "nurture", source: "auto", rule: "quiet_30d", reason: `No reply for ${days} days after Ryan reached out`, applied: apply })
    moves.push({ leadId: anchor.id, name, days })
  }
  return moves
}

/** Undo button on the daily summary: put the status back and make it stick. */
export async function undoStatusEvent(sb: SupabaseClient, eventId: string): Promise<{ ok: boolean; label?: string; error?: string }> {
  const { data: ev } = await sb.from("lead_status_events").select("id, lead_id, from_status, to_status, applied, undone_at").eq("id", eventId).maybeSingle()
  if (!ev) return { ok: false, error: "move not found" }
  if (ev.undone_at) return { ok: false, error: "already undone" }
  if (!ev.applied || !ev.from_status) return { ok: false, error: "nothing to undo" }
  const { data: row } = await sb.from("leads").select("id, caller_phone, email, gmail_thread_id, status, name").eq("id", ev.lead_id).maybeSingle()
  if (!row) return { ok: false, error: "lead not found" }
  const rows = await fetchClusterRows(sb, row)
  const anchor = rows.find((r) => r.id === ev.lead_id) ?? statusAnchor(rows)
  if (!anchor) return { ok: false, error: "lead not found" }
  await applyStatusChange(sb, { rows, anchor, to: ev.from_status as LeadStatus, source: "undo", reason: `undo of ${ev.to_status}` })
  await sb.from("lead_status_events").update({ undone_at: new Date().toISOString() }).eq("id", eventId)
  const name = rows.map((r) => r.name).reverse().find((n) => n && n.trim()) ?? row.caller_phone ?? row.email ?? "lead"
  return { ok: true, label: `${name} back to ${ev.from_status}` }
}

// ─── Cooling (Ryan 2026-11-11) ──────────────────────────────────────────────
// Hot / warm is the AI's read of what they said at the time, and nothing
// re-rated a person who then went silent: a test voicemail from May still
// said Warm in November, and 25 cards sat Warm / Hot after 2½–6½ months of
// nothing. Silence = nothing FROM them (call, text, email, voicemail, a text
// to Ryan's personal cell); Ryan's calls and the auto texts don't count.
//   Hot  → Warm after 30 days of silence
//   Warm → Cold after 60 days (Hot goes straight to Cold at 60)
// The moment they reach out, the new row is rated fresh and the chip reads it.
// Kept as rated: someone who named when to call ("call me in January" —
// judge state call_on), an appointment, a deal under contract / closed.
// scripts/judge.js applies the same cap so a re-judge can't warm them back up.

export const COOL_HOT_DAYS = 30
export const COOL_WARM_DAYS = 60
const KEEP_RATING_STATES = new Set(["call_on", "appointment", "under_contract", "closed"])

/** Pure: the chip after `silentDays` with nothing from them. */
export function cooledTemperature(t: Temperature, silentDays: number): Temperature {
  if (t !== "cold" && silentDays >= COOL_WARM_DAYS) return "cold"
  if (t === "hot" && silentDays >= COOL_HOT_DAYS) return "warm"
  return t
}

/** Pure: should this person's chip cool? `verdictState` = their lead_verdicts
 *  state, if any. null = leave it. */
export function decideCooling(
  rows: ClusterRow[],
  now: number,
  personal?: PersonalTexts | null,
  verdictState?: string | null,
): { rowId: string; from: Temperature; to: Temperature; silentDays: number } | null {
  if (rows.length === 0) return null
  if (verdictState && KEEP_RATING_STATES.has(verdictState)) return null
  if (rows.some((r) => r.is_dnc || r.is_junk || r.pending_at || r.deal_closed_at)) return null
  if (rows.some((r) => r.appointment_at && Date.parse(r.appointment_at) > now)) return null
  if (statusAnchor(rows)?.status === "dead") return null
  const newestFirst = [...rows].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
  const chip = newestFirst.find((r) => r.temperature) // the row the card's chip reads
  if (!chip || (chip.temperature !== "hot" && chip.temperature !== "warm")) return null
  const heard = [...talked(rows).filter((r) => !isOutbound(r)).map((r) => Date.parse(r.created_at)), ...(personal?.inbound ?? [])]
  const since = heard.length ? Math.max(...heard) : Date.parse(newestFirst[newestFirst.length - 1].created_at)
  const silentDays = Math.floor((now - since) / 86_400_000)
  const to = cooledTemperature(chip.temperature, silentDays)
  return to === chip.temperature ? null : { rowId: chip.id, from: chip.temperature, to, silentDays }
}

/** Daily (with the quiet sweep): cool every Hot / Warm person who went
 *  silent. A phone whose personal-cell texts weren't sent is skipped — they
 *  may have texted Ryan's own phone (Candace, 2026-10-24). */
export async function runTemperatureCooling(
  sb: SupabaseClient,
  opts: { now?: number; apply?: boolean; personalByPhone?: Record<string, PersonalTexts> } = {},
): Promise<{ leadId: string; name: string | null; from: Temperature; to: Temperature; days: number }[]> {
  const now = opts.now ?? Date.now()
  const apply = opts.apply ?? autoStatusEnabled()
  const rated: { id: string; caller_phone: string | null; email: string | null; gmail_thread_id: string | null }[] = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb
      .from("leads")
      .select("id, caller_phone, email, gmail_thread_id")
      .in("temperature", ["hot", "warm"])
      .order("id", { ascending: true })
      .range(from, from + 999)
    if (error) throw new Error(error.message)
    rated.push(...(data ?? []))
    if (!data || data.length < 1000) break
  }
  const phones = Array.from(new Set(rated.map((r) => r.caller_phone).filter((p): p is string => !!p && !isAnonymousCaller(p))))
  const verdicts = new Map<string, string>()
  for (let i = 0; i < phones.length; i += 200) {
    const { data, error } = await sb.from("lead_verdicts").select("phone, state").in("phone", phones.slice(i, i + 200))
    if (error) throw new Error(`verdicts: ${error.message}`)
    for (const v of data ?? []) verdicts.set(v.phone as string, v.state as string)
  }
  const seen = new Set<string>()
  const cooled: { leadId: string; name: string | null; from: Temperature; to: Temperature; days: number }[] = []
  for (const r of rated) {
    const rows = await fetchClusterRows(sb, r)
    const key = rows.map((x) => x.id).sort().join(",")
    if (seen.has(key)) continue
    seen.add(key)
    const phone = r.caller_phone && !isAnonymousCaller(r.caller_phone) ? r.caller_phone : null
    const p10 = phone ? phone.replace(/\D/g, "").slice(-10) : ""
    const personal = p10 ? opts.personalByPhone?.[p10] : null
    if (p10 && !personal) continue
    const move = decideCooling(rows, now, personal, phone ? verdicts.get(phone) : null)
    if (!move) continue
    if (apply) {
      const { error } = await sb.from("leads").update({ temperature: move.to }).eq("id", move.rowId)
      if (error) throw new Error(`temperature write failed: ${error.message}`)
    }
    const name = rows.map((x) => x.name).reverse().find((n) => n && n.trim()) ?? null
    cooled.push({ leadId: move.rowId, name, from: move.from, to: move.to, days: move.silentDays })
  }
  return cooled
}
