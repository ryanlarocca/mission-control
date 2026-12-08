"use client"

import { useState, useEffect, useMemo } from "react"
import { Loader2, Search, ExternalLink } from "lucide-react"

// Warm owner review (2026-12-07). The January 2027 multifamily warm list:
// everyone who ever answered a mailer, one row each, with the 12-6 plan as a
// dashed suggestion. Ryan taps Cut / Cold / Warm / VIP (tap again to undo).
// Picks are only recorded here; the January rebuild carries them into the
// mailing list. API: /api/crms/warm-owners (table warm_owner_review).

type Pick = "cut" | "cold" | "warm" | "vip"
type Section = "vip" | "regular" | "missing" | "off" | "extra"
interface Row {
  ref: string
  num: number | null
  name: string | null
  section: Section
  phone: string | null
  email: string | null
  property: string | null
  mails_to: string | null
  on_title: string | null
  summary: string | null
  said: string | null
  question: string | null
  flag: string | null
  note: string | null
  tags: string[]
  big_list_ids: string[]
  group_name: string | null
  status: string | null
  suggestion: Pick | null
  why: string | null
  decision: Pick | null
  master?: { property: string; mails_to: string; owner: string | null; added_by_us: boolean }[]
  presort?: "cut" | "warm" | "call" | null
  presort_why?: string | null
  last_talk?: string | null
}

// Three-pile pre-sort (12-7, scripts/warm-owner-presort.mjs): Suggested cut /
// Suggested warm / Your call. "Warm" also needs a real conversation within the
// months setting; older ones fall to Your call. Suggestions only.
type Pile = "cut" | "warm" | "call"
const PILES: { key: Pile; label: string; ok: Pick; blurb: string }[] = [
  { key: "call", label: "Your call", ok: "cold", blurb: "Mixed or thin signals. Suggested Cold (no warm letter; the regular letter only if the building is on the January multifamily list)." },
  { key: "warm", label: "Suggested warm", ok: "warm", blurb: "Still the owner, mailing address confirmed, card not dead, and a real conversation within the cutoff." },
  { key: "cut", label: "Suggested cut", ok: "cut", blurb: "Card marked dead / junk / do-not-contact, sold after they called, listed, property outside our three counties, or nothing to mail to." },
]
const MONTHS = [6, 12, 18, 24, 36]
function pileOf(r: Row, cutoff: string): { pile: Pile; why: string } | null {
  if (!r.presort) return null
  if (r.presort === "warm" && !(r.last_talk && r.last_talk >= cutoff))
    return { pile: "call", why: `Cold unless you say otherwise: last real conversation ${r.last_talk ?? "unknown"}, older than the cutoff.` }
  return { pile: r.presort, why: r.presort_why ?? "" }
}

// Tags that mean "look at this one before the rebuild" (night audit 12-7 + his 12-6 calls).
const CHECK_TAGS = new Set(["Pick the address", "Also in the big list", "Open question", "Group looks wrong", "Suite-mate of #93", "Listed for sale", "Dropped 12-6"])
type View = Pile | "nomail" | "check" | Section | "all"
const VIEWS: { key: View; label: string; blurb: string }[] = [
  ...PILES.map(p => ({ key: p.key as View, label: p.label, blurb: p.blurb })),
  { key: "nomail", label: "No mailing address", blurb: "Warm owners we have no mailing address for (12-7). Four were just found on the master list (marked in the Why line). Each row has my recommendation; tap your pick." },
  { key: "check", label: "Check these", blurb: "Owners you took off (or kept) on 12-6 because the title showed another name, and from last night's audit: warm people who also have a big-list letter, owners taken off warm on 12-6 who got no letter at all, groups that look wrong, Ron, and the two suite-mates of #93." },
  { key: "vip", label: "VIP", blurb: "The VIP letters, written one at a time." },
  { key: "regular", label: "Warm letter", blurb: "On the 12-6 plan for a warm letter." },
  { key: "missing", label: "Found missing", blurb: "Answered a mailer but weren't on your sheet. Found 12-6." },
  { key: "off", label: "Off the letter", blurb: "On your sheet but not getting a warm letter on the 12-6 plan (not sellers, do-not-contact, passed, junk web forms…)." },
  { key: "all", label: "Everyone", blurb: "Every row." },
]
const PICKS: Pick[] = ["cut", "cold", "warm", "vip"]
const PICK_LABEL: Record<Pick, string> = { cut: "Cut", cold: "Cold", warm: "Warm", vip: "VIP" }
const PICK_ON: Record<Pick, string> = {
  cut: "bg-red-500/15 border-red-500/50 text-red-300",
  cold: "bg-sky-500/20 border-sky-500/60 text-sky-300",
  warm: "bg-emerald-500/20 border-emerald-500/60 text-emerald-300",
  vip: "bg-amber-500/20 border-amber-500/60 text-amber-300",
}
const PICK_SUGGESTED: Record<Pick, string> = {
  cut: "border-dashed border-red-500/40 text-red-400/80",
  cold: "border-dashed border-sky-500/50 text-sky-400/80",
  warm: "border-dashed border-emerald-500/50 text-emerald-400/80",
  vip: "border-dashed border-amber-500/50 text-amber-400/80",
}
const IDLE = "border-zinc-700 text-zinc-500 hover:text-zinc-300 hover:border-zinc-600"
const TAG_STYLE = (t: string) =>
  CHECK_TAGS.has(t) ? "border-amber-500/40 text-amber-300" :
  t === "Don't mail as is" || t === "No mailing address" ? "border-red-500/30 text-red-300/80" :
  "border-zinc-700 text-zinc-400"

