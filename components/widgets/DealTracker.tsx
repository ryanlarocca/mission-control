"use client"

// Deals section (2026-11-30) — Relationships tab, above the Pinned box.
// Deals the owner is working with agents / wholesalers / contacts, grouped by
// whose move it is. Talks to /api/deal-tracker (Task 1 contract in
// briefs/BRIEF_deal-tracker-build_2026-11-30.md). Types are local on purpose:
// this file must not import lib/dealTracker (built in parallel).

import { useCallback, useEffect, useRef, useState } from "react"
import { ChevronDown, ChevronRight, Phone, Mail, MessageSquare, Users, Plus, MoreHorizontal, RefreshCw } from "lucide-react"

// ── Types (match the brief's tracked_deals columns + relationship_name, days) ──
export type DealChannel = "cell" | "cell_group" | "email" | "line"
export type DealState = "your_move" | "their_move" | "paused" | "passed" | "dead" | "contract"

export interface Deal {
  id: string
  address: string
  relationship_id: string | null
  relationship_name?: string | null
  contact_name: string
  contact_phone?: string | null
  contact_email?: string | null
  channel: DealChannel
  ask_price: number | null
  my_price: number | null
  price_note: string | null
  state: DealState
  clock_at: string
  last_msg_at: string | null
  last_msg_from: "ryan" | "them" | null
  last_msg_text: string | null
  nudge_draft: string | null
  paused_until: string | null
  notes: string | null
  days: number
}

export interface DealsResponse {
  yourMove: Deal[]
  theirMove: Deal[]
  paused: Deal[]
  recentClosed: Deal[]
}

export interface PassedBefore {
  passed_at: string
  passed_price: number | null
  contact_name: string
}

type MenuAction = "pause" | "pass" | "call" | "dead" | "contract"

const EMPTY: DealsResponse = { yourMove: [], theirMove: [], paused: [], recentClosed: [] }

// ── Formatting helpers (dates always show the year) ──
export function money(n: number | null | undefined): string {
  if (n == null) return ""
  if (n >= 1_000_000) return `$${+(n / 1_000_000).toFixed(2)}M`
  if (n >= 1000) return `$${+(n / 1000).toFixed(1)}k`.replace(/\.0k$/, "k")
  return `$${n}`
}

export function dateY(iso: string | null | undefined): string {
  if (!iso) return ""
  const d = /^\d{4}-\d{2}-\d{2}$/.test(iso) ? new Date(`${iso}T12:00:00`) : new Date(iso)
  if (isNaN(d.getTime())) return ""
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "America/Los_Angeles" })
}

export function priceLine(d: Pick<Deal, "my_price" | "ask_price" | "price_note">): string {
  const parts: string[] = []
  if (d.my_price != null) parts.push(`you ${money(d.my_price)}`)
  if (d.ask_price != null) parts.push(`ask ${money(d.ask_price)}`)
  if (parts.length === 0 && d.price_note) return d.price_note
  return parts.join(" · ")
}

function ChannelIcon({ channel }: { channel: DealChannel }) {
  const cls = "w-3.5 h-3.5 text-zinc-500 shrink-0"
  if (channel === "email") return <Mail className={cls} aria-label="email" />
  if (channel === "cell_group") return <Users className={cls} aria-label="group text" />
  if (channel === "line") return <Phone className={cls} aria-label="business line" />
  return <MessageSquare className={cls} aria-label="text" />
}

function chip(d: Deal, group: "your" | "their" | "paused"): { text: string; cls: string } {
  if (group === "their") return { text: `Day ${d.days}`, cls: "bg-zinc-800 text-zinc-300 border-zinc-700" }
  if (group === "your") {
    const t = d.days <= 0 ? "they wrote today" : `they wrote ${d.days} day${d.days === 1 ? "" : "s"} ago`
    return { text: t, cls: "bg-red-500/10 text-red-300 border-red-500/30" }
  }
  return { text: d.paused_until ? `back ${dateY(d.paused_until)}` : "paused", cls: "bg-zinc-800 text-zinc-400 border-zinc-700" }
}

// ══════════════════════════════════════════════════════════════════════════════
// Presentational view — pure props in, markup out (render-tested)
// ══════════════════════════════════════════════════════════════════════════════

