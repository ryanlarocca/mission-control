"use client"

import { useState, useEffect, useMemo } from "react"
import { Loader2, User, UserCheck, Wrench, TrendingUp, Home, Building2, Banknote, Mail, Phone, Search } from "lucide-react"
import type { LucideIcon } from "lucide-react"
import { INVESTOR_LADDER } from "@/lib/agentLadder"

// Cleanup = the ladder sorter (2026-12-05). Ryan goes through his contacts
// (agents first) and gives each one a rung with one tap, saved instantly
// (POST /api/crms/cleanup { id, ladder }):
//   A = call/text about monthly     B = call/text about every 60 days
//   C = warm email                  D = cold email
//   E = let go (off every list)     DNC = do not contact (existing status)
// The pick is recorded only — the daily queue still runs on the old tier.
// Tapping the active button again clears it.
//
// Investors (2026-12-09): the same sorter, opened on investors only
// (`only="Investor"`, Relationships → Investors, ?investors=1). They get no
// D (the cold email is written to agents), so A · B · C · Let go · DNC.
// C = warm: an email when the card has one (email always wins), else a text.
// Nothing is sent to an investor yet: the investor wording waits for Ryan.

type ContactType = "Agent" | "Personal" | "Vendor" | "PM" | "Investor" | "PrivateMoney" | "Seller"
type Rung = "A" | "B" | "C" | "D" | "E"
type ReachFilter = "all" | "email" | "phoneOnly"

interface CleanupContact {
  id: string
  name: string
  phone: string
  email: string | null
  tier: string
  type: ContactType
  lastContact: string
  notes: string
  dnc: boolean
  ladder: Rung | null
  /** set when the campaign cannot email this address: "bounced" | "bad address" | "blocked" */
  emailProblem?: string | null
}

const ALL_TYPES: ContactType[] = ["Agent", "Vendor", "Personal", "PM", "Investor", "PrivateMoney"]

const TYPE_LABEL: Record<ContactType, string> = {
  Agent: "Agents", Personal: "Personal", Vendor: "Vendors",
  PM: "PMs", Investor: "Investors", PrivateMoney: "Private Money", Seller: "Sellers",
}

const categoryColor: Record<ContactType, string> = {
  Agent: "text-violet-400", Personal: "text-pink-400", Vendor: "text-orange-400",
  Investor: "text-blue-400", PrivateMoney: "text-lime-400", Seller: "text-emerald-400", PM: "text-teal-400",
}

const categoryIcon: Record<ContactType, LucideIcon> = {
  Agent: UserCheck, Personal: User, Vendor: Wrench, Investor: TrendingUp,
  PrivateMoney: Banknote, Seller: Home, PM: Building2,
}

const RUNGS: { key: Rung; label: string; hint: string; active: string }[] = [
  { key: "A", label: "A",      hint: "monthly",    active: "bg-amber-500/15 border-amber-500/40 text-amber-400" },
  { key: "B", label: "B",      hint: "60 days",    active: "bg-blue-500/15 border-blue-500/40 text-blue-400" },
  { key: "C", label: "C",      hint: "warm",      active: "bg-emerald-500/15 border-emerald-500/40 text-emerald-400" },
  { key: "D", label: "D",      hint: "cold",      active: "bg-purple-500/15 border-purple-500/40 text-purple-400" },
  { key: "E", label: "Let go", hint: "out",  active: "bg-zinc-500/20 border-zinc-500/50 text-zinc-300" },
]

// Investors get every rung, D included (2026-12-10).
const INVESTOR_RUNGS = RUNGS.filter(r => INVESTOR_LADDER.includes(r.key))
const rungsFor = (t: ContactType) => (t === "Investor" ? INVESTOR_RUNGS : RUNGS)

const DNC_ACTIVE = "bg-red-500/15 border-red-500/40 text-red-400"
const IDLE = "border-zinc-700 text-zinc-500 hover:text-zinc-300 hover:border-zinc-600"
const PAGE_SIZE = 150

