"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import { useSearchParams } from "next/navigation"
import { fmtDay, fmtWhen, scanPageCampaignIds, type ScanSummary } from "@/lib/scan"
import type { ScanRecordView } from "@/lib/scanServer"
import { ScanDetails, ScanTimelineList, heatFor, type ScanSummaryResponse } from "./LetterScans"

// /campaigns/scans?campaign=<parent id> — every letter whose QR code was
// scanned: who, which building, how much they did, newest activity first.
// Tap a row for the full timeline. Test scans (seeds, or anything before the
// first drop) are hidden by default once the campaign has started, shown
// before. Phone-first; same look as /campaigns/zips.

interface ListResponse {
  ok: true
  campaign: { id: string; name: string | null; first_drop_date: string | null; started: boolean }
  rows: ScanRecordView[]
}

function tapsLine(s: ScanSummary): string | null {
  const t = s.taps
  const parts = [
    t.call ? `Call ×${t.call}` : null,
    t.text ? `Text ×${t.text}` : null,
    t["option:number"] ? "asked for a number" : null,
    t["option:curious"] ? "just curious" : null,
    t.checkback ? "check back" : null,
    t.form_submit ? "sent the form" : null,
    t.optout ? "opted out" : null,
    t.link ? `${t.link} link${t.link === 1 ? "" : "s"}` : null,
    s.cold_feet ? "tapped Call, no call came in" : null,
  ].filter(Boolean)
  return parts.length ? parts.join(" · ") : null
}

function videoLine(s: ScanSummary): string {
  const sound = s.sound === "on" ? ", sound on" : s.sound === "muted" ? ", muted" : s.sound ? ", sound changed" : ""
  if (s.video.completed) return (s.video.replays ? `video: all, again ×${s.video.replays}` : "video: all") + sound
  if (s.video.furthest_pct) return `video: ${s.video.furthest_pct}%${sound}`
  return s.video.plays ? "video: started" : "video: not played"
}