export interface DealTrackerViewProps {
  data: DealsResponse
  open: boolean
  onToggle?: () => void
  updatedAt: string | null
  error: string | null            // e.g. "HTTP 500"
  onRetry?: () => void
  onOpenPerson?: (relationshipId: string) => void
  onAction?: (deal: Deal, action: MenuAction) => void
  onEdit?: (deal: Deal) => void
  onSendNudge?: (deal: Deal) => void
  onAdd?: () => void
  menuFor?: string | null
  onMenu?: (id: string | null) => void
  /** extra content rendered under the header (add / edit / confirm panels) */
  children?: React.ReactNode
}

function DealRow({ d, group, p }: { d: Deal; group: "your" | "their" | "paused"; p: DealTrackerViewProps }) {
  const c = chip(d, group)
  const who = d.relationship_name || d.contact_name
  const prices = priceLine(d)
  const menuOpen = p.menuFor === d.id
  const last = d.last_msg_text
    ? `${d.last_msg_from === "ryan" ? "you" : "them"}, ${dateY(d.last_msg_at)} — ${d.last_msg_text}`
    : null
  return (
    <div className="relative px-3 py-2.5" data-deal-id={d.id}>
      <div className="flex items-start gap-2">
        {group === "your" && <span className="mt-1.5 w-2 h-2 rounded-full bg-red-500 shrink-0" aria-label="your move" />}
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="text-sm font-bold text-zinc-100 truncate">{d.address}</span>
            <ChannelIcon channel={d.channel} />
          </div>
          <div className="text-xs text-zinc-400 mt-0.5 flex flex-wrap items-center gap-x-2">
            {d.relationship_id && p.onOpenPerson ? (
              <button
                type="button"
                onClick={() => p.onOpenPerson!(d.relationship_id as string)}
                className="text-blue-400 hover:text-blue-300 underline-offset-2 hover:underline"
              >
                {who}
              </button>
            ) : (
              <span>{who}</span>
            )}
            {prices && <span className="text-zinc-500">{prices}</span>}
          </div>
          {last && <p className="text-xs text-zinc-500 mt-1 line-clamp-2">{last}</p>}
        </div>
        <div className="flex flex-col items-end gap-1 shrink-0">
          <span className={`text-[11px] px-1.5 py-0.5 rounded border leading-none ${c.cls}`}>{c.text}</span>
          <button
            type="button"
            aria-label="Deal actions"
            onClick={() => p.onMenu?.(menuOpen ? null : d.id)}
            className="p-1.5 -mr-1.5 text-zinc-500 hover:text-zinc-200"
          >
            <MoreHorizontal className="w-4 h-4" />
          </button>
        </div>
      </div>
      {menuOpen && (
        <div className="mt-1 flex flex-wrap gap-1.5" role="menu">
          {group !== "paused" && <MenuBtn label="Pause 30" onClick={() => p.onAction?.(d, "pause")} />}
          <MenuBtn label="Pass" onClick={() => p.onAction?.(d, "pass")} />
          {group !== "paused" && <MenuBtn label="I'll call" onClick={() => p.onAction?.(d, "call")} />}
          <MenuBtn label="Mark dead" onClick={() => p.onAction?.(d, "dead")} />
          <MenuBtn label="Under contract" onClick={() => p.onAction?.(d, "contract")} />
          <MenuBtn label="Edit" onClick={() => p.onEdit?.(d)} />
          {group === "their" && d.nudge_draft && (
            <MenuBtn label="Send nudge now" onClick={() => p.onSendNudge?.(d)} />
          )}
        </div>
      )}
    </div>
  )
}

function MenuBtn({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onClick}
      className="text-xs text-zinc-300 bg-zinc-800 border border-zinc-700 hover:border-zinc-500 px-2.5 py-1.5 rounded"
    >
      {label}
    </button>
  )
}

