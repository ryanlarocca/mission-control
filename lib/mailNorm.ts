// Pure address / name normalizers for direct mail (split out of lib/mailMatch
// 2026-11-30). No relative imports on purpose: scripts/dnc-mail-scrub.mjs
// loads this file straight through Node's type stripping, which can't resolve
// the extensionless imports in lib/mailMatch (the scrub crashed on start).
// lib/mailMatch re-exports everything here, so app code keeps importing it.

export const SUFFIX: Record<string, string> = {
  STREET: "ST", AVENUE: "AVE", DRIVE: "DR", ROAD: "RD", BOULEVARD: "BLVD", COURT: "CT",
  LANE: "LN", PLACE: "PL", CIRCLE: "CIR", TERRACE: "TER", PARKWAY: "PKWY", HIGHWAY: "HWY",
}
export const UNIT_RE = /\b(APT|UNIT|STE|SUITE|SPC|SPACE|BLDG|FL|FLOOR|NO)\b.*$/
export const NAME_SUFFIX = new Set(["JR", "SR", "II", "III", "IV"])
export const TRUST_WORDS = new Set(["TRUST", "TRUSTEE", "TRUSTEES", "TTEE", "TTEES", "REVOCABLE", "LIVING", "FAMILY", "THE", "OF", "ET", "AL", "ETAL"])

export function normText(s: unknown): string {
  return String(s ?? "")
    .toUpperCase()
    .replace(/[^\w\s#]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
}

/** Street line only: unit dropped, suffixes standardized. "231 Market Pl # 290" → "231 MARKET PL". */
export function normStreet(s: unknown): string {
  let t = normText(s).replace(/#\s*\S+/g, "")
  t = t.replace(UNIT_RE, "")
  return t
    .split(" ")
    .filter(Boolean)
    .map(w => SUFFIX[w] ?? w)
    .join(" ")
    .trim()
}

export function normCity(s: unknown): string {
  return normText(s)
}

/** Last meaningful token of a name: "Donald Teixeira, Trustee" → "TEIXEIRA". */
export function normSurname(s: unknown): string {
  const toks = normText(s)
    .split(" ")
    .filter(t => t && !NAME_SUFFIX.has(t) && !TRUST_WORDS.has(t))
  return toks.length ? toks[toks.length - 1] : ""
}

export function normName(s: unknown): string {
  return normText(s)
}

/**
 * Assessor parcel number key: uppercase, keep only [0-9A-Z].
 * "050-273-520" → "050273520", "058 702 030" → "058702030". Used by the
 * vendor v2 join (scripts/join-mail-records-v2.mjs) to match a re-pulled
 * county file back onto mail_records.parcel_number / parcels.
 */
export function normApn(s: unknown): string {
  return String(s ?? "").toUpperCase().replace(/[^0-9A-Z]/g, "")
}

/** Split a caller's free-text address: "860 24th Ave., Santa Cruz 95062" → street / city / zip. */
export function parseFreeAddress(addr: unknown): { street: string; city: string; zip: string; hasNumber: boolean } {
  const a = String(addr ?? "").trim()
  if (!a) return { street: "", city: "", zip: "", hasNumber: false }
  const zipM = a.match(/\b(\d{5})\b/)
  const zip = zipM ? zipM[1] : ""
  const parts = a.split(",").map(p => p.trim())
  let street = parts[0]
  let rest = parts.slice(1).join(" ")
  rest = rest.replace(/\b(CA|CALIFORNIA)\b/gi, "").replace(/\b\d{5}(-\d{4})?\b/g, "").replace(/\(.*?\)/g, "")
  let city = normCity(rest)
  if (!city && parts.length === 1) {
    const m = street
      .toUpperCase()
      .match(/^(\d+\s+.*?\b(?:ST|STREET|AVE|AVENUE|DR|DRIVE|RD|ROAD|BLVD|CT|COURT|LN|LANE|PL|PLACE|WAY|CIR|CIRCLE|TER|TERRACE))\.?\s+([A-Z ]+?)\s*$/)
    if (m) {
      street = m[1]
      city = normCity(m[2])
    }
  }
  const st = normStreet(street)
  return { street: st, city, zip, hasNumber: /^\d+\s+\S/.test(st) }
}

// ─── DNC mail scrub helpers (scripts/dnc-mail-scrub.mjs, 2026-11-03) ───────
// Append-only: the keys stored on mail_records (normStreet) are unchanged.
// The scrub compares raw addresses on both sides through normStreetDir, so
// "765 North Branciforte Avenue" and "765 N Branciforte Ave" agree.

const DIRECTION: Record<string, string> = {
  NORTH: "N", SOUTH: "S", EAST: "E", WEST: "W",
  NORTHEAST: "NE", NORTHWEST: "NW", SOUTHEAST: "SE", SOUTHWEST: "SW",
}
export const DIRECTIONALS = new Set(["N", "S", "E", "W", "NE", "NW", "SE", "SW"])
const SUFFIX_EXTRA: Record<string, string> = {
  AV: "AVE", TRAIL: "TRL", EXPRESSWAY: "EXPY", SQUARE: "SQ", ALLEY: "ALY", PLAZA: "PLZ",
  POINT: "PT", CROSSING: "XING", HEIGHTS: "HTS", MOUNT: "MT",
}

/** normStreet + directionals (NORTH → N) + a wider suffix map; parentheticals dropped. */
export function normStreetDir(s: unknown): string {
  const t = normStreet(String(s ?? "").replace(/\(.*?\)/g, " "))
  return t
    .split(" ")
    .filter(Boolean)
    .map(w => DIRECTION[w] ?? SUFFIX_EXTRA[w] ?? w)
    .join(" ")
}

const NAME_NOISE = new Set([
  "AND", "MR", "MRS", "MS", "MISS", "DR",
  "INC", "LLC", "LP", "LTD", "CO", "CORP", "CORPORATION", "COMPANY", "ESTATE", "DECEASED",
])

/** Owner-name tokens with trust words, suffixes, initials and entity noise stripped. */
export function ownerNameTokens(s: unknown): string[] {
  const out = new Set<string>()
  for (const t of normName(s).split(" ")) {
    if (t.length < 2 || /\d/.test(t) || t.includes("#")) continue
    if (TRUST_WORDS.has(t) || NAME_SUFFIX.has(t) || NAME_NOISE.has(t)) continue
    out.add(t)
  }
  return Array.from(out)
}
