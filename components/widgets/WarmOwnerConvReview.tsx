"use client"

import { useEffect, useMemo, useState } from "react"
import { Loader2, Search, ExternalLink } from "lucide-react"

// Warm owners: conversation review (2026-12-07). A SEPARATE list: helpers read
// every person's whole card (texts, call transcripts, notes, county data) and
// suggested VIP / Warm / Cold / Cut with the quote that decided it. Read-only
// suggestions, shown next to Ryan's own pick and the Warm owners page's
// suggestion. API: /api/crms/warm-owners/conversation.

type Pick = "vip" | "warm" | "cold" | "cut"
interface Row {
  ref: string
  num: number | null
  name: string | null
  phone: string | null
  email: string | null
  property: string | null
  mails_to: string | null
  pick: Pick
  reason: string | null
  quote: string | null
  quote_src: string | null
  unsure: boolean
  needs_address: boolean
  locked_at: string | null
  your_pick: Pick | null
  page_suggestion: string | null
}
type Group = Pick | "unsure" | "differs" | "all"
const GROUPS: { key: Group; label: string; blurb: string }[] = [
  { key: "vip", label: "VIP", blurb: "Real back-and-forth plus a price, timeline, offer not refused, or a personal connection." },
  { key: "warm", label: "Warm", blurb: "A real conversation about selling that wasn't a no; nothing since says no, sold or stop." },
  { key: "cold", label: "Cold", blurb: "Responded but never really talked, or a polite \"not now\". No warm letter." },
  { key: "cut", label: "Cut", blurb: "Said sold / listed / stop, county shows sold after they called, not the owner, junk, or outside our three counties." },
  { key: "unsure", label: "Unsure", blurb: "The helper wasn't sure: thin or conflicting evidence. These are the ones worth your eyes." },
  { key: "differs", label: "Differs from your pick", blurb: "You already picked these on the Warm owners page and the helper picked something else." },
  { key: "all", label: "Everyone", blurb: "All 219." },
]
const LABEL: Record<string, string> = { vip: "VIP", warm: "Warm", cold: "Cold", cut: "Cut", call: "Your call" }
const CHIP: Record<Pick, string> = {
  cut: "bg-red-500/15 border-red-500/50 text-red-300",
  cold: "bg-sky-500/20 border-sky-500/60 text-sky-300",
  warm: "bg-emerald-500/20 border-emerald-500/60 text-emerald-300",
  vip: "bg-amber-500/20 border-amber-500/60 text-amber-300",
}