export function DealTrackerView(p: DealTrackerViewProps) {
  const { data } = p
  const total = data.yourMove.length + data.theirMove.length + data.paused.length
  const groups: { key: "your" | "their" | "paused"; label: string; rows: Deal[]; labelCls: string }[] = [
    { key: "your", label: "Your move", rows: data.yourMove, labelCls: "text-red-300" },
    { key: "their", label: "Their move", rows: data.theirMove, labelCls: "text-zinc-300" },
    { key: "paused", label: "Paused", rows: data.paused, labelCls: "text-zinc-500" },
  ]
  return (
    <div className="bg-zinc-900 border border-zinc-800 rounded-lg overflow-hidden" data-testid="deal-tracker">
      <div className="flex items-center gap-1.5 px-3 pt-2.5 pb-1.5">
        <button type="button" onClick={p.onToggle} className="flex items-center gap-1.5 flex-1 min-w-0 text-left" aria-expanded={p.open}>
          {p.open ? <ChevronDown className="w-3.5 h-3.5 text-zinc-500" /> : <ChevronRight className="w-3.5 h-3.5 text-zinc-500" />}
          <span className="text-xs font-medium text-zinc-200">Deals</span>
          <span className="text-xs text-zinc-600">
            {data.yourMove.length > 0 && <span className="text-red-400">{data.yourMove.length} your move</span>}
            {data.yourMove.length > 0 && (data.theirMove.length > 0 || data.paused.length > 0) && " · "}
            {data.theirMove.length > 0 && `${data.theirMove.length} their move`}
            {data.theirMove.length > 0 && data.paused.length > 0 && " · "}
            {data.paused.length > 0 && `${data.paused.length} paused`}
          </span>
        </button>
        <button
          type="button"
          onClick={p.onAdd}
          className="flex items-center gap-1 text-xs text-zinc-300 bg-zinc-800 border border-zinc-700 hover:border-zinc-500 px-2 py-1 rounded"
        >
          <Plus className="w-3 h-3" /> Add deal
        </button>
      </div>
      {p.open && (
        <>
          {p.children}
          {groups.map(g =>
            g.rows.length === 0 ? null : (
              <div key={g.key} data-group={g.key}>
                <div className={`px-3 pt-2 pb-1 text-[11px] uppercase tracking-wide ${g.labelCls}`}>
                  {g.label} · {g.rows.length}
                </div>
                <div className="divide-y divide-zinc-800">
                  {g.rows.map(d => <DealRow key={d.id} d={d} group={g.key} p={p} />)}
                </div>
              </div>
            ),
          )}
          {total === 0 && !p.error && <p className="px-3 py-3 text-xs text-zinc-600">No deals being tracked.</p>}
          {data.recentClosed.length > 0 && (
            <p className="px-3 pt-2 text-[11px] text-zinc-600">
              Recently closed:{" "}
              {data.recentClosed.map(d => `${d.address} (${d.state === "contract" ? "under contract" : d.state})`).join(" · ")}
            </p>
          )}
        </>
      )}
      <div className="px-3 py-2 text-[11px] text-zinc-600 flex items-center gap-2">
        {p.error ? (
          <>
            <span className="text-red-400">Couldn&apos;t load deals — {p.error}</span>
            <button type="button" onClick={p.onRetry} className="underline hover:text-zinc-300 flex items-center gap-1">
              <RefreshCw className="w-3 h-3" /> retry
            </button>
          </>
        ) : (
          <span>{p.updatedAt ? `updated ${p.updatedAt}` : "loading…"} · {total} deal{total === 1 ? "" : "s"}</span>
        )}
      </div>
    </div>
  )
}

// ══════════════════════════════════════════════════════════════════════════════
// Add / edit form
// ══════════════════════════════════════════════════════════════════════════════

interface PersonHit { id: string; name: string; phone: string }

interface FormState {
  id?: string
  address: string
  relationship_id: string | null
  who: string
  phone: string
  email: string
  channel: DealChannel
  ask: string
  mine: string
  note: string
  move: "your_move" | "their_move"
}

const blankForm = (): FormState => ({
  address: "", relationship_id: null, who: "", phone: "", email: "",
  channel: "cell", ask: "", mine: "", note: "", move: "their_move",
})

const num = (s: string): number | null => {
  const n = Number(s.replace(/[$,\s]/g, ""))
  return s.trim() && isFinite(n) ? n : null
}

export interface DealFormProps {
  form: FormState
  onChange: (f: FormState) => void
  onSubmit: () => void
  onCancel: () => void
  busy: boolean
  error: string | null
  passedBefore: PassedBefore[]
  hits: PersonHit[]
  onSearch: (q: string) => void
}

