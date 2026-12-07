import { NextRequest, NextResponse } from "next/server"
import type { LeadListing } from "@/lib/listing"
import { getLeadsClient, clusterKeyOrId, isAnonymousCaller, fetchRelationshipContactKeys, isRelationshipContact } from "@/lib/leads"
import {
  resolveNextTouch,
  touchSortKey,
  isOwedReason,
  type NextTouch,
  type NextTouchInput,
  type QueuedDrip,
  type NextTouchChannel,
} from "@/lib/next-touch"
import { fetchHistoryPreviews, type ContactHistory } from "@/lib/lead-history"
import { pacificDate } from "@/lib/pacificDate"

// Merged Follow Ups worklist. One row per contact who has any scheduled
// touch — a follow-up call, a drip, or both — resolved through the shared
// lib/next-touch resolver so this list and the lead card's "Next touch"
// pill can never disagree.
//
// Returns:
//   rows        — contacts with something to do NOW (2026-11-05, Ryan: the
//                 list is only what's due — overdue, today, a draft ready to
//                 send — plus anyone who replied and hasn't heard back).
//                 Upcoming work stays on the lead card. Autopilot people
//                 (scripts/autopilot.js) never appear until they reply.
//   failed      — drip_queue rows the engine couldn't send (collapsed UI)
//   recentSent  — drips sent in the last 7 days (collapsed audit log)
//
// force-dynamic: this route reads no per-request input, so Next.js would
// otherwise infer it static and Vercel would edge-cache stale buckets.
export const dynamic = "force-dynamic"

const SENT_HISTORY_DAYS = 7
const FAILED_HISTORY_DAYS = 14

interface CandidateLead {
  id: string
  caller_phone: string | null
  email: string | null
  gmail_thread_id: string | null
  source: string | null
  source_type: string | null
  name: string | null
  status: string | null
  created_at: string
  property_address: string | null
  listing?: LeadListing | null
  temperature: string | null
  drip_campaign_type: string | null
  drip_touch_number: number | null
  last_drip_sent_at: string | null
  is_dnc: boolean | null
  is_junk: boolean | null
  is_bad_number?: boolean | null
  bad_number_reason?: string | null
  recommended_followup_date: string | null
  followup_reason: string | null
  lead_type: string | null
  twilio_number: string | null
  notes: string | null
  ai_summary: string | null
  became_lead_at?: string | null
  appointment_at?: string | null
  offer_verbalized_at?: string | null
  pending_at?: string | null
  deal_closed_at?: string | null
}

const LEAD_COLS =
  "id, caller_phone, email, gmail_thread_id, source, source_type, name, status, created_at, " +
  "property_address, temperature, drip_campaign_type, drip_touch_number, last_drip_sent_at, " +
  "is_dnc, is_junk, is_bad_number, bad_number_reason, recommended_followup_date, followup_reason, lead_type, twilio_number, notes, ai_summary, " +
  "became_lead_at, appointment_at, offer_verbalized_at, pending_at, deal_closed_at, listing"

interface ContactRow {
  clusterKey: string
  // Representative lead id + phone — the client opens the lead-card popup
  // from these (phone deeplink when present, id otherwise).
  leadId: string
  // Lead id carrying the drip campaign — Prepare / forecast-skip act on it.
  dripLeadId: string | null
  // Lead id carrying the follow-up date — call snooze / Done patch it.
  followupLeadId: string | null
  name: string | null
  phone: string | null
  email: string | null
  // Gmail thread id — the lead-card overlay keys email-thread contacts by
  // `thread:<id>` (matching groupLeads), so the worklist must surface it.
  gmailThreadId: string | null
  source: string | null
  propertyAddress: string | null
  // MLS listing status for the property (2026-10-30) — the worklist chips
  // it and sorts listed owners last.
  listing: LeadListing | null
  status: string
  temperature: "hot" | "warm" | "cold" | null
  // Ryan's notes — shown as guidance in the manual-compose popup AND now as
  // an inline-editable context line on the worklist card.
  notes: string | null
  // AI "where it stands" summary (prose paragraph from analyzeCallTranscript /
  // the on-expand summary route). Surfaced on the card so Ryan can see where
  // the relationship left off without expanding the full lead card.
  aiSummary: string | null
  // Id of an inbound email row in the cluster, if any — lets a manual email
  // thread the existing Gmail conversation instead of starting fresh.
  emailReplyLeadId: string | null
  // Furthest funnel stage the person reached (2026-10-24) — same chip as
  // the lead card: closed > pending > offer > appointment > lead.
  stage: "closed" | "pending" | "offer" | "appointment" | "lead" | null
  // Last few calls / voicemails / texts / emails, one line each (2026-10-26)
  // — the card's "Recent history". Full text is fetched on tap from
  // /api/follow-ups/history.
  history: ContactHistory
  // The number can't take texts (2026-11-16) — the card tags it, hides Text
  // and greys Autopilot. reason: 'landline' | 'unreachable' when an autopilot
  // text bounced (it took them off autopilot); null when flagged by hand.
  badNumber: { reason: string | null } | null
  primary: NextTouch
  secondary: NextTouch | null
  // They wrote / left a voicemail / missed-called in the last week and Ryan
  // hasn't reached out since — the card goes in the Replied section on top.
  replied: { at: string; kind: string; text: string | null } | null
}

