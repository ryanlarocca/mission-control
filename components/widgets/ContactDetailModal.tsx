"use client"

import { useEffect, useRef, useState } from "react"
import {
  X, Loader2, Send, Save, PhoneCall, Mail, MessageSquare,
  UserCheck, User, Wrench, TrendingUp, Building2, Banknote,
} from "lucide-react"
import type { LucideIcon } from "lucide-react"
import { RelationshipThread, invalidateRelationshipThread } from "./RelationshipThread"
import { RelationshipField } from "./RelationshipField"
import { RelationshipPhone } from "./RelationshipPhone"
import { useRelationshipCall, CallButton, CallStatusLine } from "./RelationshipCall"
import { CardLineButton } from "./RelationshipCardLine"
import { PinButton } from "./RelationshipPin"
import { CARD_LINE_DISPLAY } from "@/lib/card-line"
import { ReplyPlanner } from "./ReplyPlanner"
import { type Plan, type CoachTurn, requestDraft, requestCoach } from "@/lib/reply-client"

export interface TouchesSummary {
  count: number
  lastSentAt: string | null
  lastMessagePreview: string | null
  hasReply: boolean
  // Newest inbound touch (an agent's email reply, a call) — drives the
  // card's default reply channel (2026-10-09).
  lastInbound?: { modality: string; at: string } | null
  // The campaign Gmail thread a "Reply in thread" email lands in; null when
  // they've never emailed us.
  emailThread?: { subject: string | null; mailbox: string } | null
}

interface InteractionEntry {
  timestamp: string
  modality: string
  message: string
  action: string
  replied?: boolean
  callStatus?: string | null
  callDurationSec?: number | null
  hasRecording?: boolean
  recordingUrl?: string | null
}

export interface ContactDetailContact {
  id: string
  name: string
  category: string
  tier: string
  phone: string
  email?: string | null
  // Extra numbers (10 digits) — shown as "also:", matched on inbound, never dialed.
  altPhones?: string[]
  // Card #: calls + texts go from the business-card line (408) 458-5442.
  useCardLine?: boolean
  // Pin (2026-11-18): someone with a lead, in the tab's Pinned section.
  pinnedAt?: string | null
  pinNote?: string
  lastContacted: string
  notes: string
  hasNotes: boolean
}

interface Props {
  contact: ContactDetailContact
  onClose: () => void
  onSendToast: (msg: string) => void
  onNotesSaved: (id: string, notes: string) => void
  onCategoryChanged?: (id: string, category: string) => void
  onTierChanged?: (id: string, tier: string) => void
  // The parent owns the contact + the phone-keyed caches; it patches the
  // contact so this modal re-renders (and refetches history) under the new number.
  onPhoneChanged?: (id: string, phone: string, altPhones: string[]) => void
  onDetailsChanged?: (id: string, patch: { name?: string; email?: string | null }) => void
  // The parent owns the Card # flag (optimistic flip + revert), so the queue
  // card and this modal stay in sync.
  onCardLineToggle?: (id: string, on: boolean) => void
  // The parent owns the pin too (same optimistic pattern).
  onPinChange?: (id: string, pinned: boolean, note: string) => void
}

const CATEGORY_OPTIONS = ["Agent", "Vendor", "Personal", "PM", "Investor", "PrivateMoney"] as const
type CategoryOption = typeof CATEGORY_OPTIONS[number]

const categoryIcon: Record<CategoryOption, LucideIcon> = {
  Agent: UserCheck, Personal: User, Vendor: Wrench,
  Investor: TrendingUp, PM: Building2, PrivateMoney: Banknote,
}

const categoryColor: Record<CategoryOption, string> = {
  Agent:    "text-violet-400",
  Personal: "text-pink-400",
  Vendor:   "text-orange-400",
  Investor: "text-blue-400",
  PrivateMoney: "text-lime-400",
  PM:       "text-teal-400",
}

const categoryBadge: Record<CategoryOption, string> = {
  Agent:    "bg-violet-500/15 text-violet-300 border-violet-500/30",
  Personal: "bg-pink-500/15 text-pink-300 border-pink-500/30",
  Vendor:   "bg-orange-500/15 text-orange-300 border-orange-500/30",
  Investor: "bg-blue-500/15 text-blue-300 border-blue-500/30",
  PrivateMoney: "bg-lime-500/15 text-lime-300 border-lime-500/30",
  PM:       "bg-teal-500/15 text-teal-300 border-teal-500/30",
}

