import type { SupabaseClient } from "@supabase/supabase-js"
import { getLeadsClient } from "./leads"
import { pacificDate } from "./pacificDate"

// Map a lead's source / source_type / created_at to a campaign_id, so the
// Campaign Performance tab can compute response/offer/closed counts per
// campaign without a fragile string match on `source`.
//
// Selection rules (see briefs/CODY_BRIEF_CAMPAIGN_PERFORMANCE_2026-05-17.md
// "Issues / Open Questions" #1):
//   1. Normalize source to a (channel, variant) signal. We accept both the
//      MFM-A / MFM-B naming and the legacy SVG-A / SVJ-B that some older
//      rows use — normalization happens at link time, not at insert time,
//      so we don't break existing data.
//   2. Find the campaign with the most recent `drop_date <= lead.created_at`
//      matching channel (and variant when known). If multiple share a drop
//      date, pick the one with the latest `created_at`.
//   3. Prefer child campaigns (with parent_campaign_id) over their parents
//      — a child A/B is always more specific than a parent rollup.
//   4. No response-window cutoff. A lead that comes in 6 months after a
//      drop still attributes to that drop — direct-mail genuinely has long
//      tails. If a 90-day window is wanted later, that's a render-time
//      filter, not a link-time one.

type SourceInput = {
  source: string | null
  source_type: string | null
  created_at?: string | Date
}

export async function resolveCampaignId(input: SourceInput): Promise<string | null> {
  const { source, source_type } = input
  if (!source && !source_type) return null

  // 0. Table-driven first (2026-10-08): a campaign that declares its lead
  //    `source` label in campaigns.source_label wins outright — one label,
  //    one campaign (unique index), no drop-date window. New campaigns are
  //    rows, not branches below. NOO Q4 2026 (line 408-418-6294 + mailbox
  //    ryansvx@) is the first.
  if (source) {
    const sb0 = getLeadsClient()
    const { data: labelled } = await sb0
      .from("campaigns")
      .select("id")
      .eq("source_label", source)
      .limit(1)
    if (labelled && labelled.length > 0) return (labelled[0] as { id: string }).id
  }

  const createdAt = input.created_at
    ? new Date(input.created_at).toISOString()
    : new Date().toISOString()

  // 0b. Reused response lines (2026-12-03): a campaign may declare the
  //     line's label in campaigns.line_label (MF January 2027 — A / — B on
  //     MFM-A / MFM-B). The lead goes to the declaring campaign with the
  //     latest first drop on or before its date. Before that first drop
  //     nothing here matches and the legacy fallback below decides, as today.
  if (source) {
    const byLine = await lineLabelCampaign(getLeadsClient(), source, new Date(createdAt))
    if (byLine) return byLine.id
  }

  let variant: string | null = null
  let channel: "direct_mail" | "google_ads" | null = null

  const s = (source ?? "").toUpperCase()
  if (s === "MFM-A" || s === "SVG-A") {
    variant = "pink-envelope"
    channel = "direct_mail"
  } else if (s === "MFM-B" || s === "SVJ-B") {
    variant = "white-envelope"
    channel = "direct_mail"
  } else if (s === "GOOGLE" || s === "GOOGLE ADS" || source_type === "google_ads") {
    channel = "google_ads"
  }

  if (!channel) return null

  const sb = getLeadsClient()
  let q = sb
    .from("campaigns")
    .select("id, drop_date, created_at, parent_campaign_id")
    .eq("channel", channel)
    .lte("drop_date", createdAt.slice(0, 10))
    .order("drop_date", { ascending: false })
    .order("created_at", { ascending: false })
    .limit(5)

  if (variant) q = q.eq("variant", variant)

  const { data, error } = await q
  if (error || !data || data.length === 0) return null

  // Prefer child (more specific) campaign over a parent rollup.
  const child = data.find(r => r.parent_campaign_id) ?? data[0]
  return (child as { id: string }).id
}

// ── Reused response lines (campaigns.line_label, 2026-12-03) ────────────────

export interface LineLabelRow {
  id: string
  parent_campaign_id: string | null
  first_drop_date: string | null
}

/**
 * Pure: among the campaigns declaring a line label, the one whose mailing
 * started latest on or before `day` (YYYY-MM-DD, Pacific). A child's start is
 * its own first_drop_date, else its parent's (stamp-arrived sets the
 * parent's). Null when none has started by that day.
 */
export function pickLineLabelCampaign(
  rows: LineLabelRow[],
  parentStart: Map<string, string | null>,
  day: string
): (LineLabelRow & { start: string }) | null {
  let best: (LineLabelRow & { start: string }) | null = null
  for (const r of rows) {
    const start = r.first_drop_date ?? (r.parent_campaign_id ? parentStart.get(r.parent_campaign_id) ?? null : null)
    if (!start || start > day) continue
    if (!best || start > best.start) best = { ...r, start }
  }
  return best
}

export interface LineLabelCampaign {
  id: string
  /** The campaign and its family (parent + every child): "already answered this mailing". */
  familyIds: string[]
}

/**
 * The started campaign a reused line's label belongs to at `at`, or null
 * (no campaign declares it, none has started, or the query failed — e.g.
 * before the 2026-12-03 migration). Never throws.
 */
export async function lineLabelCampaign(sb: SupabaseClient, label: string | null | undefined, at: Date = new Date()): Promise<LineLabelCampaign | null> {
  if (!label) return null
  try {
    const { data, error } = await sb.from("campaigns").select("id, parent_campaign_id, first_drop_date").eq("line_label", label).limit(20)
    if (error || !Array.isArray(data) || !data.length) return null
    const rows = data as LineLabelRow[]
    const parentIds = Array.from(new Set(rows.map(r => r.parent_campaign_id).filter((v): v is string => !!v)))
    const parentStart = new Map<string, string | null>()
    if (parentIds.length) {
      const { data: ps, error: pErr } = await sb.from("campaigns").select("id, first_drop_date").in("id", parentIds)
      if (pErr) return null
      for (const p of (ps ?? []) as { id: string; first_drop_date: string | null }[]) parentStart.set(p.id, p.first_drop_date)
    }
    const pick = pickLineLabelCampaign(rows, parentStart, pacificDate(at))
    if (!pick) return null
    const root = pick.parent_campaign_id ?? pick.id
    const { data: fam } = await sb.from("campaigns").select("id").or(`id.eq.${root},parent_campaign_id.eq.${root}`)
    const familyIds = Array.from(new Set([root, pick.id, ...(Array.isArray(fam) ? fam.map(f => (f as { id: string }).id) : [])]))
    return { id: pick.id, familyIds }
  } catch {
    return null
  }
}
