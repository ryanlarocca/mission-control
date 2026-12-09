// Master owner list (2026-12-07). One current row per property from Dominic's 2026
// county pulls (since 2026-12-09 Santa Clara's numbered pieces of one APN are
// one property: property_key; the other pieces' addresses are in other_addresses) (table master_list, see supabase/migrations/2026-12-07_master_list.sql).
//
// Ryan's rule: the master changes at ONE moment — when the matcher ties a
// caller to a property (the mailed-record tag on the lead card). That write
// lives in the database (trigger master_list_tag_from_lead, migration
// 2026-12-07_master_list_lead_trigger.sql) so every path that links a record
// — auto match, manual pick, letter code, scripts — updates the master.
//
// The lead card reads the row back (GET /api/leads/[id]/master) so it shows
// everything the list knows: all owners, the mailing address with the unit,
// building facts, letters received.
import type { SupabaseClient } from "@supabase/supabase-js"

export const MASTER_CARD_COLUMNS =
  "id, source, list_date, parcel_key, parcel_number, county, owner_name, owner_name2, owner_type, " +
  "site_address, site_address_city, site_address_zip, full_mail_address, mail_address_city, mail_address_state, mail_address_zip, " +
  "owner_occupied, use_code_description, number_of_units, building_area, year_built, lot_area_sqft, bedrooms, bathrooms, " +
  "sale_date, sales_price, non_dollar_sale_date, seller1_first_name, seller1_last_name, " +
  "mailers_received, last_mailed, status, talked_to_on, lead_id, notes, property_key, other_addresses, previous_owner, previous_owner_date"

export interface MasterRow {
  id: string
  source: string
  list_date: string
  parcel_key: string
  parcel_number: string | null
  county: string | null
  owner_name: string | null
  owner_name2: string | null
  owner_type: string | null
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
  bedrooms: string | null
  bathrooms: string | null
  sale_date: string | null
  sales_price: string | null
  non_dollar_sale_date: string | null
  seller1_first_name: string | null
  seller1_last_name: string | null
  mailers_received: number
  last_mailed: string | null
  status: string | null
  talked_to_on: string | null
  lead_id: string | null
  notes: string | null
  property_key: string | null
  other_addresses: string[] | null
  previous_owner: string | null
  previous_owner_date: string | null
}

/** Same key the loader builds: "SANTA CLARA:419-42-023 02". */
export function masterParcelKey(county: string | null | undefined, parcel: string | null | undefined): string | null {
  const c = String(county ?? "").trim().toUpperCase()
  const p = String(parcel ?? "").trim().replace(/\s+/g, " ")
  return c && p ? `${c}:${p}` : null
}

/**
 * Master rows for a lead card: rows already linked to any of the person's
 * lead rows, plus the row of the mailed record they're tied to.
 */
export async function masterRowsForLead(sb: SupabaseClient, leadIds: string[], recordId: string | null): Promise<MasterRow[]> {
  const out = new Map<string, MasterRow>()
  if (leadIds.length) {
    const { data } = await sb.from("master_list").select(MASTER_CARD_COLUMNS).eq("is_current", true).in("lead_id", leadIds).limit(20)
    for (const r of (data ?? []) as unknown as MasterRow[]) out.set(r.id, r)
  }
  if (recordId) {
    const { data: rec } = await sb.from("mail_records").select("county, parcel_number").eq("id", recordId).maybeSingle()
    const key = rec ? masterParcelKey((rec as { county: string | null }).county, (rec as { parcel_number: string | null }).parcel_number) : null
    if (key) {
      // The letter may have gone to any piece of the property; show its current row.
      const { data: piece } = await sb.from("master_list").select("property_key").eq("parcel_key", key).limit(1).maybeSingle()
      const pk = (piece as { property_key: string | null } | null)?.property_key ?? key
      const { data } = await sb.from("master_list").select(MASTER_CARD_COLUMNS).eq("property_key", pk).eq("is_current", true).limit(1).maybeSingle()
      if (data) out.set((data as unknown as MasterRow).id, data as unknown as MasterRow)
    }
  }
  return Array.from(out.values())
}