export function WarmOwnerConvReview() {
  const [rows, setRows] = useState<Row[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [group, setGroup] = useState<Group>("unsure")
  const [query, setQuery] = useState("")

  useEffect(() => {
    fetch("/api/crms/warm-owners/conversation", { cache: "no-store" })
      .then(r => r.json())
      .then(j => { if (j.error) setError(j.error); else setRows(j.rows ?? []) })
      .catch(() => setError("Could not load the conversation review."))
      .finally(() => setLoading(false))
  }, [])

  const inGroup = (r: Row, g: Group) =>
    g === "all" ? true : g === "unsure" ? r.unsure : g === "differs" ? !!r.your_pick && r.your_pick !== r.pick : !r.unsure && r.pick === g
  const counts = useMemo(() => Object.fromEntries(GROUPS.map(g => [g.key, rows.filter(r => inGroup(r, g.key)).length])) as Record<Group, number>, [rows])
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase()
    return rows.filter(r => q
      ? `#${r.num ?? ""} ${r.name ?? ""} ${r.property ?? ""} ${r.reason ?? ""} ${r.quote ?? ""}`.toLowerCase().includes(q)
      : inGroup(r, group))
  }, [rows, group, query])

  if (loading) return <div className="flex items-center gap-2 text-sm text-zinc-500 py-8"><Loader2 className="w-4 h-4 animate-spin" />Loading…</div>
  if (error) return <p className="text-sm text-red-400 py-8">{error}</p>
  if (!rows.length) return <p className="text-sm text-zinc-500 py-8">The review hasn't been loaded yet.</p>

  const locked = rows.filter(r => r.locked_at).length
  return (
    <div className="space-y-3">
      {locked > 0 && (
        <p className="text-xs rounded-md border border-emerald-500/40 bg-emerald-500/10 text-emerald-300 px-3 py-2">
          Locked: the {locked} VIP + Warm here are your final January 2027 warm list (12-7). They won&apos;t change unless you say so.
        </p>
      )}
      <p className="text-xs text-zinc-400">
        A separate list: a helper read each person&apos;s whole card (texts, calls, your notes, county data) and picked one. Suggestions only. Your picks on the Warm owners page are not changed. Tap a name to open the card.
      </p>
      <div className="flex flex-wrap gap-1.5">
        {GROUPS.map(g => (
          <button
            key={g.key}
            onClick={() => { setGroup(g.key); setQuery("") }}
            className={`text-xs px-3 py-1.5 rounded border transition-colors ${group === g.key && !query ? "bg-zinc-700 border-zinc-500 text-zinc-100" : "border-zinc-700 text-zinc-400 hover:text-zinc-200"}`}
          >
            {g.label} <span className="text-zinc-500">{counts[g.key]}</span>
          </button>
        ))}
      </div>
      <div className="relative">
        <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-zinc-500" />
        <input value={query} onChange={e => setQuery(e.target.value)} placeholder="Search names, streets, #numbers, words they said"
          className="w-full bg-zinc-900 border border-zinc-700 rounded pl-8 pr-3 py-1.5 text-sm text-zinc-200 placeholder:text-zinc-600" />
      </div>
      {!query && <p className="text-xs text-zinc-500">{GROUPS.find(g => g.key === group)!.blurb}</p>}
      <div className="divide-y divide-zinc-800 border border-zinc-800 rounded">
        {shown.map(r => {
          const href = r.phone ? `/leads?phone=${encodeURIComponent(r.phone)}` : null
          return (
            <div key={r.ref} className="px-3 py-3 space-y-1">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="text-xs text-zinc-500 tabular-nums">{r.num != null ? `#${r.num}` : r.ref}</span>
                {href
                  ? <a href={href} target="_blank" rel="noreferrer" className="text-sm font-medium text-zinc-100 hover:text-sky-300 inline-flex items-center gap-1">{r.name || "(no name)"}<ExternalLink className="w-3 h-3 text-zinc-500" /></a>
                  : <span className="text-sm font-medium text-zinc-100">{r.name || "(no name)"}</span>}
                {!r.phone && r.email && <span className="text-xs text-zinc-500">{r.email}</span>}
                <span className={`text-[11px] px-2 py-0.5 rounded border ${CHIP[r.pick]}`}>Helper: {LABEL[r.pick]}</span>
                {r.unsure && <span className="text-[10px] px-1.5 py-0.5 rounded border border-amber-500/40 text-amber-300">unsure</span>}
                {r.needs_address && <span className="text-[10px] px-1.5 py-0.5 rounded border border-red-500/30 text-red-300/80">needs address</span>}
                {r.your_pick && <span className={`text-[11px] ${r.your_pick === r.pick ? "text-zinc-500" : "text-amber-300"}`}>· your pick: {LABEL[r.your_pick]}</span>}
                {r.page_suggestion && r.page_suggestion !== r.pick && <span className="text-[11px] text-zinc-500">· Warm owners page suggested: {LABEL[r.page_suggestion] ?? r.page_suggestion}</span>}
              </div>
              <p className="text-xs text-zinc-400"><span className="text-zinc-500">Property:</span> {r.property || "?"}<span className="text-zinc-600"> · </span><span className="text-zinc-500">Mails to:</span> {r.mails_to || "no mailing address"}</p>
              {r.reason && <p className="text-xs text-zinc-200">{r.reason}</p>}
              {r.quote && <p className="text-xs text-zinc-400 italic">&ldquo;{r.quote}&rdquo;{r.quote_src && <span className="not-italic text-zinc-600"> — {r.quote_src}</span>}</p>}
            </div>
          )
        })}
        {shown.length === 0 && <p className="text-sm text-zinc-500 px-3 py-6">Nobody here.</p>}
      </div>
    </div>
  )
}