// Display labels — the picker + badge render this instead of the raw key
// so "PrivateMoney" shows as "Private Money".
const CATEGORY_LABEL: Record<CategoryOption, string> = {
  Agent: "Agent", Vendor: "Vendor", Personal: "Personal",
  PM: "PM", Investor: "Investor", PrivateMoney: "Private Money",
}

const TIERS = ["A", "B", "C", "D", "E"] as const

const tierStyle: Record<string, string> = {
  A: "bg-amber-500/20 text-amber-400 border-amber-500/30",
  B: "bg-blue-500/20 text-blue-400 border-blue-500/30",
  C: "bg-zinc-500/20 text-zinc-400 border-zinc-500/30",
  D: "bg-purple-500/20 text-purple-400 border-purple-500/30",
  E: "bg-zinc-700/20 text-zinc-600 border-zinc-700/30",
}

function coerceCategory(raw: string): CategoryOption {
  const s = (raw || "").trim()
  if (s === "Property Manager") return "PM"
  if (s === "Personal Contact") return "Personal"
  if (s === "Private Money" || s === "Private money") return "PrivateMoney"
  if ((CATEGORY_OPTIONS as readonly string[]).includes(s)) return s as CategoryOption
  return "Agent"
}

function formatDateTime(iso: string): string {
  const d = new Date(iso)
  if (isNaN(d.getTime())) return iso
  return d.toLocaleString("en-US", {
    month: "short", day: "numeric", year: "numeric",
    hour: "numeric", minute: "2-digit",
  })
}