export function DealForm({ form, onChange, onSubmit, onCancel, busy, error, passedBefore, hits, onSearch }: DealFormProps) {
  const set = (patch: Partial<FormState>) => onChange({ ...form, ...patch })
  const inp = "w-full bg-zinc-950 border border-zinc-700 rounded px-2 py-1.5 text-base md:text-sm text-zinc-100 placeholder-zinc-600"
  const editing = !!form.id
  return (
    <div className="px-3 pb-3 space-y-2 border-b border-zinc-800" data-testid="deal-form">
      <input className={inp} placeholder="Address (e.g. 12 Oak St)" value={form.address} onChange={e => set({ address: e.target.value })} />
      {!editing && (
        <>
          <input
            className={inp}
            placeholder="Who brought it — search your cards or type a name"
            value={form.who}
            onChange={e => { set({ who: e.target.value, relationship_id: null }); onSearch(e.target.value) }}
          />
          {hits.length > 0 && !form.relationship_id && (
            <div className="border border-zinc-700 rounded divide-y divide-zinc-800 max-h-40 overflow-auto">
              {hits.map(h => (
                <button
                  key={h.id}
                  type="button"
                  onClick={() => set({ who: h.name, relationship_id: h.id, phone: form.phone || h.phone })}
                  className="w-full text-left px-2 py-1.5 text-sm text-zinc-200 hover:bg-zinc-800"
                >
                  {h.name} <span className="text-xs text-zinc-500">{h.phone}</span>
                </button>
              ))}
            </div>
          )}
          {!form.relationship_id && (
            <div className="grid grid-cols-2 gap-2">
              <input className={inp} placeholder="Phone" inputMode="tel" value={form.phone} onChange={e => set({ phone: e.target.value })} />
              <input className={inp} placeholder="Email" inputMode="email" value={form.email} onChange={e => set({ email: e.target.value })} />
            </div>
          )}
          <div className="grid grid-cols-2 gap-2">
            <select className={inp} value={form.channel} onChange={e => set({ channel: e.target.value as DealChannel })} aria-label="Channel">
              <option value="cell">Text (your cell)</option>
              <option value="cell_group">Group text</option>
              <option value="email">Email</option>
              <option value="line">Business line</option>
            </select>
            <select className={inp} value={form.move} onChange={e => set({ move: e.target.value as FormState["move"] })} aria-label="Whose move">
              <option value="their_move">Their move</option>
              <option value="your_move">Your move</option>
            </select>
          </div>
        </>
      )}
      <div className="grid grid-cols-2 gap-2">
        <input className={inp} placeholder="Ask $" inputMode="decimal" value={form.ask} onChange={e => set({ ask: e.target.value })} />
        <input className={inp} placeholder="Your number $" inputMode="decimal" value={form.mine} onChange={e => set({ mine: e.target.value })} />
      </div>
      <input className={inp} placeholder="Note" value={form.note} onChange={e => set({ note: e.target.value })} />
      {passedBefore.length > 0 && (
        <div className="text-xs text-amber-300 bg-amber-500/10 border border-amber-500/30 rounded px-2 py-1.5" role="alert">
          {passedBefore.map((p, i) => (
            <div key={i}>
              You passed on this {dateY(p.passed_at)}{p.passed_price != null ? ` at ${money(p.passed_price)}` : ""} (from {p.contact_name}).
            </div>
          ))}
          <div className="text-amber-400/70 mt-0.5">The deal is saved. Tap Done, or edit it from its menu.</div>
        </div>
      )}
      {error && <div className="text-xs text-red-400">{error}</div>}
      <div className="flex gap-2">
        <button type="button" disabled={busy} onClick={onSubmit} className="text-xs text-zinc-100 bg-blue-600 hover:bg-blue-500 disabled:opacity-50 px-3 py-1.5 rounded">
          {busy ? "Saving…" : passedBefore.length > 0 ? "Done" : "Save"}
        </button>
        <button type="button" onClick={onCancel} className="text-xs text-zinc-400 px-3 py-1.5">Cancel</button>
      </div>
    </div>
  )
}

// ══════════════════════════════════════════════════════════════════════════════
// Container — fetch, optimistic updates, forms
// ══════════════════════════════════════════════════════════════════════════════

const OPEN_KEY = "dealTracker.open"

function clockTime(): string {
  return new Date().toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "America/Los_Angeles" })
}