interface DripCard {
  id: string
  lead_id: string
  touch_number: number
  channel: string
  message: string
  subject: string | null
  status: string
  created_at: string
  sent_at: string | null
  error: string | null
  name: string | null
  caller_phone: string | null
  email: string | null
}

function hoursAgo(h: number): string {
  return new Date(Date.now() - h * 3600_000).toISOString()
}

function resolveName(
  lead: CandidateLead | undefined,
  nameByPhone: Map<string, string>,
  nameByEmail: Map<string, string>
): string | null {
  if (!lead) return null
  if (lead.name && lead.name !== "Anonymous") return lead.name
  if (lead.caller_phone && nameByPhone.has(lead.caller_phone)) return nameByPhone.get(lead.caller_phone) ?? null
  if (lead.email && nameByEmail.has(lead.email)) return nameByEmail.get(lead.email) ?? null
  return null
}

const ISO_MAX = "9999-12-31"
const DAY_MS = 86_400_000

// Worklist order: soonest-first, but within the same day an "Owed:" follow-up
// (Ryan promised the seller a deliverable — see clampOwedFollowup) sorts
// ahead of everything else due that day. Day is floored from the same
// millisecond key the primary order uses, so the comparator stays a total
// order. The client re-sorts within its urgency buckets with the same rule.
function compareWorklist(a: NextTouch, b: NextTouch): number {
  const ka = touchSortKey(a)
  const kb = touchSortKey(b)
  const dayDiff = Math.floor(ka / DAY_MS) - Math.floor(kb / DAY_MS)
  if (dayDiff !== 0) return dayDiff
  const owed = Number(isOwedReason(b.reason)) - Number(isOwedReason(a.reason))
  if (owed !== 0) return owed
  return ka - kb
}

// Among the stamped leads in a cluster, pick the one whose drip forecast
// fires soonest — that's the touch the engine will act on next.
function pickDripLead(stamped: CandidateLead[]): CandidateLead | null {
  let best: { lead: CandidateLead; key: number } | null = null
  for (const l of stamped) {
    const r = resolveNextTouch({
      dripCampaignType: l.drip_campaign_type,
      dripTouchNumber: l.drip_touch_number,
      lastDripSentAt: l.last_drip_sent_at,
      createdAt: l.created_at,
      hasPhone: Boolean(l.caller_phone && !isAnonymousCaller(l.caller_phone)),
      status: l.status ?? "new",
      isDnc: l.is_dnc,
      isJunk: l.is_junk,
    })
    if (r.primary && r.primary.kind === "drip") {
      const k = touchSortKey(r.primary)
      if (!best || k < best.key) best = { lead: l, key: k }
    }
  }
  return best?.lead ?? null
}

type Sb = ReturnType<typeof getLeadsClient>

// Every phone / email with a dead, DNC or junk row anywhere — the worklist's
// "dead on any row = dead everywhere" rule (Ryan 2026-05-22). The candidate
// query only sees rows with a drip stamp or follow-up date, so a dead row
// without either (a seller who told Ryan on a call he'd sold a year ago) was
// invisible and the drip kept drafting.
async function fetchDeadKeys(sb: Sb): Promise<{ phones: Set<string>; emails: Set<string> }> {
  const phones = new Set<string>()
  const emails = new Set<string>()
  for (let from = 0; from < 20000; from += 1000) {
    const { data, error } = await sb
      .from("leads")
      .select("caller_phone, email")
      .or("status.eq.dead,is_dnc.eq.true,is_junk.eq.true")
      .order("id")
      .range(from, from + 999)
    if (error) throw new Error(`dead-key query failed: ${error.message}`)
    for (const r of (data ?? []) as { caller_phone: string | null; email: string | null }[]) {
      if (r.caller_phone && !isAnonymousCaller(r.caller_phone)) phones.add(r.caller_phone)
      if (r.email) emails.add(r.email.toLowerCase())
    }
    if (!data || data.length < 1000) break
  }
  return { phones, emails }
}