function coerceType(t: unknown): ContactType {
  return ALL_TYPES.includes(t as ContactType) ? (t as ContactType) : "Agent"
}

const hasEmail = (c: CleanupContact) => !!(c.email && c.email.trim())
const hasPhone = (c: CleanupContact) => c.phone.length === 10
const isSorted = (c: CleanupContact) => !!c.ladder || c.dnc

export function CleanupMode({ onToast, only }: { onToast: (msg: string) => void; only?: ContactType }) {
  const [contacts, setContacts] = useState<CleanupContact[]>([])
  const [loading, setLoading]   = useState(true)
  const [error, setError]       = useState<string | null>(null)
  const [savingIds, setSavingIds] = useState<Set<string>>(new Set())
  const [typeFilter, setTypeFilter] = useState<ContactType | "All">(only ?? "Agent")
  const [reach, setReach] = useState<ReachFilter>("all")
  const [rungFilter, setRungFilter] = useState<Rung | "DNC" | null>(null)
  const [query, setQuery] = useState("")
  // The one-type list (investors) is short: show everyone, not-sorted first.
  const [hideSorted, setHideSorted] = useState(!only)
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE)
  // Ids already sorted when the list loaded. "Hide sorted" filters on THIS
  // set, not the live pick, so a row tapped during the session stays visible
  // (mis-taps stay fixable) while earlier sessions' rows are hidden.
  const [sortedAtLoad, setSortedAtLoad] = useState<Set<string>>(new Set())

  useEffect(() => { load() }, []) // eslint-disable-line react-hooks/exhaustive-deps

  async function load() {
    setLoading(true)
    setError(null)
    try {
      const res = await fetch("/api/crms/cleanup", { cache: "no-store" })
      if (!res.ok) throw new Error()
      const data = await res.json()
      const loaded = (data.contacts || []).map((c: CleanupContact & { category?: string }) => ({
        ...c,
        type: coerceType(c.type ?? c.category),
        phone: c.phone ?? "",
        notes: c.notes ?? "",
        ladder: c.ladder ?? null,
      })) as CleanupContact[]
      setContacts(loaded)
      setSortedAtLoad(new Set(loaded.filter(isSorted).map(c => c.id)))
      setVisibleCount(PAGE_SIZE)
    } catch {
      setError("Could not load the list — check the database connection.")
    } finally {
      setLoading(false)
    }
  }

  async function save(contact: CleanupContact, next: CleanupContact, body: Record<string, unknown>) {
    if (savingIds.has(contact.id)) return
    setSavingIds(s => new Set(s).add(contact.id))
    setContacts(cs => cs.map(c => (c.id === contact.id ? next : c)))
    try {
      const res = await fetch("/api/crms/cleanup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: contact.id, ...body }),
      })
      if (!res.ok) throw new Error()
    } catch {
      setContacts(cs => cs.map(c => (c.id === contact.id ? contact : c)))
      onToast(`Couldn't save ${contact.name} — try again`)
    } finally {
      setSavingIds(s => { const n = new Set(s); n.delete(contact.id); return n })
    }
  }

  // Tapping the current rung again clears it. A–D on a do-not-contact card
  // brings it back (the server does the same).
  function handleRung(c: CleanupContact, rung: Rung) {
    const ladder = c.ladder === rung ? null : rung
    save(c, { ...c, ladder, dnc: ladder && ladder !== "E" ? false : c.dnc }, { ladder })
  }

  // DNC on = do not contact, no rung. DNC off = back to active, unsorted.
  function handleDnc(c: CleanupContact) {
    if (c.dnc) save(c, { ...c, dnc: false }, { verdict: "undo" })
    else save(c, { ...c, dnc: true, ladder: null }, { verdict: "never" })
  }

  const inType = useMemo(
    () => contacts.filter(c => typeFilter === "All" || c.type === typeFilter),
    [contacts, typeFilter],
  )

  const counts = useMemo(() => {
    const n = { total: inType.length, email: 0, phoneOnly: 0, unsorted: 0, dnc: 0, cNoEmail: 0, A: 0, B: 0, C: 0, D: 0, E: 0 }
    for (const c of inType) {
      if (hasEmail(c)) n.email++
      else if (hasPhone(c)) n.phoneOnly++
      if (c.dnc) n.dnc++
      else if (c.ladder) {
        n[c.ladder]++
        if (c.ladder === "C" && !hasEmail(c)) n.cNoEmail++
      } else n.unsorted++
    }
    return n
  }, [inType])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    const out = inType.filter(c => {
      if (reach === "email" && !hasEmail(c)) return false
      if (reach === "phoneOnly" && (hasEmail(c) || !hasPhone(c))) return false
      if (q) return c.name.toLowerCase().includes(q) // search looks at everyone, sorted or not
      if (rungFilter) return rungFilter === "DNC" ? c.dnc : !c.dnc && c.ladder === rungFilter
      if (hideSorted && sortedAtLoad.has(c.id)) return false
      return true
    })
    // Never-sorted first (by who was sorted when the list loaded, so a row
    // doesn't jump away the moment it's tapped); the API order inside each.
    if (!only) return out
    return [...out.filter(c => !sortedAtLoad.has(c.id)), ...out.filter(c => sortedAtLoad.has(c.id))]
  }, [inType, reach, query, rungFilter, hideSorted, sortedAtLoad, only])

  const visible = filtered.slice(0, visibleCount)
  const sorted = counts.total - counts.unsorted
  const progressPct = counts.total > 0 ? Math.round((sorted / counts.total) * 100) : 0
  // What the phone list costs: A about monthly, B about every 60 days.
  const callsPerWeek = Math.round((counts.A / 4.3 + counts.B / 8.6) * 10) / 10

  if (loading) {
    return (
      <div className="flex items-center justify-center py-16 gap-2">
        <Loader2 className="w-4 h-4 text-zinc-500 animate-spin" />
        <span className="text-sm text-zinc-500">Loading everyone…</span>
      </div>
    )
  }

  if (error) {
    return (
      <div className="text-center py-16 space-y-2">
        <p className="text-sm text-red-400">{error}</p>
        <button onClick={load} className="text-xs text-zinc-400 hover:text-zinc-200 underline">Retry</button>
      </div>
    )
  }

  const chip = (on: boolean) =>
    `text-xs px-2.5 py-1.5 rounded border transition-colors ${
      on ? "bg-zinc-800 border-zinc-600 text-zinc-200" : "border-zinc-800 text-zinc-500 hover:text-zinc-300 hover:border-zinc-600"
    }`

  const allTally: { key: Rung | "DNC"; label: string; n: number }[] = [
    { key: "A", label: "A", n: counts.A },
    { key: "B", label: "B", n: counts.B },
    { key: "C", label: "C", n: counts.C },
    { key: "D", label: "D", n: counts.D },
    { key: "E", label: "Let go", n: counts.E },
    { key: "DNC", label: "DNC", n: counts.dnc },
  ]
  const tally = allTally.filter(t => !(typeFilter === "Investor" && t.key === "D" && t.n === 0))
  // Investors on C: who would get an email (email always wins) and who a text.
  const investorC = typeFilter === "Investor"
    ? inType.filter(c => !c.dnc && c.ladder === "C").reduce((m, c) => (hasEmail(c) ? m.email++ : hasPhone(c) ? m.text++ : m.none++, m), { email: 0, text: 0, none: 0 })
    : null

  return (
    <div className="space-y-3">

      {/* Inventory + progress */}
      <div className="bg-zinc-900 border border-zinc-800 rounded-lg px-3 py-2.5 space-y-2">
        <div className="flex items-center justify-between text-xs gap-2 flex-wrap">
          <span className="text-zinc-300 font-medium">
            {counts.total} {typeFilter === "All" ? "people" : TYPE_LABEL[typeFilter].toLowerCase()}
            <span className="text-zinc-500 font-normal"> · {counts.email} with email · {counts.phoneOnly} phone only</span>
          </span>
          <span className="text-zinc-500">{sorted} sorted · {counts.unsorted} to go</span>
        </div>
        <div className="h-1.5 bg-zinc-800 rounded overflow-hidden">
          <div className="h-full bg-purple-500 transition-all" style={{ width: `${progressPct}%` }} />
        </div>
        <div className="flex items-center gap-1.5 flex-wrap">
          {tally.map(t => (
            <button
              key={t.key}
              onClick={() => { setRungFilter(f => (f === t.key ? null : t.key)); setVisibleCount(PAGE_SIZE) }}
              className={chip(rungFilter === t.key)}
              title={`Show ${t.label}`}
            >
              {t.label} <span className="font-semibold text-zinc-200">{t.n}</span>
            </button>
          ))}
        </div>
        {investorC && (
          <p className="text-xs text-zinc-500">
            C = warm: an email when we have one, otherwise a text.
            {" "}On C now: <span className="text-zinc-300 font-medium">{investorC.email}</span> by email · <span className="text-zinc-300 font-medium">{investorC.text}</span> by text
            {investorC.none > 0 && <> · {investorC.none} with no email or phone</>}.
            {" "}<span className="text-amber-400/90">Nothing goes out yet — the investor message needs your OK first.</span>
          </p>
        )}
        <p className="text-xs text-zinc-600">
          A + B = about <span className="text-zinc-400 font-medium">{callsPerWeek}</span> calls a week
          {counts.cNoEmail > 0 && !investorC && (
            <> · <span className="text-zinc-400 font-medium">{counts.cNoEmail}</span> on C with no email</>
          )}
        </p>
      </div>

      {/* Filters */}
      {!only && <div className="flex items-center gap-1.5 flex-wrap">
        {(["Agent", "Vendor", "Investor", "PM", "PrivateMoney", "Personal", "All"] as (ContactType | "All")[]).map(t => (
          <button key={t} onClick={() => { setTypeFilter(t); setVisibleCount(PAGE_SIZE) }} className={chip(typeFilter === t)}>
            {t === "All" ? "All" : TYPE_LABEL[t]}
          </button>
        ))}
      </div>}
      <div className="flex items-center gap-1.5 flex-wrap">
        {([["all", "Everyone"], ["email", "Has email"], ["phoneOnly", "Phone only"]] as [ReachFilter, string][]).map(([k, label]) => (
          <button key={k} onClick={() => { setReach(k); setVisibleCount(PAGE_SIZE) }} className={chip(reach === k)}>
            {label}
          </button>
        ))}
        <button onClick={() => { setHideSorted(h => !h); setVisibleCount(PAGE_SIZE) }} className={`ml-auto ${chip(hideSorted)}`}>
          Hide sorted
        </button>
      </div>
      <div className="relative">
        <Search className="w-3.5 h-3.5 text-zinc-600 absolute left-2.5 top-1/2 -translate-y-1/2" />
        <input
          value={query}
          onChange={e => { setQuery(e.target.value); setVisibleCount(PAGE_SIZE) }}
          placeholder="Find someone by name"
          className="w-full bg-zinc-900 border border-zinc-800 focus:border-zinc-600 outline-none rounded-lg pl-8 pr-3 py-2 text-base md:text-xs text-zinc-200 placeholder:text-zinc-600"
        />
      </div>

      {/* Rows */}
      <div className="bg-zinc-900 border border-zinc-800 rounded-lg divide-y divide-zinc-800/70">
        {visible.length === 0 ? (
          <p className="text-xs text-zinc-600 px-3 py-4">
            {inType.length > 0 ? "Nobody matches — try turning off Hide sorted" : "No contacts"}
          </p>
        ) : (
          visible.map(c => {
            const Icon = categoryIcon[c.type] ?? User
            const saving = savingIds.has(c.id)
            const email = hasEmail(c)
            const phone = hasPhone(c)
            return (
              <div key={c.id} className="px-3 py-2.5 space-y-2">
                <div className="flex items-center gap-1.5 min-w-0">
                  <Icon className={`w-3.5 h-3.5 shrink-0 ${categoryColor[c.type] ?? "text-zinc-400"}`} />
                  <span className={`text-sm font-medium truncate flex-1 min-w-0 ${c.dnc ? "text-zinc-500" : "text-zinc-100"}`}>
                    {c.name}
                  </span>
                  <span
                    className={`flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded-full border shrink-0 leading-none ${
                      email ? "bg-emerald-500/10 border-emerald-500/30 text-emerald-400" : "border-zinc-700 text-zinc-600"
                    }`}
                  >
                    <Mail className="w-3 h-3" />{email ? "email" : "no email"}
                  </span>
                  <span
                    className={`flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded-full border shrink-0 leading-none ${
                      phone ? "bg-sky-500/10 border-sky-500/30 text-sky-400" : "border-zinc-700 text-zinc-600"
                    }`}
                  >
                    <Phone className="w-3 h-3" />{phone ? "phone" : "no phone"}
                  </span>
                </div>
                <p className="text-[11px] text-zinc-500">
                  Last contact: <span className="text-zinc-400">{c.lastContact}</span>
                  <span className="text-zinc-700"> · </span>old tier {c.tier}
                  {email && <><span className="text-zinc-700"> · </span><span className="text-zinc-400 break-all">{c.email}</span></>}
                  {email && c.emailProblem && <span className="ml-1.5 text-[10px] font-semibold px-1.5 py-0.5 rounded border border-red-900/60 bg-red-950/40 text-red-300" title="The campaign cannot email this address. Fix the email on the card, or let them go.">email {c.emailProblem}</span>}
                </p>
                {c.notes && <p className="text-[11px] text-zinc-500 line-clamp-3 whitespace-pre-line">{c.notes}</p>}
                <div className="flex gap-1.5">
                  {rungsFor(c.type).map(r => (
                    <button
                      key={r.key}
                      onClick={() => handleRung(c, r.key)}
                      disabled={saving}
                      className={`flex-1 min-w-0 py-1.5 rounded border transition-colors disabled:opacity-50 ${
                        !c.dnc && c.ladder === r.key ? r.active : IDLE
                      }`}
                    >
                      <span className="block text-xs font-semibold leading-tight">{r.label}</span>
                      <span className="block text-[9px] leading-tight opacity-80 truncate px-0.5">{r.hint}</span>
                    </button>
                  ))}
                  <button
                    onClick={() => handleDnc(c)}
                    disabled={saving}
                    className={`shrink-0 px-2 py-1.5 rounded border transition-colors disabled:opacity-50 ${c.dnc ? DNC_ACTIVE : IDLE}`}
                  >
                    <span className="block text-xs font-semibold leading-tight">DNC</span>
                    <span className="block text-[9px] leading-tight opacity-80">never</span>
                  </button>
                </div>
                {!c.dnc && c.ladder === "C" && c.type === "Investor" && (
                  <p className="text-[11px] text-amber-400/80">
                    {email ? "On C — gets the email" : phone ? "On C — gets a text (no email on the card)" : "On C — no email or phone, nothing can reach them"}
                    {(email || phone) && " once you OK the investor message"}
                  </p>
                )}
                {!c.dnc && c.ladder === "C" && c.type !== "Investor" && !email && (
                  <p className="text-[11px] text-amber-400/80">On C with no email — held on a separate list until we decide how to reach them.</p>
                )}
              </div>
            )
          })
        )}
      </div>

      {filtered.length > visibleCount && (
        <button
          onClick={() => setVisibleCount(n => n + PAGE_SIZE)}
          className="w-full text-xs text-zinc-400 hover:text-zinc-200 bg-zinc-900 border border-zinc-800 hover:border-zinc-600 rounded-lg py-2.5 transition-colors"
        >
          Show {Math.min(PAGE_SIZE, filtered.length - visibleCount)} more
        </button>
      )}
    </div>
  )
}
