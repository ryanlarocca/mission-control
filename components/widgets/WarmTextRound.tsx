"use client"

import { useState, useEffect, useMemo } from "react"
import { Loader2, Check, SkipForward, RefreshCw, Send, Phone, Building2, ChevronDown, ChevronRight, AlertTriangle } from "lucide-react"
import { spreadSends, scheduleDays, isDayString, startOfSendDay, type WarmRoute, type WarmStatus } from "@/lib/warmTexts"

// Text round (agent funnel phase 5, 2026-12-06): agents on ladder C with no
// email get one text about every 4 months. All of this round's drafts on one
// page, each with Approve / Skip / Redraft and an editable box, then ONE
// Release. Nothing is sent from this screen: Release gives each approved text
// a send time (at most 3 a day from each number, 9:30 AM to 4:30 PM) and the
// campaign engine on the Mac mini sends them when their time comes.
// API: /api/crms/warm-texts (lib/warmTextsRun.ts).

interface RoundRow {
  id: string
  relationshipId: string
  name: string
  lastContact: string
  route: WarmRoute
  routeLabel: string
  status: WarmStatus
  draft: string
  text: string
  edited: boolean
  history: { date: string; who: string; text: string; businessLine: boolean }[]
  sendAt: string | null
  sendAtLabel: string | null
  sentAt: string | null
  error: string | null
  closeToEarlier: boolean
}
interface RoundData {
  round: string
  roundLabel: string
  rows: RoundRow[]
  counts: { due: number; approved: number; skipped: number; scheduled: number; sent: number; failed: number }
  letGo: { id: string; name: string; lastTexts: string[] }[]
  waitingToBuild: number
  nextDue: string | null
  /** Today, Pacific ("2026-12-06"): the earliest day sending can start. */
  today: string
  /** The day the "start sending on" field opens on. */
  defaultStart: string
  /** When the next scheduled text goes out ("Tue Jan 5, 2027, 10:47 AM"), or null. */
  firstSendLabel: string | null
}

/** "2027-01-05" → "Tue Jan 5, 2027". */
function dayLabel(day: string): string {
  return new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric", timeZone: "UTC" })
}