export function ScansTab() {
  const params = useSearchParams()
  const campaignId = params.get("campaign") || scanPageCampaignIds()[0] || null
  const [data, setData] = useState<ListResponse | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [showTests, setShowTests] = useState<boolean | null>(null)
  const [open, setOpen] = useState<string | null>(null)
  const [detail, setDetail] = useState<Record<string, ScanSummaryResponse | "loading" | "error">>({})

  const load = useCallback(async () => {
    if (!campaignId) { setError("No campaign picked"); setLoading(false); return }
    setLoading(true)
    setError(null)
    try {
      const res = await fetch(`/api/scan/list?campaign=${encodeURIComponent(campaignId)}`, { cache: "no-store" })
      const j = await res.json()
      if (!res.ok || !j.ok) throw new Error(j.error || `HTTP ${res.status}`)
      setData(j as ListResponse)
      setShowTests(prev => (prev === null ? !(j as ListResponse).campaign.started : prev))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setLoading(false)
    }
  }, [campaignId])

  useEffect(() => { void load() }, [load])

  const tests = showTests ?? false
  const rows = useMemo(() => {
    const list = (data?.rows ?? []).filter(r => (tests ? r.all.events : r.real.events) > 0)
    const pick = (r: ScanRecordView) => (tests ? r.all : r.real)
    return list.sort((a, b) => (pick(b).last_activity ?? "").localeCompare(pick(a).last_activity ?? ""))
  }, [data, tests])

  const totals = useMemo(() => {
    let scans = 0
    let devices = 0
    for (const r of rows) { const s = tests ? r.all : r.real; scans += s.scans; devices += s.devices.length }
    return { letters: rows.length, scans, devices }
  }, [rows, tests])

  const toggle = useCallback(async (id: string) => {
    setOpen(prev => (prev === id ? null : id))
    if (detail[id] && detail[id] !== "error") return
    setDetail(d => ({ ...d, [id]: "loading" }))
    try {
      const res = await fetch(`/api/scan/summary?mail_record_id=${encodeURIComponent(id)}`, { cache: "no-store" })
      const j = await res.json()
      if (!res.ok || !j.ok) throw new Error(j.error || `HTTP ${res.status}`)
      setDetail(d => ({ ...d, [id]: j as ScanSummaryResponse }))
    } catch {
      setDetail(d => ({ ...d, [id]: "error" }))
    }
  }, [detail])

  if (loading && !data) return <div className="p-4 text-sm text-zinc-500">Loading scans…</div>

  return (
    <div className="p-3 sm:p-4 mx-auto max-w-3xl space-y-3">
      <div className="sticky top-0 z-10 bg-zinc-950/95 backdrop-blur border-b border-zinc-800 pb-2 -mx-3 px-3 sm:-mx-4 sm:px-4">
        <div className="flex items-center justify-between gap-2">
          <h1 className="text-base font-semibold text-zinc-100 min-w-0 truncate">Letter scans — {data?.campaign.name ?? ""}</h1>
          <button
            onClick={() => setShowTests(v => !v)}
            className={`shrink-0 rounded-full border px-3 py-1 text-[11px] ${tests ? "border-amber-800 bg-amber-950 text-amber-200" : "border-zinc-700 text-zinc-300"}`}
          >
            {tests ? "Hide test scans" : "Show test scans"}
          </button>
        </div>
        <p className="text-[11px] text-zinc-500 mt-0.5">
          Everyone who scanned the QR code on their letter. Tap a row to see everything they did.{" "}
          {data?.campaign.started
            ? `Mailing started ${fmtDay(`${data.campaign.first_drop_date}T12:00:00Z`)}.`
            : "The mailing hasn't started yet — every scan so far is a test."}
        </p>
        <div className="mt-2 flex flex-wrap gap-1.5 text-[11px]">
          <span className="px-2 py-1 rounded bg-zinc-800 text-zinc-200">
            <b className="text-emerald-300">{totals.letters.toLocaleString()}</b> letters scanned
          </span>
          <span className="px-2 py-1 rounded bg-zinc-900 text-zinc-400">{totals.scans.toLocaleString()} scans</span>
          <span className="px-2 py-1 rounded bg-zinc-900 text-zinc-400">{totals.devices.toLocaleString()} devices</span>
          <button onClick={() => void load()} className="px-2 py-1 rounded bg-zinc-900 text-zinc-400 hover:text-zinc-100">
            {loading ? "Refreshing…" : "Refresh"}
          </button>
        </div>
      </div>

      {error && <div className="rounded border border-red-900/50 bg-red-950/30 px-3 py-2 text-xs text-red-200">{error}</div>}

      {!error && rows.length === 0 && (
        <div className="rounded border border-zinc-800 bg-zinc-950 p-4 text-center text-sm text-zinc-400">
          No scans yet{!tests && data?.rows.some(r => r.has_test) ? " (only test scans — tap Show test scans)" : ""}.
        </div>
      )}

      <ul className="space-y-2">
        {rows.map(r => {
          const s = tests ? r.all : r.real
          const d = detail[r.record_id]
          const isOpen = open === r.record_id
          const taps = tapsLine(s)
          return (
            <li key={r.record_id} className="rounded-lg border border-zinc-800 bg-zinc-950 overflow-hidden">
              <button type="button" onClick={() => void toggle(r.record_id)} className="w-full text-left px-3 py-2 space-y-1 hover:bg-zinc-900/50 touch-manipulation">
                <div className="flex items-start justify-between gap-2">
                  <span className="text-sm text-zinc-100 font-medium min-w-0">{r.building}</span>
                  <span className="shrink-0 text-[11px] text-zinc-500">{s.last_activity ? fmtWhen(s.last_activity) : ""}</span>
                </div>
                <div className="text-xs text-zinc-400">
                  {r.printed_name || "(no name on the letter)"}
                  {r.version ? ` · letter ${r.version}` : ""}
                  {r.has_card ? " · already a card" : ""}
                  {tests && r.has_test ? <span className="ml-1 rounded border border-amber-900 bg-amber-950 px-1 text-[10px] text-amber-300">TEST</span> : null}
                </div>
                <div className="text-xs text-sky-200">{heatFor(r, tests)}</div>
                <div className="flex flex-wrap gap-1 text-[11px] text-zinc-400">
                  {s.first_scan && <span className="px-1.5 py-0.5 rounded bg-zinc-900">first scan {fmtDay(s.first_scan)}</span>}
                  <span className="px-1.5 py-0.5 rounded bg-zinc-900">{s.scans} scan{s.scans === 1 ? "" : "s"}</span>
                  <span className="px-1.5 py-0.5 rounded bg-zinc-900">{s.devices.length} device{s.devices.length === 1 ? "" : "s"}</span>
                  <span className="px-1.5 py-0.5 rounded bg-zinc-900">{videoLine(s)}</span>
                  {taps && <span className="px-1.5 py-0.5 rounded bg-zinc-900">{taps}</span>}
                </div>
              </button>
              {isOpen && (
                <div className="border-t border-zinc-800 px-3 py-2 text-xs">
                  {d === "loading" || !d ? (
                    <div className="text-zinc-500">Loading…</div>
                  ) : d === "error" ? (
                    <div className="text-red-300">Couldn't load the timeline — tap again.</div>
                  ) : (
                    <div className="space-y-1.5">
                      <ScanDetails s={tests ? d.all : d.real} />
                      <ScanTimelineList items={tests ? d.timeline : d.timeline.filter(t => !t.is_test)} />
                    </div>
                  )}
                </div>
              )}
            </li>
          )
        })}
      </ul>
    </div>
  )
}