const REPLY_WINDOW_DAYS = 7
interface ReplyHit { at: string; kind: string; text: string | null }

// Newest unanswered reply per phone / email in the last week: an inbound
// text, voicemail, email or missed call with no manual outreach from Ryan
// after it (drip sends don't count as answering).
async function fetchUnansweredReplies(sb: Sb): Promise<Map<string, ReplyHit>> {
  const since = new Date(Date.now() - REPLY_WINDOW_DAYS * DAY_MS).toISOString()
  const { data, error } = await sb
    .from("leads")
    .select("caller_phone, email, created_at, lead_type, twilio_number, message, ai_summary")
    .gte("created_at", since)
    // Cards made from scanned letters (lib/scanCard) are neither a reply nor
    // Ryan answering — and a busy scan week must not push real replies past
    // the row cap.
    .or("lead_type.is.null,lead_type.neq.scan")
    .order("created_at", { ascending: true })
    .limit(1000)
  if (error) throw new Error(`reply query failed: ${error.message}`)
  const out = new Map<string, ReplyHit>()
  for (const r of (data ?? []) as { caller_phone: string | null; email: string | null; created_at: string; lead_type: string | null; twilio_number: string | null; message: string | null; ai_summary: string | null }[]) {
    const keys = [
      r.caller_phone && !isAnonymousCaller(r.caller_phone) ? `p:${r.caller_phone}` : null,
      r.email ? `e:${r.email.toLowerCase()}` : null,
    ].filter(Boolean) as string[]
    const t = r.lead_type ?? ""
    if (t.startsWith("drip_") || t.includes("form")) continue
    const inbound = !!r.twilio_number
    if (!inbound) {
      // Ryan reached out (call / text / email) — answered.
      for (const k of keys) out.delete(k)
      continue
    }
    // They called in and Ryan picked up — a live conversation answers any
    // earlier voicemail / text, same as Ryan calling out (2026-11-23: Johnny
    // left a blank voicemail, called again 3 min later and talked to Ryan,
    // and stayed pinned under Replied). Answered inbound rows read "📱 They
    // called your iPhone …" or carry a "Ryan:" turn in the transcript; a
    // voicemail left on a call row has neither.
    const msg = r.message ?? ""
    if (t === "call" && (msg.startsWith("📱") || /(^|\s)Ryan:/.test(msg))) {
      for (const k of keys) out.delete(k)
      continue
    }
    const missedCall = t === "call" && msg.startsWith("📵")
    if (!(t === "sms" || t === "voicemail" || t === "email" || missedCall)) continue
    const text = (r.message ?? r.ai_summary ?? "").replace(/\s+/g, " ").trim().slice(0, 240) || null
    const kind = missedCall ? "missed call" : t === "sms" ? "text" : t
    for (const k of keys) out.set(k, { at: r.created_at, kind, text })
  }
  // The judge owns the follow-up once it has read past the reply (Ryan
  // 2026-11-23: "the judge needs to read the transcript… and make a
  // decision"). A verdict whose through_at is at or after the reply —
  // the judge's own ruling, or a date Ryan set by hand (source=ryan) —
  // settles it; the card then shows only if that date is due. A reply
  // newer than the last ruling still pins until the judge reads it (~20 min).
  const phones = Array.from(out.keys()).filter((k) => k.startsWith("p:")).map((k) => k.slice(2))
  for (let i = 0; i < phones.length; i += 200) {
    const { data: verdicts, error: vErr } = await sb
      .from("lead_verdicts")
      .select("phone, through_at")
      .in("phone", phones.slice(i, i + 200))
    if (vErr) { console.error("[follow-ups:GET] verdict query failed:", vErr.message); break }
    for (const v of (verdicts ?? []) as { phone: string; through_at: string | null }[]) {
      const hit = out.get(`p:${v.phone}`)
      if (hit && v.through_at && Date.parse(v.through_at) >= Date.parse(hit.at)) out.delete(`p:${v.phone}`)
    }
  }
  // Email-only people have no judge; on autopilot, scripts/autopilot.js reads
  // their reply instead. "Not interested" keeps them on with autopilot_since
  // moved past the reply — that settles it the way a verdict does (a reply
  // that needs Ryan takes them OFF autopilot, so it still pins). Same for
  // a reply from before Ryan tapped Autopilot himself.
  const emails = Array.from(out.keys()).filter((k) => k.startsWith("e:")).map((k) => k.slice(2))
  if (emails.length) {
    const { data: ap, error: apErr } = await sb
      .from("leads")
      .select("email, autopilot_since")
      .eq("drip_campaign_type", "autopilot")
      .is("caller_phone", null)
      .in("email", emails.slice(0, 500))
    if (apErr) console.error("[follow-ups:GET] autopilot email query failed:", apErr.message)
    for (const r of (ap ?? []) as { email: string | null; autopilot_since: string | null }[]) {
      const k = `e:${String(r.email || "").toLowerCase()}`
      const hit = out.get(k)
      if (hit && r.autopilot_since && Date.parse(r.autopilot_since) >= Date.parse(hit.at)) out.delete(k)
    }
  }
  return out
}

