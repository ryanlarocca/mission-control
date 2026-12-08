"use client"

import { useEffect, useState } from "react"
import Link from "next/link"
import { X } from "lucide-react"
import { cn } from "@/lib/utils"
import { handleSessionExpired } from "@/lib/session-expired"
import type { AutopilotReviewItem, AutopilotReviewPayload } from "@/app/api/autopilot/review/route"

// Autopilot review (Ryan 2026-12-08): tap the Autopilot label on Today → this
// sheet. What autopilot actually sent, to whom, whether the AI edited the
// approved wording (and what it changed), what bounced, who replied, and
// whose text it held. Read-only; a name opens the lead card.

const RANGES = [3, 7, 14, 30] as const
type Filter = "all" | "replied" | "edited" | "failed"

const fmtWhen = (iso: string) =>
  new Date(iso).toLocaleString("en-US", { timeZone: "America/Los_Angeles", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" })

const leadHref = (key: string | null) => (key ? `/leads?phone=${encodeURIComponent(key)}` : null)

const failedWord = (f: string) => (f === "landline" ? "Landline, didn't deliver" : f === "unreachable" ? "Number unreachable, didn't deliver" : `Didn't send: ${f}`)

export function AutopilotReviewSheet({ onClose }: { onClose: () => void }) {
  const [days, setDays] = useState<number>(7)
  const [filter, setFilter] = useState<Filter>("all")
  const [data, setData] = useState<AutopilotReviewPayload | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let live = true
    setData(null)
    setError(null)
    fetch(`/api/autopilot/review?days=${days}`, { cache: "no-store" })
      .then(async (res) => {
        if (handleSessionExpired(res)) return
        const j = await res.json().catch(() => null)
        if (!res.ok) throw new Error(j?.error || `HTTP ${res.status}`)
        if (live) setData(j as AutopilotReviewPayload)
      })
      .catch((e) => { if (live) setError(e instanceof Error ? e.message : String(e)) })
    return () => { live = false }
  }, [days])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose() }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [onClose])

  const items = (data?.items ?? []).filter((i) =>
    filter === "all" ? true : filter === "replied" ? i.replies.length > 0 : filter === "edited" ? !!i.edited : !!i.failed,
  )
  const c = data?.counts

  return (
    <div className="fixed inset-0 z-50 flex items-end md:items-center justify-center" role="dialog" aria-modal="true" aria-label="Autopilot review">
      <div className="absolute inset-0 bg-black/60" onClick={onClose} />
      <div
        className={cn(
          "relative w-full flex flex-col bg-signal-card border-signal-border text-signal-ink",
          "max-h-[92dvh] rounded-t-2xl border-t",
          "md:max-w-2xl md:max-h-[88vh] md:rounded-2xl md:border md:shadow-2xl",
        )}
      >
        <div className="md:hidden flex justify-center pt-2">
          <span className="w-9 h-[5px] rounded-full bg-signal-border" />
        </div>
        <div className="flex items-center justify-between pl-5 pr-2 pt-1 md:pt-3">
          <span className="text-[11px] uppercase tracking-[0.08em] font-semibold text-signal-muted">Autopilot · what it sent</span>
          <button type="button" onClick={onClose} aria-label="Close" className="p-2.5 rounded-md text-signal-muted hover:text-signal-ink hover:bg-signal-card2">
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="px-5 pb-3 space-y-2.5">
          <div className="flex flex-wrap gap-1.5">
            {RANGES.map((d) => (
              <button
                key={d}
                type="button"
                onClick={() => setDays(d)}
                className={cn(
                  "text-xs font-semibold px-2.5 py-1 rounded border",
                  days === d ? "text-signal-accent border-signal-accent/50 bg-signal-card2" : "text-signal-muted border-signal-border",
                )}
              >
                {d === 3 ? "3 days" : d === 7 ? "Week" : d === 14 ? "2 weeks" : "Month"}
              </button>
            ))}
          </div>
          {c && (
            <div className="flex flex-wrap gap-1.5">
              <Chip active={filter === "all"} onClick={() => setFilter("all")}>{c.sent} sent</Chip>
              <Chip active={filter === "replied"} onClick={() => setFilter("replied")} tone={c.replied ? "accent" : undefined}>{c.replied} replied</Chip>
              <Chip active={filter === "edited"} onClick={() => setFilter("edited")}>{c.edited} edited by AI</Chip>
              <Chip active={filter === "failed"} onClick={() => setFilter("failed")} tone={c.failed ? "warn" : undefined}>{c.failed} didn&apos;t deliver</Chip>
              {c.held > 0 && <span className="text-xs px-2.5 py-1 rounded border border-signal-border text-signal-muted">{c.held} held</span>}
            </div>
          )}
        </div>

        <div className="overflow-y-auto border-t border-signal-border">
          {error && <div className="px-5 py-4 text-sm text-signal-warn">Couldn&apos;t load: {error}</div>}
          {!data && !error && <div className="px-5 py-4 text-sm text-signal-muted">Loading…</div>}
          {data && items.length === 0 && (
            <div className="px-5 py-4 text-sm text-signal-muted">
              {filter === "all" ? `Nothing sent in the last ${data.days} days.` : "None in this range."}
            </div>
          )}
          {items.map((i) => <ItemRow key={i.id} i={i} />)}

          {data && filter === "all" && data.held.length > 0 && (
            <Section title="Held — the AI decided not to send">
              {data.held.map((h, n) => (
                <div key={n} className="px-5 py-3 border-t border-signal-border first:border-t-0 text-sm">
                  <PersonLine name={h.name} address={h.address} href={leadHref(h.key)} />
                  <div className="text-xs text-signal-muted mt-0.5">
                    Text #{h.touch ?? "?"} held{h.at ? ` · ${fmtWhen(h.at)}` : ""}
                    {h.stopped ? " · held twice in a row, so autopilot stopped" : ""}
                  </div>
                </div>
              ))}
            </Section>
          )}
          {data && filter === "all" && data.queueFailed.length > 0 && (
            <Section title="Drip texts that failed to send">
              {data.queueFailed.map((q) => (
                <div key={q.id} className="px-5 py-3 border-t border-signal-border first:border-t-0 text-sm">
                  <PersonLine name={q.name} address={null} href={leadHref(q.key)} />
                  <div className="text-xs text-signal-warn mt-0.5">{q.error || "Failed"} · {fmtWhen(q.at)}</div>
                  {q.text && <div className="text-xs text-signal-muted mt-1 whitespace-pre-wrap">{q.text}</div>}
                </div>
              ))}
            </Section>
          )}
        </div>
      </div>
    </div>
  )
}