function moveTo(data: DealsResponse, id: string, to: "paused" | "closed" | "stay", state?: DealState): DealsResponse {
  const all = [...data.yourMove, ...data.theirMove, ...data.paused]
  const deal = all.find(d => d.id === id)
  if (!deal) return data
  const strip = (l: Deal[]) => l.filter(d => d.id !== id)
  const next = { yourMove: strip(data.yourMove), theirMove: strip(data.theirMove), paused: strip(data.paused), recentClosed: data.recentClosed }
  if (to === "paused") next.paused = [{ ...deal, state: "paused" }, ...next.paused]
  else if (to === "closed") next.recentClosed = [{ ...deal, state: state ?? "dead" }, ...next.recentClosed]
  else return data
  return next
}

export function DealTracker({ onOpenPerson }: { onOpenPerson?: (relationshipId: string) => void }) {
  const [data, setData] = useState<DealsResponse>(EMPTY)
  const [error, setError] = useState<string | null>(null)
  const [updatedAt, setUpdatedAt] = useState<string | null>(null)
  const [open, setOpen] = useState(true)
  const [menuFor, setMenuFor] = useState<string | null>(null)
  const [toast, setToast] = useState<string | null>(null)
  const [form, setForm] = useState<FormState | null>(null)
  const [formBusy, setFormBusy] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [passedBefore, setPassedBefore] = useState<PassedBefore[]>([])
  const [hits, setHits] = useState<PersonHit[]>([])
  const [confirmNudge, setConfirmNudge] = useState<Deal | null>(null)
  const peopleRef = useRef<PersonHit[] | null>(null)
  const dataRef = useRef(data)
  dataRef.current = data

  useEffect(() => {
    try { if (localStorage.getItem(OPEN_KEY) === "0") setOpen(false) } catch { /* private mode */ }
  }, [])

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/deal-tracker", { cache: "no-store" })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const j = await res.json()
      setData({
        yourMove: j.yourMove ?? [], theirMove: j.theirMove ?? [],
        paused: j.paused ?? [], recentClosed: j.recentClosed ?? [],
      })
      setError(null)
      setUpdatedAt(clockTime())
    } catch (e) {
      setError(e instanceof Error ? e.message : "network error")
    }
  }, [])

  useEffect(() => { void load() }, [load])

  async function post(body: Record<string, unknown>): Promise<{ ok: boolean; data: Record<string, unknown>; status: number }> {
    const res = await fetch("/api/deal-tracker", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
    const j = await res.json().catch(() => ({}))
    return { ok: res.ok && j?.ok !== false, data: j, status: res.status }
  }

  // Optimistic like handlePin: apply, call, roll back + toast on failure.
  async function act(deal: Deal, action: MenuAction) {
    setMenuFor(null)
    const before = dataRef.current
    if (action === "pause") setData(moveTo(before, deal.id, "paused"))
    else if (action === "pass") setData(moveTo(before, deal.id, "closed", "passed"))
    else if (action === "dead") setData(moveTo(before, deal.id, "closed", "dead"))
    else if (action === "contract") setData(moveTo(before, deal.id, "closed", "contract"))
    try {
      const r = await post({ action, id: deal.id })
      if (!r.ok) throw new Error(String(r.data?.error ?? `HTTP ${r.status}`))
      if (action === "call") setToast("Got it — you're calling. Back on the list in 2 days if nothing moves.")
      void load()
    } catch (e) {
      setData(before)
      setToast(`${action} failed — ${e instanceof Error ? e.message : "try again"}`)
    }
  }

  async function sendNudge(deal: Deal) {
    setConfirmNudge(null)
    try {
      const r = await post({ action: "send", id: deal.id })
      if (!r.ok) throw new Error(String(r.data?.error ?? `HTTP ${r.status}`))
      setToast("Nudge sent.")
      void load()
    } catch (e) {
      setToast(`Send failed — ${e instanceof Error ? e.message : "try again"}`)
    }
  }

  async function search(q: string) {
    const s = q.trim().toLowerCase()
    if (s.length < 2) { setHits([]); return }
    if (!peopleRef.current) {
      try {
        const res = await fetch("/api/crms/all-contacts", { cache: "no-store" })
        if (!res.ok) return
        const j = await res.json()
        peopleRef.current = (j.contacts || []).map((c: { id: string; name: string; phone: string }) => ({ id: c.id, name: c.name, phone: c.phone }))
      } catch { return }
    }
    const digits = s.replace(/\D/g, "")
    setHits((peopleRef.current ?? []).filter(c => c.name.toLowerCase().includes(s) || (digits && c.phone.includes(digits))).slice(0, 8))
  }

  async function submitForm() {
    if (!form) return
    // The create already went through and the passed-before note is on screen: Done just closes.
    if (passedBefore.length > 0 && !form.id) { setForm(null); setPassedBefore([]); setHits([]); return }
    if (!form.address.trim()) { setFormError("Address is required."); return }
    const base = {
      address: form.address.trim(),
      ask_price: num(form.ask),
      my_price: num(form.mine),
      notes: form.note.trim() || null,
    }
    setFormBusy(true)
    setFormError(null)
    try {
      if (form.id) {
        const r = await post({ action: "update", id: form.id, ...base })
        if (!r.ok) throw new Error(String(r.data?.error ?? `HTTP ${r.status}`))
      } else {
        if (!form.who.trim()) { setFormError("Who brought it?"); setFormBusy(false); return }
        const r = await post({
          action: "create", ...base,
          contact_name: form.who.trim(),
          relationship_id: form.relationship_id,
          contact_phone: form.phone.trim() || null,
          contact_email: form.email.trim().toLowerCase() || null,
          channel: form.channel,
          state: form.move,
        })
        if (!r.ok) throw new Error(String(r.data?.error ?? `HTTP ${r.status}`))
        const pb = (r.data?.passedBefore as PassedBefore[] | undefined) ?? []
        if (pb.length > 0 && passedBefore.length === 0) {
          // The contract's create returns passedBefore alongside the saved row: show it before closing.
          setPassedBefore(pb)
          setFormBusy(false)
          void load()
          return
        }
      }
      setForm(null); setPassedBefore([]); setHits([])
      void load()
    } catch (e) {
      setFormError(e instanceof Error ? e.message : "save failed")
    } finally {
      setFormBusy(false)
    }
  }

  function startEdit(d: Deal) {
    setMenuFor(null)
    setPassedBefore([])
    setForm({
      ...blankForm(), id: d.id, address: d.address, who: d.contact_name,
      ask: d.ask_price != null ? String(d.ask_price) : "", mine: d.my_price != null ? String(d.my_price) : "",
      note: d.notes ?? "",
    })
  }

  return (
    <DealTrackerView
      data={data}
      open={open}
      onToggle={() => setOpen(o => { try { localStorage.setItem(OPEN_KEY, o ? "0" : "1") } catch { /* ignore */ } return !o })}
      updatedAt={updatedAt}
      error={error}
      onRetry={() => void load()}
      onOpenPerson={onOpenPerson}
      onAction={(d, a) => void act(d, a)}
      onEdit={startEdit}
      onSendNudge={d => { setMenuFor(null); setConfirmNudge(d) }}
      onAdd={() => { setOpen(true); setPassedBefore([]); setFormError(null); setForm(blankForm()) }}
      menuFor={menuFor}
      onMenu={setMenuFor}
    >
      {form && (
        <DealForm
          form={form} onChange={setForm} onSubmit={() => void submitForm()}
          onCancel={() => { setForm(null); setPassedBefore([]); setHits([]) }}
          busy={formBusy} error={formError} passedBefore={passedBefore} hits={hits} onSearch={q => void search(q)}
        />
      )}
      {confirmNudge && (
        <div className="px-3 pb-3 space-y-2 border-b border-zinc-800" role="dialog" aria-label="Confirm nudge">
          <p className="text-xs text-zinc-400">Send this to {confirmNudge.contact_name} now ({confirmNudge.channel === "email" ? "email" : "text"})?</p>
          <p className="text-sm text-zinc-100 bg-zinc-950 border border-zinc-700 rounded px-2 py-1.5 whitespace-pre-wrap">{confirmNudge.nudge_draft}</p>
          <div className="flex gap-2">
            <button type="button" onClick={() => void sendNudge(confirmNudge)} className="text-xs text-zinc-100 bg-blue-600 hover:bg-blue-500 px-3 py-1.5 rounded">Send</button>
            <button type="button" onClick={() => setConfirmNudge(null)} className="text-xs text-zinc-400 px-3 py-1.5">Cancel</button>
          </div>
        </div>
      )}
      {toast && (
        <div className="mx-3 mb-2 text-xs text-zinc-300 bg-zinc-800 border border-zinc-700 rounded px-2 py-1.5 flex items-center gap-2">
          <span className="flex-1">{toast}</span>
          <button type="button" onClick={() => setToast(null)} aria-label="Dismiss" className="text-zinc-500">×</button>
        </div>
      )}
    </DealTrackerView>
  )
}
