"use client"

import { useEffect, useState } from "react"

// Lead card: the person's row(s) on the master owner list (2026-12-07) —
// everything the county list knows, so nobody hunts for a mailing address
// again: all owners, the mailing address WITH the unit, building facts,
// letters received. Read-only; rows come from GET /api/leads/[id]/master.

interface MasterRow {
  id: string
  source: string
  owner_name: string | null
  owner_name2: string | null
  site_address: string | null
  site_address_city: string | null
  site_address_zip: string | null
  full_mail_address: string | null
  mail_address_city: string | null
  mail_address_state: string | null
  mail_address_zip: string | null
  owner_occupied: string | null
  use_code_description: string | null
  number_of_units: string | null
  building_area: string | null
  year_built: string | null
  lot_area_sqft: string | null
  sale_date: string | null
  sales_price: string | null
  non_dollar_sale_date: string | null
  mailers_received: number
  last_mailed: string | null
  status: string | null
  talked_to_on: string | null
  notes: string | null
  other_addresses?: string[] | null
  previous_owner?: string | null
  previous_owner_date?: string | null
}

const money = (v: string | null) => {
  const n = Number(String(v ?? "").replace(/[$,]/g, ""))
  return Number.isFinite(n) && n > 0 ? `$${n.toLocaleString()}` : null
}
// "4995 Jarvis Avenue" and "4995 Jarvis Ave" are the same address: compare
// case-, punctuation- and suffix-blind so the "also …" note only lists real
// other addresses (the stored list keeps every spelling for the matcher).
const ADDR_WORDS: Record<string, string> = {
  AVENUE: "AVE", AV: "AVE", STREET: "ST", DRIVE: "DR", ROAD: "RD", BOULEVARD: "BLVD", LANE: "LN", COURT: "CT",
  PLACE: "PL", CIRCLE: "CIR", TERRACE: "TER", PARKWAY: "PKWY", HIGHWAY: "HWY", ESTATES: "EST", ESTS: "EST",
  NORTH: "N", SOUTH: "S", EAST: "E", WEST: "W", APARTMENT: "UNIT", APT: "UNIT", SUITE: "UNIT", STE: "UNIT",
}
const addrKey = (a: string | null | undefined) =>
  String(a ?? "").toUpperCase().replace(/#/g, " UNIT ").replace(/[^A-Z0-9 ]/g, " ").split(/\s+/).filter(Boolean)
    .map(w => ADDR_WORDS[w] ?? w).join(" ")
const otherAddresses = (r: { site_address: string | null; other_addresses?: string[] | null }) => {
  const seen = new Set([addrKey(r.site_address)])
  return (r.other_addresses ?? []).filter(a => { const k = addrKey(a); if (!k || seen.has(k)) return false; seen.add(k); return true })
}
const num = (v: string | null) => {
  const n = Number(String(v ?? "").replace(/,/g, ""))
  return Number.isFinite(n) && n > 0 ? n.toLocaleString() : null
}

export default function MasterListSection({ leadId, refreshKey }: { leadId: string; refreshKey?: string | null }) {
  const [rows, setRows] = useState<MasterRow[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let cancelled = false
    setError(null)
    fetch(`/api/leads/${leadId}/master`, { cache: "no-store" })
      .then(r => r.json())
      .then(j => { if (!cancelled) { if (j.error) setError(j.error); else setRows(j.rows ?? []) } })
      .catch(e => { if (!cancelled) setError(String(e)) })
    return () => { cancelled = true }
  }, [leadId, refreshKey])

  if (error) return <div className="text-xs text-red-300">📇 Master list: {error}</div>
  if (!rows) return <div className="text-xs text-zinc-500">📇 Master list: loading…</div>
  if (!rows.length) return <div className="text-xs text-zinc-500">📇 Master list: not tied to a property on the list yet</div>

  return (
    <div className="space-y-1.5">
      {rows.map(r => {
        const facts = [
          r.use_code_description,
          num(r.number_of_units) && `${num(r.number_of_units)} units`,
          num(r.building_area) && `${num(r.building_area)} sq ft`,
          num(r.year_built) && `built ${r.year_built}`,
          num(r.lot_area_sqft) && `lot ${num(r.lot_area_sqft)} sq ft`,
        ].filter(Boolean).join(" · ")
        const sale = [
          r.sale_date && `sold ${r.sale_date}${money(r.sales_price) ? ` for ${money(r.sales_price)}` : ""}`,
          r.non_dollar_sale_date && `no-price transfer ${r.non_dollar_sale_date}`,
        ].filter(Boolean).join(" · ")
        const mail = [r.full_mail_address, [r.mail_address_city, r.mail_address_state, r.mail_address_zip].filter(Boolean).join(" ")].filter(Boolean).join(", ")
        return (
          <div key={r.id} className="rounded border border-zinc-800 bg-zinc-950/60 px-2.5 py-1.5 text-xs text-zinc-300 space-y-0.5">
            <div className="flex flex-wrap items-center gap-x-2">
              <span className="text-zinc-500">📇 Master list:</span>
              <span className="text-zinc-100 font-medium">{r.site_address}{r.site_address_city ? `, ${r.site_address_city}` : ""}</span>
              {otherAddresses(r).length ? <span className="text-[10px] text-zinc-500">also {otherAddresses(r).join(" · ")}</span> : null}
              {r.status && <span className="rounded border border-amber-900/60 bg-amber-950/30 px-1.5 text-[10px] text-amber-200">{r.status}</span>}
              {r.source.startsWith("added-by-us") && <span className="text-[10px] text-zinc-500">added by us</span>}
            </div>
            <div><span className="text-zinc-500">Owners:</span> {Array.from(new Set([r.owner_name, r.owner_name2].map(n => n?.trim()).filter(Boolean))).join(" · ") || "—"}{r.owner_occupied === "Y" ? " (lives there)" : ""}</div>
            <div><span className="text-zinc-500">Mails to:</span> <span className="text-zinc-100">{mail || "—"}</span></div>
            {facts && <div className="text-zinc-400">{facts}</div>}
            {sale && <div className="text-zinc-400">{sale}</div>}
            {r.previous_owner && <div className="text-zinc-400"><span className="text-zinc-500">Previous owner:</span> {r.previous_owner}{r.previous_owner_date ? ` (until ${r.previous_owner_date})` : ""}</div>}
            <div className="text-zinc-400">
              Letters received: {r.mailers_received}{r.last_mailed ? ` · last: ${r.last_mailed}` : ""}
              {r.talked_to_on ? ` · talked to ${r.talked_to_on}` : ""}
            </div>
            {r.notes && <div className="text-zinc-500">{r.notes}</div>}
          </div>
        )
      })}
    </div>
  )
}