function ItemRow({ i }: { i: AutopilotReviewItem }) {
  return (
    <div className="px-5 py-3.5 border-t border-signal-border first:border-t-0">
      <div className="flex items-start justify-between gap-3">
        <PersonLine name={i.name} address={i.address} href={leadHref(i.key)} />
        <span className="text-[11px] text-signal-muted whitespace-nowrap shrink-0 mt-0.5">{fmtWhen(i.at)}</span>
      </div>
      <div className="flex flex-wrap gap-1.5 mt-1 text-[11px] font-semibold">
        <span className="text-signal-muted">{i.channel === "email" ? "Email" : "Text"} #{i.touch ?? "?"} of 8{i.seasonal ? ` · ${i.seasonal}` : ""}</span>
        {i.failed && <span className="text-signal-warn">· {failedWord(i.failed)}</span>}
        {!i.failed && i.replies.length > 0 && <span className="text-signal-accent">· Replied</span>}
      </div>
      <div className={cn("mt-1.5 text-sm whitespace-pre-wrap leading-snug", i.failed && "text-signal-muted")}>{i.text}</div>
      {i.edited && <div className="mt-1.5 text-xs text-signal-muted"><span className="font-semibold">AI edit:</span> {i.edited}</div>}
      {i.replies.map((r, n) => (
        <div key={n} className="mt-2 pl-3 border-l-2 border-signal-accent/60">
          <div className="text-[11px] text-signal-muted">{r.kind === "call" || r.kind === "voicemail" ? (r.kind === "call" ? "Called" : "Voicemail") : "They replied"} · {fmtWhen(r.at)}</div>
          <div className="text-sm whitespace-pre-wrap leading-snug">{r.text}</div>
        </div>
      ))}
    </div>
  )
}

function PersonLine({ name, address, href }: { name: string | null; address: string | null; href: string | null }) {
  const body = (
    <>
      <div className="text-sm font-semibold truncate">{name || "Unknown name"}</div>
      {address && <div className="text-xs text-signal-muted truncate">{address}</div>}
    </>
  )
  return href ? <Link href={href} className="min-w-0 hover:underline">{body}</Link> : <div className="min-w-0">{body}</div>
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="border-t border-signal-border">
      <div className="px-5 pt-3 pb-1 text-[11px] uppercase tracking-[0.08em] font-semibold text-signal-muted">{title}</div>
      {children}
    </div>
  )
}

function Chip({ active, onClick, tone, children }: { active: boolean; onClick: () => void; tone?: "accent" | "warn"; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "text-xs font-semibold px-2.5 py-1 rounded border",
        active ? "bg-signal-card2 border-signal-ink/30" : "border-signal-border",
        tone === "accent" ? "text-signal-accent" : tone === "warn" ? "text-signal-warn" : active ? "text-signal-ink" : "text-signal-muted",
      )}
    >
      {children}
    </button>
  )
}
