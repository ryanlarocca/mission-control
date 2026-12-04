"use client"

import { useEffect, useState } from "react"
import { fmtDay, fmtWhen, type ScanSummary, type TimelineItem } from "@/lib/scan"

// Letter scans (MF January 2027 QR letters — briefs/BRIEF_MF_JAN27_LIST_AND_SCAN_PAGE_2026-12-03.md):
// what someone did on the page their letter's QR code opens. Filled
// automatically from /api/scan/summary; shown on the lead card under
// "Mailed record" and on /campaigns/scans when a row is tapped.

export interface ScanSummaryResponse {
  ok: true
  started: boolean
  record_id: string
  building: string
  printed_name: string | null
  version: string | null
  has_card: boolean
  real: ScanSummary
  all: ScanSummary
  has_test: boolean
  timeline: TimelineItem[]
}

/** The heat line for what's shown: real events, or the test ones when that's all there is. */
export function heatFor(s: Pick<ScanSummaryResponse, "real" | "all">, showTests: boolean): string {
  if (!showTests || s.real.events === s.all.events) return s.real.events ? s.real.heat : s.all.events ? `Test scans only — ${s.all.heat}` : "No activity yet"
  return s.all.heat
}

export function ScanTimelineList({ items, limit }: { items: TimelineItem[]; limit?: number }) {
  const [showAll, setShowAll] = useState(false)
  const shown = limit && !showAll ? items.slice(0, limit) : items
  if (!items.length) return <div className="text-zinc-500">Nothing yet.</div>
  return (
    <div className="space-y-1">
      <ul className="space-y-1">
        {shown.map((t, i) => (
          <li key={`${t.at}-${i}`} className="flex gap-2 leading-snug">
            <span className="shrink-0 w-[118px] text-zinc-500 tabular-nums">{t.when}</span>
            <span className="min-w-0 text-zinc-200">
              {t.is_test && <span className="mr-1 rounded border border-amber-900 bg-amber-950 px-1 text-[10px] text-amber-300">TEST</span>}
              {t.text}
              <span className="text-zinc-500"> · {t.device}</span>
            </span>
          </li>
        ))}
      </ul>
      {limit && items.length > limit && (
        <button type="button" onClick={() => setShowAll(v => !v)} className="text-[11px] text-zinc-400 underline underline-offset-2 hover:text-zinc-100">
          {showAll ? "Show less" : `Show all ${items.length}`}
        </button>
      )}
    </div>
  )
}

/** Lead card block. Renders nothing until the letter has at least one scan event. */
export function LetterScansSection({ mailRecordId }: { mailRecordId: string | null }) {
  const [data, setData] = useState<ScanSummaryResponse | null>(null)
  useEffect(() => {
    setData(null)
    if (!mailRecordId) return
    let cancelled = false
    fetch(`/api/scan/summary?mail_record_id=${encodeURIComponent(mailRecordId)}`, { cache: "no-store" })
      .then(r => (r.ok ? r.json() : null))
      .then(j => { if (!cancelled && j?.ok) setData(j as ScanSummaryResponse) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [mailRecordId])
  const [open, setOpen] = useState(false)
  if (!data || data.all.events === 0) return null
  const s = data.real.events ? data.real : data.all
  // Its own block, filled from scan_events only — never copied into the
  // card's notes or any other free-text field. Collapsed: heat line + last seen.
  return (
    <div className="rounded border border-sky-900/50 bg-sky-950/10 text-xs">
      <button type="button" onClick={() => setOpen(v => !v)} aria-expanded={open} className="w-full text-left px-2.5 py-2 space-y-1 touch-manipulation">
        <div className="flex flex-wrap items-center gap-x-2 text-zinc-400">
          <span className="text-zinc-300 font-medium">📱 Letter QR code</span>
          {data.version && <span>· letter {data.version}</span>}
          {s.last_activity && <span>· last seen {fmtWhen(s.last_activity)}</span>}
          <span className="ml-auto text-zinc-500">{open ? "Hide ▴" : "What they did ▾"}</span>
        </div>
        <div className="text-sm text-zinc-100">{heatFor(data, false)}</div>
      </button>
      {open && (
        <div className="border-t border-sky-900/40 px-2.5 py-2 space-y-1.5">
          {s.first_scan && <div className="text-zinc-500">First scan {fmtDay(s.first_scan)}</div>}
          <ScanDetails s={s} />
          <ScanTimelineList items={data.timeline} limit={12} />
        </div>
      )}
    </div>
  )
}

/** Sound, page parts and cold feet in plain words — only the lines that have something to say. */
export function ScanDetails({ s }: { s: ScanSummary }) {
  const lines = [
    s.sound_words ? `Video sound: ${s.sound_words}` : null,
    s.sections_words ? `Stopped on: ${s.sections_words}` : null,
    s.cold_feet ? `Tapped Call ${s.cold_feet === 1 ? "once" : `${s.cold_feet} times`} with no call coming in` : null,
  ].filter((l): l is string => !!l)
  if (!lines.length) return null
  return (
    <ul className="text-zinc-300 space-y-0.5">
      {lines.map(l => <li key={l}>{l}</li>)}
    </ul>
  )
}
