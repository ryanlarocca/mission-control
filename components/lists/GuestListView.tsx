"use client"

import { useCallback, useEffect, useState, type FormEvent } from "react"
import { Check, Loader2, Phone, X } from "lucide-react"
import { cn } from "@/lib/utils"
import { handleSessionExpired } from "@/lib/session-expired"

// Guest lists (2026-12-04): names down the page, three taps each —
// Called, Confirmed, Out. Main list on top, subs below. Confirmed and Out
// are exclusive (the API clears the other). Data: /api/lists.

type Person = {
  id: string
  list_key: string
  name: string
  is_sub: boolean
  sort: number
  called: boolean
  confirmed: boolean
  is_out: boolean
  note: string | null
}

type Flag = "called" | "confirmed" | "is_out"

const LISTS: Record<string, { title: string; when: string; seats?: number }> = {
  "birthday-2026": {
    title: "Birthday dinner",
    when: "Sat Dec 19, 2026 · 7 PM · Kyoto Palace, Campbell · bar after",
    seats: 10,
  },
}

async function api<T>(method: string, url: string, body?: unknown): Promise<T | null> {
  const res = await fetch(url, {
    method,
    cache: "no-store",
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
  if (handleSessionExpired(res)) return null
  const data = await res.json().catch(() => null)
  if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`)
  return data as T
}

export function GuestListView({ listKey }: { listKey: string }) {
  const meta = LISTS[listKey] ?? { title: listKey, when: "" }
  const [people, setPeople] = useState<Person[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [draft, setDraft] = useState("")
  const [draftSub, setDraftSub] = useState(false)

  const load = useCallback(async () => {
    try {
      const d = await api<{ people: Person[] }>("GET", `/api/lists?list=${encodeURIComponent(listKey)}`)
      if (d) setPeople(d.people)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [listKey])

  useEffect(() => {
    load()
  }, [load])

  async function toggle(p: Person, flag: Flag) {
    const next = !p[flag]
    const optimistic: Person = { ...p, [flag]: next }
    if (flag === "confirmed" && next) optimistic.is_out = false
    if (flag === "is_out" && next) optimistic.confirmed = false
    setPeople((list) => list?.map((x) => (x.id === p.id ? optimistic : x)) ?? list)
    try {
      const d = await api<{ person: Person }>("PATCH", "/api/lists", { id: p.id, [flag]: next })
      if (d) setPeople((list) => list?.map((x) => (x.id === p.id ? d.person : x)) ?? list)
      setError(null)
    } catch (e) {
      setPeople((list) => list?.map((x) => (x.id === p.id ? p : x)) ?? list)
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  async function add(e: FormEvent) {
    e.preventDefault()
    const name = draft.trim()
    if (!name) return
    try {
      const d = await api<{ person: Person }>("POST", "/api/lists", { list: listKey, name, is_sub: draftSub })
      if (d) setPeople((list) => [...(list ?? []), d.person])
      setDraft("")
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  async function remove(p: Person) {
    if (!window.confirm(`Take ${p.name} off the list?`)) return
    try {
      await api("DELETE", `/api/lists?id=${p.id}`)
      setPeople((list) => list?.filter((x) => x.id !== p.id) ?? list)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const main = (people ?? []).filter((p) => !p.is_sub)
  const subs = (people ?? []).filter((p) => p.is_sub)
  const confirmed = (people ?? []).filter((p) => p.confirmed).length
  const out = (people ?? []).filter((p) => p.is_out).length
  const called = (people ?? []).filter((p) => p.called).length

  return (
    <div className="mx-auto max-w-xl text-zinc-100">
      <h1 className="text-xl font-semibold">{meta.title}</h1>
      {meta.when && <p className="mt-0.5 text-sm text-zinc-400">{meta.when}</p>}

      {people && (
        <div className="mt-3 flex gap-2 text-sm">
          <Stat label="Confirmed" value={meta.seats ? `${confirmed} / ${meta.seats}` : String(confirmed)} tone="green" />
          <Stat label="Called" value={String(called)} tone="blue" />
          <Stat label="Out" value={String(out)} tone="red" />
        </div>
      )}

      {error && <p className="mt-3 rounded-md bg-red-950/60 px-3 py-2 text-sm text-red-300">{error}</p>}

      {!people && !error && (
        <div className="mt-8 flex justify-center text-zinc-500">
          <Loader2 className="h-5 w-5 animate-spin" />
        </div>
      )}

      {people && (
        <>
          <Section title="The table" people={main} onToggle={toggle} onRemove={remove} />
          <Section title="Subs" people={subs} onToggle={toggle} onRemove={remove} />

          <form onSubmit={add} className="mt-6 flex items-center gap-2">
            <input
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder="Add a name"
              className="min-w-0 flex-1 rounded-md border border-zinc-800 bg-zinc-900 px-3 py-2 text-sm outline-none focus:border-zinc-600"
            />
            <label className="flex items-center gap-1 text-xs text-zinc-400">
              <input type="checkbox" checked={draftSub} onChange={(e) => setDraftSub(e.target.checked)} />
              sub
            </label>
            <button type="submit" className="rounded-md bg-zinc-800 px-3 py-2 text-sm hover:bg-zinc-700">
              Add
            </button>
          </form>
        </>
      )}
    </div>
  )
}

function Stat({ label, value, tone }: { label: string; value: string; tone: "green" | "blue" | "red" }) {
  return (
    <div
      className={cn(
        "flex-1 rounded-md border px-3 py-2",
        tone === "green" && "border-emerald-900 bg-emerald-950/40",
        tone === "blue" && "border-sky-900 bg-sky-950/40",
        tone === "red" && "border-red-900 bg-red-950/40",
      )}
    >
      <div className="text-lg font-semibold leading-tight">{value}</div>
      <div className="text-xs text-zinc-400">{label}</div>
    </div>
  )
}

function Section({
  title,
  people,
  onToggle,
  onRemove,
}: {
  title: string
  people: Person[]
  onToggle: (p: Person, f: Flag) => void
  onRemove: (p: Person) => void
}) {
  if (!people.length) return null
  return (
    <section className="mt-6">
      <h2 className="mb-2 text-xs font-medium uppercase tracking-wide text-zinc-500">{title}</h2>
      <ul className="divide-y divide-zinc-800 rounded-lg border border-zinc-800 bg-zinc-900/60">
        {people.map((p) => (
          <li key={p.id} className="flex items-center gap-2 px-3 py-2.5">
            <button
              type="button"
              onClick={() => onRemove(p)}
              className={cn(
                "min-w-0 flex-1 truncate text-left text-[15px]",
                p.is_out && "text-zinc-500 line-through",
                p.confirmed && "text-emerald-300",
              )}
              title="Tap to remove"
            >
              {p.name}
            </button>
            <Tap on={p.called} onClick={() => onToggle(p, "called")} tone="blue" label="Called">
              <Phone className="h-3.5 w-3.5" />
            </Tap>
            <Tap on={p.confirmed} onClick={() => onToggle(p, "confirmed")} tone="green" label="In">
              <Check className="h-3.5 w-3.5" />
            </Tap>
            <Tap on={p.is_out} onClick={() => onToggle(p, "is_out")} tone="red" label="Out">
              <X className="h-3.5 w-3.5" />
            </Tap>
          </li>
        ))}
      </ul>
    </section>
  )
}

function Tap({
  on,
  onClick,
  tone,
  label,
  children,
}: {
  on: boolean
  onClick: () => void
  tone: "green" | "blue" | "red"
  label: string
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={on}
      className={cn(
        "flex items-center gap-1 rounded-full border px-2.5 py-1.5 text-xs transition-colors",
        !on && "border-zinc-700 text-zinc-500",
        on && tone === "blue" && "border-sky-500 bg-sky-500/20 text-sky-200",
        on && tone === "green" && "border-emerald-500 bg-emerald-500/20 text-emerald-200",
        on && tone === "red" && "border-red-500 bg-red-500/20 text-red-200",
      )}
    >
      {children}
      {label}
    </button>
  )
}