export function ContactDetailModal({ contact, onClose, onSendToast, onNotesSaved, onCategoryChanged, onTierChanged, onPhoneChanged, onDetailsChanged, onCardLineToggle, onPinChange }: Props) {
  const [history, setHistory] = useState<InteractionEntry[]>([])
  const [loadingHistory, setLoadingHistory] = useState(true)
  const [notes, setNotes] = useState(contact.notes)
  const [savingNotes, setSavingNotes] = useState(false)
  const [notesSaved, setNotesSaved] = useState(false)
  const [quickMessage, setQuickMessage] = useState("")
  // Via (2026-10-09): text through the sidecar, or email through Gmail
  // (/api/crms/email — threads into their campaign reply when there is one).
  // No phone (email-only contact from search) → email is the only channel.
  const [channel, setChannel] = useState<"text" | "email">(contact.phone ? "text" : contact.email ? "email" : "text")
  const [threadMode, setThreadMode] = useState<"reply" | "new">("reply")
  const [emailThread, setEmailThread] = useState<{ subject: string | null; mailbox: string } | null>(null)
  const [quickSubject, setQuickSubject] = useState("")
  // Reply Planner: plan chips + the draft they produced (quick-send used to
  // be typed-only; now it can draft from the plan like every other composer).
  const [plan, setPlan] = useState<Plan | null>(null)
  const [draftId, setDraftId] = useState<string | null>(null)
  const [drafting, setDrafting] = useState(false)
  const [draftError, setDraftError] = useState<string | null>(null)
  const [draftStatus, setDraftStatus] = useState<string | null>(null)

  async function aiDraft(opts?: { why?: string; plan?: Plan | null; channel?: "text" | "email" }) {
    const ch = opts?.channel ?? channel
    setDrafting(true)
    setDraftError(null)
    try {
      const data = await requestDraft({
        relationshipId: contact.id,
        channel: ch === "email" ? "email" : "imessage",
        surface: "relationships",
        plan: opts?.plan !== undefined ? opts.plan : plan,
        why: opts?.why ?? null,
        parentDraftId: opts?.why ? draftId : null,
        previousDraft: opts?.why && quickMessage.trim() ? { subject: ch === "email" ? quickSubject : null, body: quickMessage } : null,
      })
      setPlan(data.plan)
      setDraftId(data.draftId)
      setDraftStatus(data.critic && !data.critic.ok && data.critic.issues.length ? `check: ${data.critic.issues.join("; ")}` : opts?.why ? "redrafted from your note" : null)
      setQuickMessage(data.body || "")
      if (ch === "email" && data.subject) setQuickSubject(data.subject)
    } catch (e) {
      setDraftError(e instanceof Error ? e.message : String(e))
    } finally {
      setDrafting(false)
    }
  }
  // Coach mode (2026-10-15): the gist → Opus → read + draft into quick-send.
  const [coachRead, setCoachRead] = useState<string | null>(null)
  async function coach(args: { gist: string; turns: CoachTurn[]; plan: Plan | null }): Promise<boolean> {
    setDrafting(true)
    setDraftError(null)
    try {
      const data = await requestCoach({
        relationshipId: contact.id,
        channel: channel === "email" ? "email" : "imessage",
        surface: "relationships",
        gist: args.gist,
        turns: args.turns,
        plan: args.plan ?? plan,
        parentDraftId: args.turns.length ? draftId : null,
      })
      setPlan(data.plan)
      setDraftId(data.draftId)
      setCoachRead(data.read || null)
      setDraftStatus(data.critic && !data.critic.ok && data.critic.issues.length ? `check: ${data.critic.issues.join("; ")}` : args.turns.length ? "refined" : "coached")
      setQuickMessage(data.body || "")
      if (channel === "email" && data.subject) setQuickSubject(data.subject)
      return true
    } catch (e) {
      setDraftError(e instanceof Error ? e.message : String(e))
      return false
    } finally {
      setDrafting(false)
    }
  }
  const [callNote, setCallNote] = useState("")
  const [savingCall, setSavingCall] = useState(false)
  const [categoryPickerOpen, setCategoryPickerOpen] = useState(false)
  const [savingCategory, setSavingCategory] = useState(false)
  const [savingTier, setSavingTier] = useState(false)
  const categoryPickerRef = useRef<HTMLDivElement>(null)

  const currentCategory = coerceCategory(contact.category)

  function reloadHistory() {
    fetch(`/api/crms/touches?phone=${encodeURIComponent(contact.phone)}&full=1`, { cache: "no-store" })
      .then(r => r.json())
      .then(d => { setHistory(Array.isArray(d.history) ? d.history : []); setEmailThread(d.emailThread ?? null) })
      .catch(() => {})
  }

  // Click-to-call — same control as the queue card. The summary lands in
  // notes server-side; patch the editor + parent list, then refresh history.
  const { liveCall, startCall, dismiss: dismissCall } = useRelationshipCall({
    onConnected: () => reloadHistory(),
    onSummary: (_id, _summary, line) => {
      setNotes(prev => (prev.trim() ? `${prev.trim()}\n\n${line}` : line))
      onNotesSaved(contact.id, notes.trim() ? `${notes.trim()}\n\n${line}` : line)
      reloadHistory()
    },
  })
  const callContact = { id: contact.id, name: contact.name, phone: contact.phone, tier: contact.tier, category: contact.category, useCardLine: contact.useCardLine }

  // Click-outside for the category picker. pointerdown + setTimeout(0) so the
  // opening tap doesn't immediately close it on iOS Safari.
  useEffect(() => {
    if (!categoryPickerOpen) return
    const handler = (e: PointerEvent) => {
      if (categoryPickerRef.current && !categoryPickerRef.current.contains(e.target as Node)) {
        setCategoryPickerOpen(false)
      }
    }
    const timer = setTimeout(() => {
      document.addEventListener("pointerdown", handler)
    }, 0)
    return () => {
      clearTimeout(timer)
      document.removeEventListener("pointerdown", handler)
    }
  }, [categoryPickerOpen])

  async function handleCategorySelect(next: CategoryOption) {
    setCategoryPickerOpen(false)
    if (next === currentCategory || savingCategory) return
    setSavingCategory(true)
    try {
      const res = await fetch("/api/crms/category", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: contact.id, category: next }),
      })
      if (!res.ok) throw new Error()
      onCategoryChanged?.(contact.id, next)
    } catch {
      onSendToast(`Type update failed for ${contact.name}`)
    } finally {
      setSavingCategory(false)
    }
  }

  async function handleTierSelect(next: string) {
    if (next === contact.tier || savingTier) return
    setSavingTier(true)
    try {
      const res = await fetch("/api/crms/tier", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: contact.id, tier: next }),
      })
      if (!res.ok) throw new Error()
      onTierChanged?.(contact.id, next)
    } catch {
      onSendToast(`Tier update failed for ${contact.name}`)
    } finally {
      setSavingTier(false)
    }
  }

  // Fetch full history on mount
  useEffect(() => {
    setLoadingHistory(true)
    fetch(`/api/crms/touches?phone=${encodeURIComponent(contact.phone)}&full=1`, { cache: "no-store" })
      .then(r => r.json())
      .then(d => { setHistory(Array.isArray(d.history) ? d.history : []); setEmailThread(d.emailThread ?? null) })
      .catch(() => setHistory([]))
      .finally(() => setLoadingHistory(false))
  }, [contact.phone])

  // Reset notes state when contact changes
  useEffect(() => {
    setNotes(contact.notes)
    setNotesSaved(false)
  }, [contact.id, contact.notes])

  // ESC to close + body scroll lock
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose() }
    document.addEventListener("keydown", onKey)
    const prev = document.body.style.overflow
    document.body.style.overflow = "hidden"
    return () => {
      document.removeEventListener("keydown", onKey)
      document.body.style.overflow = prev
    }
  }, [onClose])

  async function handleSaveNotes() {
    if (savingNotes) return
    setSavingNotes(true)
    setNotesSaved(false)
    try {
      const res = await fetch("/api/crms/notes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: contact.id, notes }),
      })
      if (!res.ok) throw new Error()
      onNotesSaved(contact.id, notes)
      setNotesSaved(true)
      setTimeout(() => setNotesSaved(false), 2500)
    } catch {
      onSendToast(`Save notes failed for ${contact.name}`)
    } finally {
      setSavingNotes(false)
    }
  }

  // Log a phone call made outside the app: "call" touch + cadence clock +
  // dated line appended to notes (server-side, /api/crms/log `note`).
  async function handleLogCall() {
    const note = callNote.trim()
    if (!note || savingCall) return
    setSavingCall(true)
    try {
      const res = await fetch("/api/crms/log", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: contact.id, modality: "call", message: note, note,
          action: "sent", tier: contact.tier, category: contact.category,
          generatedMessage: "", wasEdited: false,
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(`log ${res.status}`)
      if (typeof data?.notes === "string") {
        setNotes(data.notes)
        onNotesSaved(contact.id, data.notes)
      }
      setCallNote("")
      onSendToast(`Call logged for ${contact.name}`)
      fetch(`/api/crms/touches?phone=${encodeURIComponent(contact.phone)}&full=1`, { cache: "no-store" })
        .then(r => r.json())
        .then(d => { setHistory(Array.isArray(d.history) ? d.history : []); setEmailThread(d.emailThread ?? null) })
        .catch(() => {})
    } catch (e) {
      console.error("Log call failed:", e)
      onSendToast(`Couldn't log the call for ${contact.name}`)
    } finally {
      setSavingCall(false)
    }
  }

  function handleQuickSend() {
    const msg = quickMessage.trim()
    if (!msg) return
    const sentDraftId = draftId
    const sentGenerated = draftId ? msg : ""
    const subject = quickSubject.trim()
    setQuickMessage("")
    setQuickSubject("")
    setDraftId(null)

    if (channel === "email") {
      // Sends via Gmail and logs the touch server-side in one call.
      fetch("/api/crms/email", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: contact.id, message: msg, subject, draftId: sentDraftId, generatedMessage: sentGenerated, wasEdited: !sentDraftId, newThread: threadMode === "new" }),
      })
        .then(async res => {
          const data = await res.json().catch(() => ({}))
          if (!res.ok || data?.ok === false) throw new Error(data?.error || `email ${res.status}`)
          if (data?.lastContactedWritten === false) onSendToast(`Emailed ${contact.name} but failed to record date`)
          invalidateRelationshipThread(contact.phone)
          reloadHistory()
        })
        .catch(err => {
          console.error(`Email to ${contact.name} failed:`, err)
          onSendToast(`Email to ${contact.name} failed${err instanceof Error && err.message ? `: ${err.message}` : ""}`)
        })
      return
    }

    // Optimistic — fire send in background, toast on failure
    fetch("/api/crms/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: contact.id, phone: contact.phone, message: msg }),
    })
      .then(async res => {
        if (!res.ok) throw new Error(`send ${res.status}`)
        // `via` = the Twilio line a Card # text went out on (null = sidecar).
        const sendData = await res.json().catch(() => ({}))

        // Await the log call so we can warn if LastContacted didn't save.
        // Quick-send is always manual (no AI draft) → generatedMessage empty, wasEdited true.
        try {
          const logRes = await fetch("/api/crms/log", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              id: contact.id, modality: "Reconnect", message: msg,
              action: "sent", tier: contact.tier, category: contact.category,
              // With a planner draft the server computes was_edited on the
              // reply_drafts row; keep the touch-log convention too.
              generatedMessage: sentGenerated, wasEdited: !sentDraftId, draftId: sentDraftId,
              twilioNumber: sendData?.via ?? null,
            }),
          })
          if (!logRes.ok) {
            onSendToast(`Sent to ${contact.name} but failed to record date`)
          } else {
            const logData = await logRes.json().catch(() => ({}))
            if (logData?.lastContactedWritten === false) {
              onSendToast(`Sent to ${contact.name} but failed to record date`)
            }
          }
        } catch (e) {
          console.error("Log call failed:", e)
          onSendToast(`Sent to ${contact.name} but failed to record date`)
        }

        // Refresh history so the new message shows
        fetch(`/api/crms/touches?phone=${encodeURIComponent(contact.phone)}&full=1`, { cache: "no-store" })
          .then(r => r.json())
          .then(d => { setHistory(Array.isArray(d.history) ? d.history : []); setEmailThread(d.emailThread ?? null) })
          .catch(() => {})
      })
      .catch(err => {
        console.error(`Quick-send to ${contact.name} failed:`, err)
        onSendToast(`Send to ${contact.name} failed`)
      })
  }

  return (
    <div className="fixed inset-0 z-40 flex" onClick={onClose}>
      <div className="flex-1 bg-black/50" />
      <div
        onClick={e => e.stopPropagation()}
        className="w-full sm:w-[500px] h-full bg-zinc-950 border-l border-zinc-800 overflow-y-auto flex flex-col"
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-zinc-800 sticky top-0 bg-zinc-950 z-10">
          <div className="min-w-0">
            <div className="text-sm font-semibold text-zinc-100">
              <RelationshipField
                id={contact.id}
                field="name"
                value={contact.name}
                onChanged={name => onDetailsChanged?.(contact.id, { name })}
              />
            </div>
            <div className="flex flex-wrap items-center gap-1.5 mt-0.5">
              <div className="relative" ref={categoryPickerRef}>
                <button
                  type="button"
                  onClick={() => setCategoryPickerOpen(o => !o)}
                  disabled={savingCategory}
                  title="Change contact type"
                  className={`text-xs px-2 py-1 rounded border leading-none transition-colors hover:brightness-125 disabled:opacity-50 ${categoryBadge[currentCategory]}`}
                >
                  {CATEGORY_LABEL[currentCategory]}
                  {savingCategory && (
                    <Loader2 className="inline-block w-3 h-3 animate-spin ml-1 -mb-0.5" />
                  )}
                </button>
                {categoryPickerOpen && (
                  <div className="absolute left-0 top-full mt-1 z-50 bg-zinc-900 border border-zinc-700 rounded-lg shadow-xl p-1.5 flex flex-col gap-1 min-w-[160px]">
                    {CATEGORY_OPTIONS.map(t => {
                      const Icon = categoryIcon[t]
                      const isCurrent = currentCategory === t
                      return (
                        <button
                          key={t}
                          type="button"
                          onClick={() => handleCategorySelect(t)}
                          disabled={isCurrent}
                          className={`flex items-center gap-2 text-sm px-3 py-2.5 rounded border leading-none transition-colors text-left min-h-[40px] ${
                            isCurrent
                              ? categoryBadge[t]
                              : "bg-transparent text-zinc-300 border-transparent hover:bg-zinc-800 hover:border-zinc-700 active:bg-zinc-800"
                          }`}
                        >
                          <Icon className={`w-4 h-4 shrink-0 ${categoryColor[t]}`} />
                          {CATEGORY_LABEL[t]}
                        </button>
                      )
                    })}
                  </div>
                )}
              </div>
              <span className="text-xs text-zinc-600 ml-1">Tier</span>
              {TIERS.map(t => (
                <button
                  key={t}
                  type="button"
                  onClick={() => handleTierSelect(t)}
                  disabled={savingTier}
                  title={t === "E" ? "Non-recurring — excluded from the queue" : t === "D" ? "Yearly cadence" : `Tier ${t}`}
                  className={`text-xs font-bold px-1.5 py-0.5 rounded border leading-none transition-colors disabled:opacity-50 ${
                    contact.tier === t
                      ? tierStyle[t]
                      : "bg-transparent text-zinc-600 border-zinc-800 hover:text-zinc-300 hover:border-zinc-600"
                  }`}
                >
                  {t}
                </button>
              ))}
              {savingTier && <Loader2 className="w-3 h-3 text-zinc-500 animate-spin" />}
              {contact.phone && onCardLineToggle && (
                <span className="ml-1">
                  <CardLineButton on={!!contact.useCardLine} onToggle={() => onCardLineToggle(contact.id, !contact.useCardLine)} />
                </span>
              )}
              {onPinChange && (
                <span className="ml-1">
                  <PinButton
                    pinned={!!contact.pinnedAt}
                    note={contact.pinNote ?? ""}
                    onSave={(note) => onPinChange(contact.id, true, note)}
                    onUnpin={() => onPinChange(contact.id, false, "")}
                  />
                </span>
              )}
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <CallButton liveCall={liveCall} contact={callContact} onClick={() => startCall(callContact)} />
            <button onClick={onClose} className="text-zinc-500 hover:text-zinc-200 p-1">
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <CallStatusLine liveCall={liveCall} contactId={contact.id} onDismiss={dismissCall} className="px-4 py-2 border-b border-zinc-800 bg-zinc-900/60" />

        <div className="px-4 py-4 space-y-5">
          {/* Contact info */}
          <div>
            <p className="text-xs text-zinc-600 mb-2">Contact</p>
            <div className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
              <span className="text-zinc-600">Phone</span>
              <div className="text-zinc-300 font-mono">
                <RelationshipPhone
                  id={contact.id}
                  phone={contact.phone}
                  altPhones={contact.altPhones ?? []}
                  withIcon
                  onChanged={(phone, altPhones) => {
                    invalidateRelationshipThread(contact.phone)
                    invalidateRelationshipThread(phone)
                    onPhoneChanged?.(contact.id, phone, altPhones)
                  }}
                />
              </div>
              <span className="text-zinc-600">Email</span>
              <span className="text-zinc-300 font-mono flex items-center gap-1.5 min-w-0">
                <Mail className="w-3 h-3 text-zinc-600 shrink-0" />
                <RelationshipField
                  id={contact.id}
                  field="email"
                  value={contact.email ?? ""}
                  onChanged={email => onDetailsChanged?.(contact.id, { email: email || null })}
                  display={contact.email
                    ? <a href={`mailto:${contact.email}`} className="truncate hover:text-emerald-400 hover:underline underline-offset-2" title="Open in your mail app">{contact.email}</a>
                    : <span className="text-zinc-600">—</span>}
                />
              </span>
              <span className="text-zinc-600">Last contacted</span>
              <span className="text-zinc-300">{contact.lastContacted || "—"}</span>
            </div>
          </div>

          {/* Notes editor */}
          <div>
            <div className="flex items-center justify-between mb-1.5">
              <p className="text-xs text-zinc-600">Notes</p>
              <button
                onClick={handleSaveNotes}
                disabled={savingNotes || notes === contact.notes}
                className="text-xs text-emerald-400 hover:text-emerald-300 disabled:opacity-40 disabled:cursor-not-allowed flex items-center gap-1"
              >
                {savingNotes ? <Loader2 className="w-3 h-3 animate-spin" /> : <Save className="w-3 h-3" />}
                {notesSaved ? "Saved" : "Save"}
              </button>
            </div>
            <textarea
              value={notes}
              onChange={e => setNotes(e.target.value)}
              rows={5}
              className="w-full bg-zinc-900 border border-zinc-800 rounded px-3 py-2 text-zinc-200 leading-relaxed resize-none focus:outline-none focus:border-zinc-600"
              placeholder="Add a note..."
              style={{ fontSize: "16px" }}
            />
          </div>

          {/* Log a call */}
          <div>
            <p className="text-xs text-zinc-600 mb-1.5">Log a call</p>
            <textarea
              value={callNote}
              onChange={e => setCallNote(e.target.value)}
              rows={3}
              className="w-full bg-zinc-900 border border-zinc-800 rounded px-3 py-2 text-zinc-200 leading-relaxed resize-none focus:outline-none focus:border-zinc-600"
              placeholder="What did you talk about? Appends to notes and counts as today's touch."
              style={{ fontSize: "16px" }}
            />
            <div className="flex justify-end mt-1.5">
              <button
                onClick={handleLogCall}
                disabled={savingCall || !callNote.trim()}
                className="flex items-center gap-1.5 text-xs text-sky-400 hover:text-sky-300 bg-sky-500/10 border border-sky-500/20 hover:border-sky-500/40 px-3 py-1.5 rounded transition-colors disabled:opacity-40 disabled:cursor-not-allowed min-h-[40px]"
              >
                {savingCall ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <PhoneCall className="w-3.5 h-3.5" />}
                Save call
              </button>
            </div>
          </div>

          {/* Quick send — with the Reply Planner (plan chips, AI draft, Not right) */}
          <div>
            <div className="flex items-center justify-between mb-1.5">
              <p className="text-xs text-zinc-600">Quick send</p>
              <button
                onClick={() => void aiDraft()}
                disabled={drafting}
                className="text-[11px] text-purple-300 hover:text-purple-200 inline-flex items-center gap-1 disabled:opacity-50"
                title="Draft from the plan (full thread + your past sends)"
              >
                {drafting ? <Loader2 className="w-3 h-3 animate-spin" /> : null}
                {drafting ? "Drafting…" : "AI draft"}
              </button>
            </div>
            <ReplyPlanner
              kind="relationship"
              contactKey={contact.id}
              plan={plan}
              busy={drafting}
              error={draftError}
              status={draftStatus}
              onPlanChange={(next) => { setPlan(next); void aiDraft({ plan: next }) }}
              onRegenerate={(why) => void aiDraft(why ? { why } : undefined)}
              coach={{ read: coachRead, currentBody: quickMessage, onDraft: coach }}
            />
            {/* Via — only when both channels exist; a text-only or email-only contact gets no toggle */}
            {contact.email && contact.phone && (
              <div className="flex items-center gap-2 mb-1.5">
                <span className="text-[10px] uppercase tracking-wide text-zinc-600">Via</span>
                {(["text", "email"] as const).map(ch => (
                  <button
                    key={ch}
                    type="button"
                    onClick={() => { if (ch !== channel) { setChannel(ch); setDraftId(null) } }}
                    title={ch === "email" ? `Email ${contact.email}` : `Text ${contact.phone}`}
                    className={`flex items-center gap-1.5 text-xs px-3 py-1.5 rounded border transition-colors ${
                      channel === ch
                        ? "bg-violet-500/10 text-violet-300 border-violet-500/40"
                        : "border-zinc-700 text-zinc-500 hover:text-zinc-300 hover:border-zinc-600"
                    }`}
                  >
                    {ch === "email" ? <Mail className="w-3 h-3" /> : <MessageSquare className="w-3 h-3" />}
                    {ch === "email" ? "Email" : "Text"}
                  </button>
                ))}
              </div>
            )}
            {channel === "email" && contact.email && (
              <div className="flex items-center gap-2 mb-1.5 flex-wrap">
                <span className="text-[10px] uppercase tracking-wide text-zinc-600">Thread</span>
                {emailThread && (
                  <button
                    type="button"
                    onClick={() => setThreadMode("reply")}
                    title={`Replies inside "${emailThread.subject ?? "(no subject)"}" from ${emailThread.mailbox}`}
                    className={`text-xs px-3 py-1.5 rounded border transition-colors max-w-[240px] truncate ${
                      threadMode === "reply"
                        ? "bg-violet-500/10 text-violet-300 border-violet-500/40"
                        : "border-zinc-700 text-zinc-500 hover:text-zinc-300 hover:border-zinc-600"
                    }`}
                  >
                    Reply · Re: {emailThread.subject ?? "(no subject)"}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => { setThreadMode("new"); setQuickSubject(q => q.replace(/^\s*((re|fwd?|fw)\s*:\s*)+/i, "").trim()) }}
                  title="Fresh email from ryan@ with your subject"
                  className={`text-xs px-3 py-1.5 rounded border transition-colors ${
                    threadMode === "new" || !emailThread
                      ? "bg-violet-500/10 text-violet-300 border-violet-500/40"
                      : "border-zinc-700 text-zinc-500 hover:text-zinc-300 hover:border-zinc-600"
                  }`}
                >
                  New thread
                </button>
                {!emailThread && <span className="text-[10px] text-zinc-600">they haven&apos;t emailed us yet · from ryan@</span>}
              </div>
            )}
            {channel === "email" && (
              <input
                type="text"
                value={quickSubject}
                onChange={e => setQuickSubject(e.target.value)}
                placeholder={threadMode === "new" || !emailThread ? "Subject (blank = Checking in)" : "Subject (blank = Re: their last email)"}
                className="w-full mb-1.5 bg-zinc-900 border border-zinc-800 rounded px-3 py-2 text-zinc-200 focus:outline-none focus:border-zinc-600"
                style={{ fontSize: "16px" }}
              />
            )}
            <textarea
              value={quickMessage}
              onChange={e => setQuickMessage(e.target.value)}
              rows={4}
              className="w-full bg-zinc-900 border border-zinc-800 rounded px-3 py-2 text-zinc-200 leading-relaxed resize-none focus:outline-none focus:border-zinc-600"
              placeholder={channel === "text" && contact.useCardLine
                ? `Type a message and tap Send — goes out from ${CARD_LINE_DISPLAY}.`
                : "Type a message and tap Send — fires immediately."}
              style={{ fontSize: "16px" }}
            />
            <div className="flex justify-end mt-1.5">
              <button
                onClick={handleQuickSend}
                disabled={!quickMessage.trim() || (channel === "email" ? !contact.email : !contact.phone)}
                className="flex items-center gap-1.5 text-xs text-emerald-400 hover:text-emerald-300 bg-emerald-500/10 border border-emerald-500/20 hover:border-emerald-500/40 px-3 py-1.5 rounded transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
              >
                {channel === "email" ? <Mail className="w-3.5 h-3.5" /> : <Send className="w-3.5 h-3.5" />}
                {channel === "email" ? "Send email" : "Send"}
              </button>
            </div>
          </div>

          {/* Live text thread */}
          <RelationshipThread phone={contact.phone} />

          {/* Interaction history */}
          <div>
            <p className="text-xs text-zinc-600 mb-2">
              Interaction history {history.length > 0 && <span className="text-zinc-700">· {history.length}</span>}
            </p>
            {loadingHistory ? (
              <div className="flex items-center gap-2 py-4 text-xs text-zinc-600">
                <Loader2 className="w-3.5 h-3.5 animate-spin" /> Loading history…
              </div>
            ) : history.length === 0 ? (
              <p className="text-xs text-zinc-600 italic py-2">No logged outreach yet — texts show in Messages above.</p>
            ) : (
              <div className="space-y-2">
                {history.map((h, idx) => (
                  <div key={idx} className="bg-zinc-900 border border-zinc-800 rounded px-3 py-2">
                    <div className="flex items-center gap-2 mb-1 flex-wrap">
                      <span className={`text-[10px] px-1.5 py-0.5 rounded border leading-none ${
                        h.action === "sent"
                          ? "bg-emerald-500/15 text-emerald-400 border-emerald-500/30"
                          : "bg-zinc-700/20 text-zinc-500 border-zinc-700/30"
                      }`}>
                        {h.action || "—"}
                      </span>
                      {h.modality && <span className="text-[10px] text-zinc-500">{h.modality}</span>}
                      {h.callStatus && (
                        <span className="text-[10px] text-zinc-500">
                          {h.callStatus === "completed"
                            ? `connected${h.callDurationSec ? ` · ${Math.floor(h.callDurationSec / 60)}:${String(h.callDurationSec % 60).padStart(2, "0")}` : ""}`
                            : h.callStatus === "dialing" ? "in progress" : h.callStatus}
                        </span>
                      )}
                      {h.replied && <span className="text-[10px] text-emerald-500">replied</span>}
                      <span className="text-[10px] text-zinc-600 ml-auto">{formatDateTime(h.timestamp)}</span>
                    </div>
                    {h.message && (
                      <p className="text-xs text-zinc-300 leading-relaxed whitespace-pre-wrap">{h.message}</p>
                    )}
                    {h.recordingUrl && (
                      // Recorded calls play right on the card (Ryan 2026-12-08), same proxy as the Leads tab.
                      <audio
                        controls
                        preload="none"
                        className="w-full h-8 mt-1.5"
                        src={`/api/leads/recording-proxy?url=${encodeURIComponent(h.recordingUrl)}`}
                      />
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