export function WarmOwnerReview({ onToast }: { onToast: (msg: string) => void }) {
  const [rows, setRows] = useState<Row[]>([])
  const [preview, setPreview] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [view, setView] = useState<View>("call")
  const [months, setMonthsState] = useState(18)
  useEffect(() => { try { const m = Number(localStorage.getItem("warmOwnersMonths")); if (MONTHS.includes(m)) setMonthsState(m) } catch {} }, [])
  const setMonths = (m: number) => { setMonthsState(m); try { localStorage.setItem("warmOwnersMonths", String(m)) } catch {} }
  const cutoff = useMemo(() => new Date(Date.now() - months * 30.44 * 864e5).toISOString().slice(0, 10), [months])
  const [bulkBusy, setBulkBusy] = useState(false)
  const [onlyOpen, setOnlyOpen] = useState(false)
  const [query, setQuery] = useState("")

  useEffect(() => { load() }, [])

  async function load() {
    setLoading(true)
    setError(null)
    try {
      const res = await fetch("/api/crms/warm-owners", { cache: "no-store" })
      if (!res.ok) throw new Error()
      const data = await res.json()
      setRows(data.rows || [])
      setPreview(!!data.preview)
    } catch {
      setError("Could not load the warm owners.")
    } finally {
      setLoading(false)
    }
  }

  async function pick(row: Row, decision: Pick | null) {
    const before = row.decision
    setRows(rs => rs.map(r => (r.ref === row.ref ? { ...r, decision } : r)))
    try {
      const res = await fetch("/api/crms/warm-owners", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ref: row.ref, decision }),
      })
      if (!res.ok) throw new Error()
    } catch {
      setRows(rs => rs.map(r => (r.ref === row.ref ? { ...r, decision: before } : r)))
      onToast("Didn't save. Try again.")
    }
  }

  async function okAll(pile: (typeof PILES)[number]) {
    const refs = rows.filter(r => !r.decision && pileOf(r, cutoff)?.pile === pile.key).map(r => r.ref)
    if (!refs.length) return
    if (!window.confirm(`Mark all ${refs.length} in "${pile.label}" as ${PICK_LABEL[pile.ok]}? Rows you already picked stay as they are.`)) return
    setBulkBusy(true)
    try {
      const res = await fetch("/api/crms/warm-owners", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ refs, decision: pile.ok }) })
      const j = await res.json()
      if (!res.ok) throw new Error()
      const done = new Set<string>(j.refs ?? [])
      setRows(rs => rs.map(r => (done.has(r.ref) ? { ...r, decision: pile.ok } : r)))
      onToast(`${done.size} marked ${PICK_LABEL[pile.ok]}.`)
    } catch {
      onToast("Didn't save. Try again.")
    } finally {
      setBulkBusy(false)
    }
  }

  const inView = (r: Row, v: View) =>
    v === "call" || v === "warm" || v === "cut" ? !r.decision && pileOf(r, cutoff)?.pile === v :
    v === "all" ? true : v === "nomail" ? r.tags.includes("No mailing address") : v === "check" ? r.tags.some(t => CHECK_TAGS.has(t)) : r.section === v
  const counts = useMemo(() => {
    const c = {} as Record<View, number>
    for (const v of VIEWS) c[v.key] = rows.filter(r => inView(r, v.key)).length
    return c
  }, [rows, cutoff])
  const picked = useMemo(() => {
    const p: Record<Pick, number> = { cut: 0, cold: 0, warm: 0, vip: 0 }
    for (const r of rows) if (r.decision) p[r.decision]++
    return p
  }, [rows])
  const pickedCount = rows.filter(r => r.decision).length

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase()
    return rows.filter(r => {
      if (q) {
        const hay = `#${r.num ?? ""} ${r.name ?? ""} ${r.property ?? ""} ${r.mails_to ?? ""} ${r.on_title ?? ""} ${r.summary ?? ""} ${r.ref}`.toLowerCase()
        return hay.includes(q)
      }
      if (!inView(r, view)) return false
      if (onlyOpen && r.decision) return false
      return true
    })
  }, [rows, view, onlyOpen, query, cutoff])

  if (loading) return <div className="flex items-center gap-2 text-sm text-zinc-500 py-8"><Loader2 className="w-4 h-4 animate-spin" />Loading…</div>
  if (error) return <p className="text-sm text-red-400 py-8">{error}</p>

  const viewInfo = VIEWS.find(v => v.key === view)!

  return (
    <div className="space-y-3">
      {preview && (
        <p className="text-xs text-amber-300 bg-amber-500/10 border border-amber-500/30 rounded px-3 py-2">Preview from the local file: picks won't save until the table is set up.</p>
      )}

      <p className="text-xs text-zinc-400">
        <span className="text-red-300">Cut</span> = nothing goes to them ·{" "}
        <span className="text-sky-300">Cold</span> = the regular big-list letter ·{" "}
        <span className="text-emerald-300">Warm</span> = a warm letter ·{" "}
        <span className="text-amber-300">VIP</span> = written one at a time. Dashed button = my suggestion. Tap a name to open the card.
      </p>

      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="bg-zinc-800 border border-zinc-700 rounded px-2.5 py-1 text-zinc-300">{pickedCount} of {rows.length} picked</span>
        {PICKS.map(p => (
          <span key={p} className={`rounded px-2.5 py-1 border ${PICK_ON[p]}`}>{PICK_LABEL[p]} {picked[p]}</span>
        ))}
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
        {PILES.map(p => (
          <div key={p.key} className={`rounded border px-3 py-2 space-y-1.5 ${view === p.key && !query ? "border-zinc-500 bg-zinc-800/60" : "border-zinc-800"}`}>
            <button onClick={() => { setView(p.key); setQuery("") }} className="text-left w-full">
              <div className="text-sm text-zinc-100 font-medium">{p.label} <span className="text-zinc-400">{counts[p.key]}</span></div>
              <div className="text-[11px] text-zinc-500">not picked yet</div>
            </button>
            <button
              disabled={bulkBusy || preview || !counts[p.key]}
              onClick={() => okAll(p)}
              className={`text-xs px-2.5 py-1 rounded border disabled:opacity-40 ${PICK_ON[p.ok]}`}
            >
              OK all as {PICK_LABEL[p.ok]}
            </button>
          </div>
        ))}
      </div>
      <label className="flex items-center gap-1.5 text-xs text-zinc-400">
        Warm needs a real conversation within
        <select value={months} onChange={e => setMonths(Number(e.target.value))} className="bg-zinc-900 border border-zinc-700 rounded px-1.5 py-0.5 text-zinc-200">
          {MONTHS.map(m => <option key={m} value={m}>{m} months</option>)}
        </select>
      </label>

      <div className="flex flex-wrap gap-1.5">
        {VIEWS.filter(v => !PILES.some(p => p.key === v.key)).map(v => (
          <button
            key={v.key}
            onClick={() => { setView(v.key); setQuery("") }}
            className={`text-xs px-3 py-1.5 rounded border transition-colors ${view === v.key && !query ? "bg-zinc-700 border-zinc-500 text-zinc-100" : "border-zinc-700 text-zinc-400 hover:text-zinc-200"}`}
          >
            {v.label} <span className="text-zinc-500">{counts[v.key]}</span>
          </button>
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative flex-1 min-w-[180px]">
          <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-zinc-500" />
          <input
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder="Search names, streets, #numbers"
            className="w-full bg-zinc-900 border border-zinc-700 rounded pl-8 pr-3 py-1.5 text-sm text-zinc-200 placeholder:text-zinc-600"
          />
        </div>
        <label className="flex items-center gap-1.5 text-xs text-zinc-400">
          <input type="checkbox" checked={onlyOpen} onChange={e => setOnlyOpen(e.target.checked)} />
          Only not picked yet
        </label>
      </div>

      {!query && <p className="text-xs text-zinc-500">{viewInfo.blurb}</p>}

      <div className="divide-y divide-zinc-800 border border-zinc-800 rounded">
        {shown.map(r => {
          const label = r.name || "(no name)"
          const ps = pileOf(r, cutoff)
          const sugg: Pick | null = ps ? PILES.find(p => p.key === ps.pile)!.ok : r.suggestion
          const cardHref = r.phone ? `/leads?phone=${encodeURIComponent(r.phone)}` : null
          return (
            <div key={r.ref} className="px-3 py-3 flex flex-col lg:flex-row lg:items-start gap-2">
              <div className="flex-1 min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="text-xs text-zinc-500 tabular-nums">{r.num != null ? `#${r.num}` : r.ref}</span>
                  {cardHref ? (
                    <a href={cardHref} target="_blank" rel="noreferrer" className="text-sm font-medium text-zinc-100 hover:text-sky-300 inline-flex items-center gap-1">
                      {label}<ExternalLink className="w-3 h-3 text-zinc-500" />
                    </a>
                  ) : (
                    <span className="text-sm font-medium text-zinc-100">{label}</span>
                  )}
                  {!r.phone && r.email && <span className="text-xs text-zinc-500">{r.email}</span>}
                  {r.group_name && <span className="text-xs text-zinc-500">· {r.group_name}</span>}
                  {r.tags.map(t => (
                    <span key={t} className={`text-[10px] px-1.5 py-0.5 rounded border ${TAG_STYLE(t)}`}>{t}</span>
                  ))}
                </div>
                <p className="text-xs text-zinc-400">
                  <span className="text-zinc-500">Property:</span> {r.property || "?"}
                  <span className="text-zinc-600"> · </span>
                  <span className="text-zinc-500">Mails to:</span>{" "}
                  {r.master && r.master.length
                    ? Array.from(new Set(r.master.map(m => m.mails_to).filter(Boolean))).join(" · ") + " (master list)"
                    : r.tags.includes("No mailing address") ? "no mailing address" : r.mails_to || "no address on file"}
                  {r.on_title && <><span className="text-zinc-600"> · </span><span className="text-zinc-500">On title:</span> {r.on_title}</>}
                </p>
                {r.summary && <p className="text-xs text-zinc-200">{r.summary}</p>}
                {ps && <p className="text-xs text-emerald-200/90"><span className="text-zinc-500">{PILES.find(p => p.key === ps.pile)!.label}:</span> {ps.why}</p>}
                {r.why && <p className="text-[11px] text-zinc-500"><span>Earlier note:</span> {r.why}</p>}
                {r.said && <p className="text-xs text-zinc-500 italic line-clamp-2">&ldquo;{r.said}&rdquo;</p>}
                {r.question && <p className="text-xs text-amber-300/90"><span className="text-zinc-500">12-6 letter question:</span> {r.question}</p>}
                {r.flag && <p className="text-xs text-amber-300/90"><span className="text-zinc-500">12-6 sheet check:</span> {r.flag}</p>}
                {r.note && <p className="text-[11px] text-zinc-500">{r.note}</p>}
              </div>
              <div className="flex gap-1.5 shrink-0">
                {PICKS.map(p => {
                  const on = r.decision === p
                  const cls = on ? PICK_ON[p] : !r.decision && sugg === p ? PICK_SUGGESTED[p] : IDLE
                  return (
                    <button
                      key={p}
                      disabled={preview}
                      onClick={() => pick(r, on ? null : p)}
                      className={`text-xs px-3 py-1.5 rounded border transition-colors min-w-[52px] ${cls}`}
                    >
                      {PICK_LABEL[p]}
                    </button>
                  )
                })}
              </div>
            </div>
          )
        })}
        {shown.length === 0 && <p className="text-sm text-zinc-500 px-3 py-6">Nobody here.</p>}
      </div>
    </div>
  )
}
