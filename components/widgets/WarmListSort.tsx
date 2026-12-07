"use client"

import { useState, useEffect, useMemo } from "react"
import { Loader2, Search, CheckCheck } from "lucide-react"

// Warm list sort (2026-12-07). Agents found in info@ + ryan@ (mailbox search
// 12-6/12-7), each pre-sorted Warm / Cold / Cut with a one-line reason and
// cross-checked (card, cold list, do-not-email). Ryan taps one pick per row,
// or OKs a whole group's suggestion at once. Picks are only recorded here;
// adding people to the warm list / cold list is a separate step.
// API: /api/crms/warm-list (table warm_candidates).

type Pick = "warm" | "cold" | "cut"
type Suggestion = Pick | "done"
interface Row {
  id: string
  email: string
  name: string | null
  brokerage: string | null
  last_exchange: string | null
  kind: string | null
  said: string | null
  confidence: string | null
  suggestion: Suggestion
  reason: string | null
  flags: string[]
  card_ladder: string | null
  cold_status: string | null
  duplicate_of: string | null
  decision: Pick | null
  applied_at: string | null
}

const GROUPS: { key: Suggestion; label: string; blurb: string }[] = [
  { key: "warm", label: "Suggested warm", blurb: "Sent you a deal, worked one with you, or asked what you buy." },
  { key: "cold", label: "Suggested cold", blurb: "Thin or old history, or outside the South Bay. They stay on the cold email." },
  { key: "cut", label: "Suggested cut", blurb: "Said no, do-not-contact, let go, bounced, wholesalers, out of area, or a second email for the same person." },
  { key: "done", label: "Already warm", blurb: "Already A, B or C on a card. Nothing to do." },
]
const PICK_LABEL: Record<Pick, string> = { warm: "Warm", cold: "Cold", cut: "Cut" }
const PICK_ON: Record<Pick, string> = {
  warm: "bg-emerald-500/20 border-emerald-500/60 text-emerald-300",
  cold: "bg-sky-500/20 border-sky-500/60 text-sky-300",
  cut: "bg-red-500/15 border-red-500/50 text-red-300",
}
const PICK_SUGGESTED: Record<Pick, string> = {
  warm: "border-dashed border-emerald-500/50 text-emerald-400/80",
  cold: "border-dashed border-sky-500/50 text-sky-400/80",
  cut: "border-dashed border-red-500/40 text-red-400/80",
}
const IDLE = "border-zinc-700 text-zinc-500 hover:text-zinc-300 hover:border-zinc-600"
const PAGE = 100