export async function GET(_request: NextRequest) {
  try {
    const sb = getLeadsClient()
    const now = new Date()
    const todayPacific = pacificDate(now)
    const sentCutoff = hoursAgo(SENT_HISTORY_DAYS * 24)
    const failedCutoff = hoursAgo(FAILED_HISTORY_DAYS * 24)

    // 1. drip_queue rows: live (pending/approved) + recent sent + recent
    //    failed. Live rows feed the worklist; sent/failed feed collapsed
    //    sections.
    const { data: queueRows, error: qErr } = await sb
      .from("drip_queue")
      .select("*")
      .or(
        `status.eq.pending,status.eq.approved,` +
          `and(status.eq.sent,sent_at.gte.${sentCutoff}),` +
          `and(status.eq.failed,created_at.gte.${failedCutoff})`
      )
      .order("created_at", { ascending: false })
      .limit(500)
    if (qErr) {
      console.error("[follow-ups:GET] queue query failed:", qErr)
      return NextResponse.json({ error: qErr.message }, { status: 500 })
    }

    // 2. Every lead with a drip stamp OR a follow-up date — the worklist
    //    candidates. Plus any leads referenced by queue rows that fell
    //    outside that set (stamp cleared on dead/dnc but a row lingers).
    const { data: candRows, error: cErr } = await sb
      .from("leads")
      .select(LEAD_COLS)
      .or("drip_campaign_type.not.is.null,recommended_followup_date.not.is.null")
      .limit(3000)
    if (cErr) {
      console.error("[follow-ups:GET] candidates query failed:", cErr)
      return NextResponse.json({ error: cErr.message }, { status: 500 })
    }
    // Promoted contacts belong to the Relationships cadence, not this
    // worklist — drop them by phone/email match, not status (2026-09-09).
    const [relKeys, deadKeys, replies] = await Promise.all([
      fetchRelationshipContactKeys(sb),
      fetchDeadKeys(sb),
      fetchUnansweredReplies(sb),
    ])
    const isDeadContact = (l: { caller_phone: string | null; email: string | null }) =>
      (!!l.caller_phone && deadKeys.phones.has(l.caller_phone)) || (!!l.email && deadKeys.emails.has(l.email.toLowerCase()))
    const candidates = ((candRows ?? []) as unknown as CandidateLead[]).filter(
      (l) => !isRelationshipContact(relKeys, l) && !isDeadContact(l)
    )
    const candIds = new Set(candidates.map((l) => l.id))

    const queueLeadIds = Array.from(new Set((queueRows ?? []).map((r) => r.lead_id as string)))
    const missingIds = queueLeadIds.filter((id) => !candIds.has(id))
    if (missingIds.length > 0) {
      const { data: extras } = await sb.from("leads").select(LEAD_COLS).in("id", missingIds)
      for (const e of (extras ?? []) as unknown as CandidateLead[]) {
        // Same Relationships guard as the candidate set — a queued drip on a
        // promoted contact must not smuggle them back into the worklist.
        if (!isRelationshipContact(relKeys, e) && !isDeadContact(e)) candidates.push(e)
      }
    }

    // 3. Name fallback maps — a follow-up/drip row often has name=null while
    //    a sibling row on the same phone/email carries the real name.
    const candPhones = Array.from(new Set(candidates.map((l) => l.caller_phone).filter((p): p is string => !!p && !isAnonymousCaller(p))))
    const nameRows: { caller_phone: string | null; email: string | null; name: string | null }[] = []
    for (let i = 0; i < candPhones.length; i += 200) {
      const { data } = await sb
        .from("leads")
        .select("caller_phone, email, name")
        .not("name", "is", null)
        .in("caller_phone", candPhones.slice(i, i + 200))
        .limit(1000)
      nameRows.push(...((data ?? []) as typeof nameRows))
    }
    const nameByPhone = new Map<string, string>()
    const nameByEmail = new Map<string, string>()
    for (const r of (nameRows ?? []) as { caller_phone: string | null; email: string | null; name: string | null }[]) {
      if (r.name && r.name !== "Anonymous") {
        if (r.caller_phone && !nameByPhone.has(r.caller_phone)) nameByPhone.set(r.caller_phone, r.name)
        if (r.email && !nameByEmail.has(r.email)) nameByEmail.set(r.email, r.name)
      }
    }

    // 4. Cluster the candidate leads. One worklist row per contact.
    const leadById = new Map<string, CandidateLead>(candidates.map((l) => [l.id, l]))
    const clusters = new Map<string, CandidateLead[]>()
    for (const l of candidates) {
      const key = clusterKeyOrId({
        caller_phone: l.caller_phone,
        email: l.email,
        gmail_thread_id: l.gmail_thread_id,
        id: l.id,
      })
      if (!clusters.has(key)) clusters.set(key, [])
      clusters.get(key)!.push(l)
    }

    // Live (pending/approved) queue rows grouped by cluster — the resolver
    // prefers a real queued row over a forecast.
    const liveQueueByCluster = new Map<string, Record<string, unknown>[]>()
    // Clusters with a snoozed pending/approved drip row — their whole drip
    // side stays deferred (the queue row AND the cadence forecast) until the
    // snooze passes. Without this the forecast just re-surfaces the same
    // touch the moment the queue row is hidden, so Snooze looked broken.
    const snoozedDripClusters = new Set<string>()
    for (const row of (queueRows ?? []) as Record<string, unknown>[]) {
      const status = row.status as string
      if (status !== "pending" && status !== "approved") continue
      const lead = leadById.get(row.lead_id as string)
      if (!lead) continue
      // A pending/approved drip whose own lead row is dead / DNC / junk is a
      // stale artifact — the lead was killed after the engine queued the
      // touch (e.g. an AI analyzer set status=dead without running the halt
      // sweep). Never surface it as an actionable worklist row. The engine
      // already filters these on its hourly pass; this is the read-side
      // guard so an orphan can't pin a dead contact to the top of the queue.
      if (lead.is_dnc || lead.is_junk || (lead.status ?? "").toLowerCase() === "dead") continue
      const key = clusterKeyOrId({
        caller_phone: lead.caller_phone,
        email: lead.email,
        gmail_thread_id: lead.gmail_thread_id,
        id: lead.id,
      })
      const snoozedUntil = (row.snoozed_until as string | null) ?? null
      if (snoozedUntil && new Date(snoozedUntil).getTime() > now.getTime()) {
        snoozedDripClusters.add(key)
        continue
      }
      if (!liveQueueByCluster.has(key)) liveQueueByCluster.set(key, [])
      liveQueueByCluster.get(key)!.push(row)
    }

    // 5. Resolve each cluster to a worklist row.
    const rows: ContactRow[] = []
    clusters.forEach((leads, key) => {
      // Skip explicitly killed contacts — if ANY row in the cluster is dead /
      // DNC / junk, the whole contact is out of outreach. Earlier this only
      // checked `dead` on the most-recent row, which left a contact in the
      // queue when an older row was killed; Ryan's expectation (2026-05-22)
      // is that marking any single row dead/junk/DNC removes the whole 6-7
      // row cluster from all communication.
      if (leads.some((l) => l.is_dnc || l.is_junk || (l.status ?? "").toLowerCase() === "dead")) return
      // Autopilot people run themselves and stay off the list until they
      // reply — the reply hands them back with a follow-up date (2026-11-05).
      if (leads.some((l) => l.drip_campaign_type === "autopilot")) return
      const byRecent = [...leads].sort((a, b) => b.created_at.localeCompare(a.created_at))
      const rep = byRecent[0]

      // A snoozed drip defers the cluster's whole drip side — drop both the
      // queued row (already excluded above) and the cadence forecast.
      const dripSnoozed = snoozedDripClusters.has(key)
      const stamped = dripSnoozed ? [] : leads.filter((l) => l.drip_campaign_type)
      const dripLead = pickDripLead(stamped)

      // Oldest live queue row on the cluster — the one the engine queued
      // first and that is most overdue for a send.
      const liveQueue = (liveQueueByCluster.get(key) ?? []).sort((a, b) =>
        (a.created_at as string).localeCompare(b.created_at as string)
      )
      const qRow = liveQueue[0]
      // Staleness — mirrors the send route's check. If any non-drip lead row
      // on the cluster lands AFTER the queued drip was written, the draft
      // pre-dates that activity and the send route will auto-skip it. We
      // surface this as a `stale` flag so the UI badges the row before Ryan
      // clicks Send (rather than the click silently killing the drip).
      const qCreatedAt = qRow ? (qRow.created_at as string) : null
      const stale = qCreatedAt
        ? leads.some((l) =>
            l.created_at > qCreatedAt &&
            !!l.lead_type &&
            !l.lead_type.startsWith("drip_"),
          )
        : false
      const queuedDrip: QueuedDrip | null = qRow
        ? {
            id: qRow.id as string,
            touchNumber: qRow.touch_number as number,
            channel: qRow.channel as NextTouchChannel,
            campaignType: qRow.campaign_type as string,
            createdAt: qRow.created_at as string,
            message: (qRow.message as string | null) ?? null,
            subject: (qRow.subject as string | null) ?? null,
            stale,
          }
        : null

      // Soonest follow-up date across the cluster.
      const fuLead = leads
        .filter((l) => l.recommended_followup_date)
        .sort((a, b) =>
          (a.recommended_followup_date ?? ISO_MAX).localeCompare(b.recommended_followup_date ?? ISO_MAX)
        )[0]

      const hasPhone = leads.some((l) => l.caller_phone && !isAnonymousCaller(l.caller_phone))
      const hasEmail = leads.some((l) => !!l.email)
      const input: NextTouchInput = {
        dripCampaignType: dripLead?.drip_campaign_type,
        dripTouchNumber: dripLead?.drip_touch_number,
        lastDripSentAt: dripLead?.last_drip_sent_at,
        createdAt: dripLead?.created_at ?? rep.created_at,
        hasPhone,
        hasEmail,
        status: rep.status ?? "new",
        isDnc: rep.is_dnc,
        isJunk: rep.is_junk,
        recommendedFollowupDate: fuLead?.recommended_followup_date,
        followupReason: fuLead?.followup_reason,
        queuedDrip,
        now,
      }
      const summary = resolveNextTouch(input)
      if (!summary.primary) return

      const replyKeys = [
        leads.find((l) => l.caller_phone && !isAnonymousCaller(l.caller_phone))?.caller_phone,
        leads.find((l) => l.email)?.email?.toLowerCase(),
      ]
      const replied =
        (replyKeys[0] ? replies.get(`p:${replyKeys[0]}`) : undefined) ??
        (replyKeys[1] ? replies.get(`e:${replyKeys[1]}`) : undefined) ??
        null
      // Due now = a draft waiting, a call due today or earlier (Pacific day),
      // or a drip forecast due by the end of today.
      const p = summary.primary
      const dueNow = p.kind === "drip"
        ? p.isQueued || pacificDate(new Date(p.due)) <= todayPacific
        : p.due <= todayPacific
      if (!dueNow && !replied) return

      const phone =
        leads.find((l) => l.caller_phone && !isAnonymousCaller(l.caller_phone))?.caller_phone ?? null
      const email = leads.find((l) => l.email)?.email ?? null
      const property = leads.find((l) => l.property_address)?.property_address ?? null
      const temp = byRecent.find((l) => l.temperature)?.temperature ?? null
      // Newest inbound email row in the cluster → threads a manual reply.
      const emailReplyLead = byRecent.find((l) => l.lead_type === "email" && l.twilio_number)
      const badRow = leads.find((l) => l.is_bad_number && l.bad_number_reason) ?? leads.find((l) => l.is_bad_number)

      rows.push({
        clusterKey: key,
        leadId: rep.id,
        dripLeadId: qRow ? (qRow.lead_id as string) : (dripLead?.id ?? null),
        followupLeadId: fuLead?.id ?? null,
        name:
          resolveName(
            leads.find((l) => l.name && l.name !== "Anonymous") ?? rep,
            nameByPhone,
            nameByEmail
          ),
        phone,
        email,
        // Any row carrying a thread id — matches clusterKeyOrId, which keys
        // on gmail_thread_id regardless of lead_type. Restricting to
        // lead_type==="email" left thread-clustered contacts with a null
        // thread id, so the lead-card deeplink opened an empty card.
        gmailThreadId:
          leads.find((l) => l.gmail_thread_id)?.gmail_thread_id ?? null,
        source: leads.find((l) => l.source)?.source ?? null,
        propertyAddress: property,
        listing: byRecent.find((l) => l.listing && typeof l.listing === "object")?.listing ?? null,
        status: rep.status ?? "new",
        temperature: temp === "hot" || temp === "warm" || temp === "cold" ? temp : null,
        notes: byRecent.find((l) => l.notes && l.notes.trim())?.notes ?? null,
        // Newest non-empty AI summary across the cluster — same "freshest
        // wins" rule as notes/temperature.
        aiSummary: byRecent.find((l) => l.ai_summary && l.ai_summary.trim())?.ai_summary ?? null,
        emailReplyLeadId: emailReplyLead?.id ?? null,
        stage: leads.some((l) => l.deal_closed_at) ? "closed"
          : leads.some((l) => l.pending_at) ? "pending"
          : leads.some((l) => l.offer_verbalized_at) ? "offer"
          : leads.some((l) => l.appointment_at) ? "appointment"
          : leads.some((l) => l.became_lead_at) ? "lead"
          : null,
        history: { items: [], total: 0 },
        badNumber: badRow ? { reason: badRow.bad_number_reason ?? null } : null,
        primary: summary.primary,
        secondary: summary.secondary,
        replied,
      })
    })

    // Soonest-first, owed follow-ups first within a day. The client re-sorts
    // within buckets (calls before drips, owed, by temperature) per the
    // Follow Ups tab spec.
    rows.sort((a, b) => compareWorklist(a.primary, b.primary))

    // 5b. Recent history per card. A failure here leaves the cards without
    //     history rather than failing the whole worklist.
    try {
      const histories = await fetchHistoryPreviews(sb, rows.map((r) => r.clusterKey))
      for (const r of rows) r.history = histories.get(r.clusterKey) ?? r.history
    } catch (e) {
      console.error("[follow-ups:GET] history failed:", e instanceof Error ? e.message : String(e))
    }

    // 6. Collapsed sections — failed + recently sent drips.
    const failed: DripCard[] = []
    const recentSent: DripCard[] = []
    for (const row of (queueRows ?? []) as Record<string, unknown>[]) {
      const status = row.status as string
      if (status !== "failed" && status !== "sent") continue
      const lead = leadById.get(row.lead_id as string)
      const card: DripCard = {
        id: row.id as string,
        lead_id: row.lead_id as string,
        touch_number: row.touch_number as number,
        channel: row.channel as string,
        message: row.message as string,
        subject: (row.subject as string | null) ?? null,
        status,
        created_at: row.created_at as string,
        sent_at: (row.sent_at as string | null) ?? null,
        error: (row.error as string | null) ?? null,
        name: resolveName(lead, nameByPhone, nameByEmail),
        caller_phone: lead?.caller_phone ?? null,
        email: lead?.email ?? null,
      }
      if (status === "failed") failed.push(card)
      else recentSent.push(card)
    }
    failed.sort((a, b) => b.created_at.localeCompare(a.created_at))
    recentSent.sort((a, b) => (b.sent_at || b.created_at).localeCompare(a.sent_at || a.created_at))

    return NextResponse.json({
      rows,
      failed,
      recentSent,
      meta: {
        rowCount: rows.length,
        sentHistoryDays: SENT_HISTORY_DAYS,
        failedHistoryDays: FAILED_HISTORY_DAYS,
        generatedAt: now.toISOString(),
      },
    })
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    console.error("[follow-ups:GET] error:", msg)
    return NextResponse.json({ error: msg }, { status: 500 })
  }
}
