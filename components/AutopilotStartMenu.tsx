"use client"

import { useEffect, useRef, useState, type ReactNode } from "react"
import { AUTOPILOT_START_MONTHS, autopilotStartDay, autopilotStartAt, autopilotDay } from "@/lib/autopilotSchedule"

// The Autopilot button with a start choice (Ryan 2026-12-10): Now, or wait
// 3 / 6 / 9 months before the first check-in. Used on the Follow Ups card
// and the lead card. The trigger looks like the old one-tap button; the
// choice opens under it.
export function AutopilotStartMenu({
  onPick,
  disabled,
  channel,
  align = "left",
  title,
  className,
  children,
}: {
  onPick: (startMonths: number) => void
  disabled?: boolean
  channel: "text" | "email"
  align?: "left" | "right"
  title?: string
  className: string
  children: ReactNode
}) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    if (!open) return
    let cleanup = () => {}
    // setTimeout(0): let the click that opened the menu finish first,
    // otherwise that same click closes it again.
    const t = setTimeout(() => {
      const onDown = (e: PointerEvent) => {
        if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
      }
      document.addEventListener("pointerdown", onDown)
      cleanup = () => document.removeEventListener("pointerdown", onDown)
    }, 0)
    return () => { clearTimeout(t); cleanup() }
  }, [open])

  const pick = (months: number) => {
    setOpen(false)
    onPick(months)
  }

  return (
    <div className="relative shrink-0" ref={ref}>
      <button type="button" onClick={() => setOpen((o) => !o)} disabled={disabled} title={title} className={className}>
        {children}
      </button>
      {open && (
        <div
          className={`absolute ${align === "right" ? "right-0" : "left-0"} top-full mt-1 z-30 w-60 rounded-md border border-zinc-700 bg-zinc-900 shadow-xl py-1 text-xs`}
        >
          <div className="px-3 py-1.5 text-[11px] uppercase tracking-wide text-zinc-500">First check-in {channel}</div>
          {AUTOPILOT_START_MONTHS.map((months) => (
            <button
              key={months}
              type="button"
              onClick={() => pick(months)}
              className="w-full flex items-center justify-between gap-2 px-3 py-2 hover:bg-zinc-800 text-left text-zinc-200"
            >
              <span>{months === 0 ? "Start now" : `Wait ${months} months`}</span>
              {months > 0 && <span className="text-zinc-500">{autopilotDay(autopilotStartAt(autopilotStartDay(months)))}</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