const STATUS_LABEL: Record<WarmStatus, string> = {
  draft: "Waiting for you",
  approved: "Approved",
  skipped: "Skipped",
  scheduled: "Scheduled",
  sent: "Sent",
  failed: "Did not send",
}
const STATUS_STYLE: Record<WarmStatus, string> = {
  draft: "text-zinc-400 border-zinc-700",
  approved: "text-emerald-400 border-emerald-500/40 bg-emerald-500/10",
  skipped: "text-zinc-500 border-zinc-700",
  scheduled: "text-blue-400 border-blue-500/40 bg-blue-500/10",
  sent: "text-emerald-300 border-emerald-500/40 bg-emerald-500/15",
  failed: "text-red-400 border-red-500/40 bg-red-500/10",
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

export function WarmTextRound({ onToast }: { onToast: (msg: string) => void }) {
  const [data, setData] = useState<RoundData | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [texts, setTexts] = useState<Record<string, string>>({})
  const [notes, setNotes] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState<Set<string>>(new Set())
  const [building, setBuilding] = useState(false)
  const [releasing, setReleasing] = useState(false)
  const [confirmRelease, setConfirmRelease] = useState(false)
  // The day sending starts; empty until he changes it = the server's default day.
  const [startOn, setStartOn] = useState("")
  const [openHistory, setOpenHistory] = useState<Set<string>>(new Set())
  const [redraftOpen, setRedraftOpen] = useState<Set<string>>(new Set())

  useEffect(() => { load() }, []) // eslint-disable-line react-hooks/exhaustive-deps

  async function load() {
    setError(null)
    try {
      const res = await fetch("/api/crms/warm-texts", { cache: "no-store" })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`)
      setData(json as RoundData)
      setTexts(Object.fromEntries((json as RoundData).rows.map((r) => [r.id, r.text])))
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load the text round.")
    } finally {
      setLoading(false)
    }
  }

  async function post(body: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    const res = await fetch("/api/crms/warm-texts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
    const json = await res.json().catch(() => ({}))
    if (!res.ok || json?.ok === false) {
      onToast(String(json?.error || `That didn't work (HTTP ${res.status}) — try again`))
      return null
    }
    return json
  }

  async function rowAction(row: RoundRow, body: Record<string, unknown>) {
    if (busy.has(row.id)) return
    setBusy((s) => new Set(s).add(row.id))
    try {
      await post({ id: row.id, ...body })
      await load()
    } finally {
      setBusy((s) => { const n = new Set(s); n.delete(row.id); return n })
    }
  }

  async function build() {
    setBuilding(true)
    try {
      const out = await post({ action: "build" })
      if (out) {
        const letGo = (out.letGo as string[] | undefined) ?? []
        const errors = (out.errors as string[] | undefined) ?? []
        if (letGo.length) onToast(`Let go after two unanswered texts: ${letGo.join(", ")}`)
        if (errors.length) onToast(`Some drafts didn't save: ${errors.join(" · ")}`)
      }
      await load()
    } finally {
      setBuilding(false)
    }
  }

  async function release() {
    setReleasing(true)
    setConfirmRelease(false)
    try {
      const out = await post({ action: "release", startOn: startDay })
      if (out && Array.isArray(out.errors) && out.errors.length) onToast(`Some texts weren't scheduled: ${out.errors.join(" · ")}`)
      await load()
    } finally {
      setReleasing(false)
    }
  }

  function saveEdit(row: RoundRow) {
    const t = (texts[row.id] ?? "").trim()
    if (!t || t === row.text.trim()) return
    if (row.status !== "draft" && row.status !== "approved" && row.status !== "failed") return
    // Saved quietly (no busy lock, no reload) so a tap on Approve right after
    // typing isn't swallowed; Approve carries the same text anyway.
    post({ id: row.id, action: "edit", text: t }).then((ok) => {
      if (ok) setData((d) => d && { ...d, rows: d.rows.map((r) => (r.id === row.id ? { ...r, text: t, edited: t !== r.draft.trim() } : r)) })
    })
  }

  const startDay = startOn || data?.defaultStart || ""
  const startOk = isDayString(startDay) && !!data && startDay >= data.today
  const approved = useMemo(() => (data?.rows ?? []).filter((r) => r.status === "approved"), [data])
  // How many days the release will take (the server picks the real times).
  const releaseDays = useMemo(() => {
    if (!data || !approved.length) return 0
    const now = new Date()
    const taken = data.rows
      .filter((r) => r.status === "scheduled" && r.sendAt && Date.parse(r.sendAt) > now.getTime())
      .map((r) => ({ route: r.route, sendAt: r.sendAt as string }))
    return scheduleDays(spreadSends(approved.map((r) => ({ id: r.id, route: r.route })), now, { taken, rand: () => 0.5, notBefore: startOk ? startOfSendDay(startDay) : null }))
  }, [data, approved, startDay, startOk])

  if (loading) {
    return (
      <div className="flex items-center justify-center py-16 gap-2">
        <Loader2 className="w-4 h-4 text-zinc-500 animate-spin" />
        <span className="text-sm text-zinc-500">Loading the text round…</span>
      </div>
    )
  }
  if (error || !data) {
    return (
      <div className="text-center py-16 space-y-2">
        <p className="text-sm text-red-400">{error ?? "Could not load the text round."}</p>
        <button onClick={() => { setLoading(true); load() }} className="text-xs text-zinc-400 hover:text-zinc-200 underline">Retry</button>
      </div>
    )
  }

  const { counts } = data
  const nothing = data.rows.length === 0 && data.waitingToBuild === 0 && data.letGo.length === 0

  return (
    <div className="space-y-3">
      {/* Header + counts */}
      <div className="bg-zinc-900 border border-zinc-800 rounded-lg px-3 py-2.5 space-y-1">
        <p className="text-sm text-zinc-200">Warm texts · {data.roundLabel}</p>
        <p className="text-xs text-zinc-500">
          {counts.due} due · <span className="text-emerald-400">{counts.approved} approved</span> · {counts.skipped} skipped ·{" "}
          <span className="text-blue-400">{counts.scheduled} scheduled</span> · <span className="text-emerald-300">{counts.sent} sent</span>
          {counts.failed > 0 && <> · <span className="text-red-400">{counts.failed} did not send</span></>}
        </p>
        {data.firstSendLabel && <p className="text-xs text-blue-400">Next text goes out {data.firstSendLabel}. Nothing sends before its time.</p>}
      </div>

      {nothing && (
        <div className="text-center py-12">
          <p className="text-sm text-zinc-400">
            Nobody is due for a warm text.{data.nextDue ? ` Next one is due ${data.nextDue}.` : ""}
          </p>
        </div>
      )}

      {/* Anyone on the short rope */}
      {data.letGo.length > 0 && (
        <div className="bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-2.5 space-y-1">
          <p className="text-xs font-medium text-amber-300">About to be let go: two texts in a row with no answer</p>
          {data.letGo.map((p) => (
            <p key={p.id} className="text-xs text-amber-200/80">
              {p.name}{p.lastTexts.length ? ` (texted ${p.lastTexts.join(" and ")})` : ""}
            </p>
          ))}
          <p className="text-xs text-zinc-500">They move to “let go” (no more texts) when this round&apos;s drafts are written. You get one Telegram listing them.</p>
        </div>
      )}

      {/* Build */}
      {data.waitingToBuild > 0 && (
        <button
          onClick={build}
          disabled={building}
          className="w-full flex items-center justify-center gap-2 text-sm font-medium text-emerald-300 bg-emerald-500/10 border border-emerald-500/30 hover:border-emerald-500/50 disabled:opacity-60 px-3 py-2.5 rounded transition-colors"
        >
          {building ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
          {building
            ? "Writing drafts from each person's history… this can take a minute"
            : `Write drafts for ${plural(data.waitingToBuild, "person", "people")}`}
        </button>
      )}

      {/* One card per person */}
      {data.rows.map((row) => {
        const editable = row.status === "draft" || row.status === "approved" || row.status === "failed"
        const isBusy = busy.has(row.id)
        const showHistory = openHistory.has(row.id)
        const showRedraft = redraftOpen.has(row.id)
        const RouteIcon = row.route === "cell" ? Phone : Building2
        return (
          <div key={row.id} className={`bg-zinc-900 border border-zinc-800 rounded-lg px-3 py-3 space-y-2 ${row.status === "skipped" ? "opacity-60" : ""}`}>
            <div className="flex items-start gap-2">
              <div className="flex-1 min-w-0">
                <p className="text-sm text-zinc-100 truncate">{row.name}</p>
                <p className="text-xs text-zinc-500">
                  Last contact: {row.lastContact} · <RouteIcon className="inline w-3 h-3 -mt-0.5" /> Goes {row.routeLabel}
                </p>
              </div>
              <span className={`text-[11px] px-2 py-0.5 rounded border shrink-0 ${STATUS_STYLE[row.status]}`}>{STATUS_LABEL[row.status]}</span>
            </div>

            {row.history.length > 0 && (
              <div>
                <button
                  onClick={() => setOpenHistory((s) => { const n = new Set(s); if (n.has(row.id)) n.delete(row.id); else n.add(row.id); return n })}
                  className="flex items-center gap-1 text-xs text-zinc-500 hover:text-zinc-300"
                >
                  {showHistory ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
                  What the draft is based on ({plural(row.history.length, "recent text")})
                </button>
                {showHistory && (
                  <div className="mt-1 space-y-0.5 border-l border-zinc-800 pl-2">
                    {row.history.map((h, i) => (
                      <p key={i} className="text-xs text-zinc-400">
                        <span className="text-zinc-600">{h.date} · {h.who}{h.businessLine ? " (business line)" : ""}:</span> {h.text}
                      </p>
                    ))}
                  </div>
                )}
              </div>
            )}
            {row.history.length === 0 && row.status === "draft" && (
              <p className="text-xs text-zinc-600">No text history with them, so the draft is from their notes only.</p>
            )}

            {editable ? (
              <textarea
                value={texts[row.id] ?? ""}
                onChange={(e) => setTexts((t) => ({ ...t, [row.id]: e.target.value }))}
                onBlur={() => saveEdit(row)}
                rows={3}
                placeholder="Type the text here"
                className="w-full bg-zinc-950 border border-zinc-800 focus:border-zinc-600 rounded px-2 py-1.5 text-sm text-zinc-200 outline-none resize-y"
              />
            ) : (
              <p className="text-sm text-zinc-300 whitespace-pre-wrap bg-zinc-950 border border-zinc-800 rounded px-2 py-1.5">{row.text || "(no text)"}</p>
            )}

            {(row.error || (row.closeToEarlier && editable)) && (
              <p className={`text-xs flex items-start gap-1 ${row.status === "failed" ? "text-red-400" : "text-amber-400"}`}>
                <AlertTriangle className="w-3 h-3 mt-0.5 shrink-0" />
                <span>{row.error ?? "This reads close to a text you already sent them. Change it before approving."}</span>
              </p>
            )}

            {row.status === "scheduled" && row.sendAtLabel && <p className="text-xs text-blue-400">Goes out {row.sendAtLabel}</p>}
            {row.status === "sent" && row.sentAt && <p className="text-xs text-emerald-300">Sent {row.sentAt}</p>}

            {row.status !== "sent" && (
              <div className="flex flex-wrap items-center gap-2">
                {row.status !== "scheduled" && row.status !== "approved" && (
                  <button
                    disabled={isBusy || !(texts[row.id] ?? "").trim()}
                    onClick={() => rowAction(row, { action: "approve", text: (texts[row.id] ?? "").trim() })}
                    className="flex items-center gap-1 text-xs text-emerald-300 bg-emerald-500/10 border border-emerald-500/30 hover:border-emerald-500/50 disabled:opacity-50 px-2.5 py-1.5 rounded"
                  >
                    <Check className="w-3.5 h-3.5" /> Approve
                  </button>
                )}
                {row.status !== "skipped" && (
                  <button
                    disabled={isBusy}
                    onClick={() => rowAction(row, { action: "skip" })}
                    className="flex items-center gap-1 text-xs text-zinc-400 border border-zinc-700 hover:border-zinc-500 disabled:opacity-50 px-2.5 py-1.5 rounded"
                  >
                    <SkipForward className="w-3.5 h-3.5" /> {row.status === "scheduled" ? "Don't send" : "Skip"}
                  </button>
                )}
                {row.status !== "scheduled" && (
                  <button
                    disabled={isBusy}
                    onClick={() => setRedraftOpen((s) => { const n = new Set(s); if (n.has(row.id)) n.delete(row.id); else n.add(row.id); return n })}
                    className="flex items-center gap-1 text-xs text-zinc-400 border border-zinc-700 hover:border-zinc-500 disabled:opacity-50 px-2.5 py-1.5 rounded"
                  >
                    <RefreshCw className="w-3.5 h-3.5" /> Redraft
                  </button>
                )}
                {isBusy && <Loader2 className="w-3.5 h-3.5 text-zinc-500 animate-spin" />}
              </div>
            )}

            {showRedraft && row.status !== "scheduled" && row.status !== "sent" && (
              <div className="flex gap-2">
                <input
                  value={notes[row.id] ?? ""}
                  onChange={(e) => setNotes((n) => ({ ...n, [row.id]: e.target.value }))}
                  placeholder="What should it say? (optional)"
                  className="flex-1 bg-zinc-950 border border-zinc-800 focus:border-zinc-600 rounded px-2 py-1.5 text-xs text-zinc-200 outline-none"
                />
                <button
                  disabled={isBusy}
                  onClick={async () => {
                    await rowAction(row, { action: "redraft", note: (notes[row.id] ?? "").trim() || undefined })
                    setRedraftOpen((s) => { const n = new Set(s); n.delete(row.id); return n })
                    setNotes((n) => ({ ...n, [row.id]: "" }))
                  }}
                  className="text-xs text-zinc-200 bg-zinc-800 border border-zinc-700 hover:border-zinc-500 disabled:opacity-50 px-2.5 py-1.5 rounded"
                >
                  Write a new one
                </button>
              </div>
            )}
          </div>
        )
      })}

      {/* One Release */}
      {approved.length > 0 && (
        <div className="sticky bottom-20 md:bottom-2 bg-zinc-950/95 border border-emerald-500/30 rounded-lg px-3 py-2.5 space-y-2">
          <label className="flex items-center justify-between gap-2 text-xs text-zinc-400">
            <span>Start sending on</span>
            <input
              type="date"
              value={startDay}
              min={data.today}
              onChange={(e) => { setStartOn(e.target.value); setConfirmRelease(false) }}
              className="bg-zinc-950 border border-zinc-800 focus:border-zinc-600 rounded px-2 py-1 text-xs text-zinc-200 outline-none"
            />
          </label>
          {!startOk && <p className="text-xs text-amber-400 text-center">Pick today or a later day.</p>}
          {!confirmRelease ? (
            <button
              onClick={() => setConfirmRelease(true)}
              disabled={releasing || !startOk}
              className="w-full flex items-center justify-center gap-2 text-sm font-medium text-emerald-300 bg-emerald-500/10 border border-emerald-500/40 hover:border-emerald-500/60 disabled:opacity-60 px-3 py-2 rounded"
            >
              {releasing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
              Release {plural(approved.length, "text")}
            </button>
          ) : (
            <div className="flex gap-2">
              <button onClick={release} className="flex-1 text-sm font-medium text-emerald-200 bg-emerald-500/20 border border-emerald-500/50 px-3 py-2 rounded">
                Yes, release {plural(approved.length, "text")}, starting {startOk ? dayLabel(startDay) : ""}
              </button>
              <button onClick={() => setConfirmRelease(false)} className="text-sm text-zinc-400 border border-zinc-700 px-3 py-2 rounded">Cancel</button>
            </div>
          )}
          <p className="text-xs text-zinc-500 text-center">
            {startOk
              ? <>Nothing goes out before <span className="text-zinc-300">{dayLabel(startDay)}</span>. From then they go out over {plural(releaseDays, "day")}: at most 3 a day from each number, between 9:30 AM and 4:30 PM{startDay === data.today ? ", the first one at least 20 minutes from now" : ""}.</>
              : "Pick the day the texts should start going out."}
          </p>
        </div>
      )}
    </div>
  )
}