export function WarmListSort({ onToast }: { onToast: (msg: string) => void }) {
  const [rows, setRows] = useState<Row[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [group, setGroup] = useState<Suggestion>("warm")
  const [onlyUnsorted, setOnlyUnsorted] = useState(false)
  const [query, setQuery] = useState("")
  const [visible, setVisible] = useState(PAGE)
  const [accepting, setAccepting] = useState(false)

  useEffect(() => { load() }, [])

  async function load() {
    setLoading(true)
    setError(null)
    try {
      const res = await fetch("/api/crms/warm-list", { cache: "no-store" })
      if (!res.ok) throw new Error()
      const data = await res.json()
      setRows(data.rows || [])
    } catch {
      setError("Could not load the warm list.")
    } finally {
      setLoading(false)
    }
  }

  async function pick(row: Row, decision: Pick | null) {
    const before = row.decision
    setRows(rs => rs.map(r => (r.id === row.id ? { ...r, decision } : r)))
    try {
      const res = await fetch("/api/crms/warm-list", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: row.id, decision }),
      })
      if (!res.ok) throw new Error()
    } catch {
      setRows(rs => rs.map(r => (r.id === row.id ? { ...r, decision: before } : r)))
      onToast("Didn't save. Try again.")
    }
  }

  async function acceptGroup(s: Pick) {
    setAccepting(true)
    try {
      const res = await fetch("/api/crms/warm-list", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "accept", suggestion: s }),
      })
      if (!res.ok) throw new Error()
      setRows(rs => rs.map(r => (r.suggestion === s && !r.decision ? { ...r, decision: s } : r)))
    } catch {
      onToast("Didn't save. Try again.")
    } finally {
      setAccepting(false)
    }
  }

  const counts = useMemo(() => {
    const c: Record<string, { all: number; unsorted: number }> = {}
    for (const g of GROUPS) c[g.key] = { all: 0, unsorted: 0 }
    for (const r of rows) {
      c[r.suggestion].all++
      if (!r.decision) c[r.suggestion].unsorted++
    }
    return c
  }, [rows])
  const picked = useMemo(() => {
    const p: Record<Pick, number> = { warm: 0, cold: 0, cut: 0 }
    for (const r of rows) if (r.decision) p[r.decision]++
    return p
  }, [rows])
  const toSort = rows.filter(r => r.suggestion !== "done")
  const sortedCount = toSort.filter(r => r.decision).length

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase()
    return rows.filter(r => {
      if (q) {
        const hay = `${r.name ?? ""} ${r.email} ${r.brokerage ?? ""} ${r.said ?? ""}`.toLowerCase()
        return hay.includes(q)
      }
      if (r.suggestion !== group) return false
      if (onlyUnsorted && r.decision) return false
      return true
    })
  }, [rows, group, onlyUnsorted, query])

  if (loading) return <div className="flex items-center gap-2 text-sm text-zinc-500 py-8"><Loader2 className="w-4 h-4 animate-spin" />Loading…</div>
  if (error) return <p className="text-sm text-red-400 py-8">{error}</p>

  const groupInfo = GROUPS.find(g => g.key === group)!
  const unsortedHere = counts[group]?.unsorted ?? 0

  return (
    <div className="space-y-3">
      {/* Progress */}
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="bg-zinc-800 border border-zinc-700 rounded px-2.5 py-1 text-zinc-300">{sortedCount} of {toSort.length} sorted</span>
        <span className="rounded px-2.5 py-1 border border-emerald-500/30 text-emerald-300">Warm {picked.warm}</span>
        <span className="rounded px-2.5 py-1 border border-sky-500/30 text-sky-300">Cold {picked.cold}</span>
        <span className="rounded px-2.5 py-1 border border-red-500/30 text-red-300">Cut {picked.cut}</span>
      </div>

      {/* Groups */}
      <div className="flex flex-wrap gap-1.5">
        {GROUPS.map(g => (
          <button
            key={g.key}
            onClick={() => { setGroup(g.key); setVisible(PAGE); setQuery("") }}
            className={`text-xs px-3 py-1.5 rounded border transition-colors ${group === g.key && !query ? "bg-zinc-700 border-zinc-500 text-zinc-100" : "border-zinc-700 text-zinc-400 hover:text-zinc-200"}`}
          >
            {g.label} <span className="text-zinc-500">{counts[g.key].all}</span>
          </button>
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative flex-1 min-w-[180px]">
          <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-zinc-500" />
          <input
            value={query}
            onChange={e => { setQuery(e.target.value); setVisible(PAGE) }}
            placeholder="Search all names, emails, brokerages"
            className="w-full bg-zinc-900 border border-zinc-700 rounded pl-8 pr-3 py-1.5 text-sm text-zinc-200 placeholder:text-zinc-600"
          />
        </div>
        {!query && group !== "done" && (
          <label className="flex items-center gap-1.5 text-xs text-zinc-400">
            <input type="checkbox" checked={onlyUnsorted} onChange={e => setOnlyUnsorted(e.target.checked)} />
            Only not sorted yet
          </label>
        )}
      </div>

      {!query && (
        <div className="flex flex-wrap items-center gap-3 bg-zinc-900/60 border border-zinc-800 rounded px-3 py-2">
          <p className="text-xs text-zinc-400 flex-1 min-w-[200px]">{groupInfo.blurb} Dashed button = my suggestion.</p>
          {group !== "done" && unsortedHere > 0 && (
            <button
              disabled={accepting}
              onClick={() => acceptGroup(group as Pick)}
              className="flex items-center gap-1.5 text-xs font-medium text-zinc-100 bg-zinc-700 hover:bg-zinc-600 border border-zinc-500 px-3 py-1.5 rounded disabled:opacity-50"
            >
              {accepting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <CheckCheck className="w-3.5 h-3.5" />}
              OK {unsortedHere === counts[group].all ? "all" : "the other"} {unsortedHere} as {PICK_LABEL[group as Pick]}
            </button>
          )}
        </div>
      )}

      {/* Rows */}
      <div className="divide-y divide-zinc-800 border border-zinc-800 rounded">
        {shown.slice(0, visible).map(r => (
          <div key={r.id} className="px-3 py-2.5 flex flex-col md:flex-row md:items-center gap-2">
            <div className="flex-1 min-w-0">
              <p className="text-sm text-zinc-100 truncate">
                {r.name || r.email}
                <span className="text-zinc-500 text-xs"> · {r.brokerage || "?"}{r.last_exchange ? ` · ${r.last_exchange.slice(0, 4)}` : ""}</span>
              </p>
              {r.said && <p className="text-xs text-zinc-400 line-clamp-2">{r.said}</p>}
              <p className="text-[11px] text-zinc-500 mt-0.5">
                <span className="text-zinc-300">{r.reason}</span>
                {r.flags.length > 0 && <> · {r.flags.join(" · ")}</>}
                <span className="text-zinc-600"> · {r.email}</span>
              </p>
            </div>
            {r.suggestion === "done" ? (
              <span className="text-xs text-zinc-500 shrink-0">Already on a card</span>
            ) : (
              <div className="flex gap-1.5 shrink-0">
                {(["warm", "cold", "cut"] as Pick[]).map(p => {
                  const on = r.decision === p
                  const cls = on ? PICK_ON[p] : !r.decision && r.suggestion === p ? PICK_SUGGESTED[p] : IDLE
                  return (
                    <button
                      key={p}
                      disabled={!!r.applied_at}
                      onClick={() => pick(r, on ? null : p)}
                      className={`text-xs px-3 py-1.5 rounded border transition-colors min-w-[56px] ${cls}`}
                    >
                      {PICK_LABEL[p]}
                    </button>
                  )
                })}
              </div>
            )}
          </div>
        ))}
        {shown.length === 0 && <p className="text-sm text-zinc-500 px-3 py-6">Nobody here.</p>}
      </div>
      {shown.length > visible && (
        <button onClick={() => setVisible(v => v + PAGE)} className="text-xs text-zinc-300 bg-zinc-800 border border-zinc-700 px-3 py-1.5 rounded">
          Show more ({shown.length - visible} left)
        </button>
      )}
    </div>
  )
}
