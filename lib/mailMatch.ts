// Direct-mail tracking — normalizers + the lead ↔ mailed-record matcher.
//
// The same normalizers run in the list-build importer
// (scripts/import-mail-records.mjs imports this file) so the keys stored on
// mail_records and the keys computed from a caller's words agree exactly.
//
// Match order (Ryan 2026-10-08): site street (+ city when both sides have
// one) → mailing street → owner surname (+ city). Exactly one hit links the
// cluster; several hits are stored as candidates for the card picker; a
// manual link is never overwritten. The whole list is searched, including
// arm = 'none' rows, so an "in the list but not mailed" caller is visible.
// A/B piece children (2026-10-12) search their parent's list — see
// mailSearchCampaignId.
//
// Two lists (2026-12-03, briefs/BRIEF_MF_JAN27_LIST_AND_SCAN_PAGE_2026-12-03.md
// Task 1): only lists whose campaign has STARTED (campaigns.first_drop_date
// on or before today, Pacific) are ever searched by intake. A list loaded
// before its mailing is inert: never searched, never a candidate, never
// linked or credited here — only a manual pick on the card or a scanned
// letter code (auto_code) links to it. Among started lists the newest wins:
// a house on two lists links to the newer one (a mailed record outranks
// arm 'none'), and a person linked to an older list's record moves to the
// newer list's record when they next come in (moveToNewerList). Manual and
// rejected links are never touched.
import type { SupabaseClient } from "@supabase/supabase-js"
import { creditMailPerson, WEBSITE_LINE } from "./mailCredit"
import { isAnonymousCaller } from "./anonymous"
import { pacificDate } from "./pacificDate"
import { SUFFIX, UNIT_RE, NAME_SUFFIX, TRUST_WORDS, normText, normStreet, normCity, normSurname, normName, normApn, parseFreeAddress, DIRECTIONALS, normStreetDir, ownerNameTokens } from "./mailNorm"
export { normText, normStreet, normCity, normSurname, normName, normApn, parseFreeAddress, DIRECTIONALS, normStreetDir, ownerNameTokens } from "./mailNorm"

// auto_parcel (2026-11-09): the address is one of a multi-parcel owner's
// other houses (mail_records.parcels). rejected: Ryan unlinked the match on
// the card — never auto-link this person again.
// auto_code (2026-12-03): the owner scanned the QR code printed on their own letter.
export type MailMatchMethod = "auto_address" | "auto_mail_address" | "auto_surname" | "auto_soundalike" | "auto_parcel" | "auto_letter_name" | "auto_code" | "manual" | "rejected"

export const MAIL_RECORD_LITE_COLUMNS =
  "id, campaign_id, record_id, owner_name, site_address, site_city, site_zip, mail_address, mail_city, mail_zip, county, arm, batch, is_seed, piece, tenure_bucket, imp_tercile, any_signal, estate_language, family_transfer, out_of_state, multi_parcel_personal, prior_pieces"

export interface MailRecordLite {
  id: string
  campaign_id: string
  record_id: string
  owner_name: string | null
  site_address: string | null
  site_city: string | null
  site_zip: string | null
  mail_address: string | null
  mail_city: string | null
  mail_zip: string | null
  county: string | null
  arm: "A" | "B" | "C" | "none" | "seed"
  batch: number | null
  is_seed: boolean
  // Letters this owner got from the drops before the campaign (2026-10-24).
  prior_pieces?: number | null
  /** Creative mailed (NOO Q4 2026 A/B: A = bullets, B = prose); null when the list has no split. */
  piece: string | null
  tenure_bucket: string | null
  imp_tercile: string | null
  any_signal: boolean | null
  estate_language: boolean | null
  family_transfer: boolean | null
  out_of_state: boolean | null
  multi_parcel_personal: boolean | null
}

type MatchRow = MailRecordLite & { site_city_norm: string | null; mail_city_norm: string | null }

export interface MailMatchResult {
  record: MailRecordLite | null
  method: MailMatchMethod | null
  candidates: MailRecordLite[]
  /** Linked on street alone: the heard city disagreed with the list, so the card's city is wrong. */
  cityCorrected?: boolean
  /** Linked by sound (see soundAlikeMatch): the card's street — and maybe the surname — was misheard. */
  soundCorrected?: boolean
  /** `alert: false` only: the not-linked step (candidates + Telegram) waiting for releaseHeldMailMatch. */
  held?: HeldMailMatch
}

/** What autoLinkMailRecord would have written / announced for an unlinked lead, held back by `alert: false`. */
export interface HeldMailMatch {
  identity: ClusterIdentityLite
  /** The contact's other rows, as a PostgREST or-filter list. */
  ors: string[]
  candidates: MailRecordLite[]
  /** True when the "couldn't place" alert is due (first time for this contact). */
  tell: boolean
  alertLead: { name: string | null; caller_phone: string | null; email: string | null; property_address: string | null; source: string | null }
}

const CANDIDATE_CAP = 10
// Sound-alike near-misses offered on the card and in the Telegram alert.
const SOUND_CANDIDATE_CAP = 5

function cityFilter(rows: MatchRow[], city: string, side: "site" | "mail" | "either"): MatchRow[] {
  if (!city) return rows
  return rows.filter(r => {
    const s = r.site_city_norm ?? ""
    const m = r.mail_city_norm ?? ""
    if (side === "site") return !s || s === city
    if (side === "mail") return !m || m === city
    return (!s && !m) || s === city || m === city
  })
}

function strip(rows: MatchRow[]): MailRecordLite[] {
  return rows.map(({ site_city_norm: _s, mail_city_norm: _m, ...rest }) => rest)
}

// ── Sound-alike matching (2026-11-04) ──────────────────────────────────────
// Transcription mishears street names and surnames: a Jackie call heard
// "Bieber Dr" as "Viber Drive" and the owner's surname with an F for its V,
// matched nothing, and the card kept an address that doesn't exist.
// Every caller on a mailer line is answering a letter, so the mailed list is
// the lookup: same house number on that list, then the street that sounds
// like what was heard, with the owner's name as the second witness.

// Consonant classes that speech-to-text swaps (B/V/F/P, D/T, …). Vowels, H,
// W and Y carry no class.
const SOUND_CLASS: Record<string, string> = {
  B: "B", P: "B", F: "B", V: "B",
  C: "K", K: "K", Q: "K", G: "K", J: "K", X: "K",
  S: "S", Z: "S", D: "T", T: "T", M: "N", N: "N", L: "L", R: "R",
}

/** Consonant skeleton by sound class: BIEBER and VIBER are both "BBR". */
export function soundKey(word: unknown): string {
  let out = ""
  let prev = ""
  for (const ch of normText(word).replace(/[^A-Z]/g, "")) {
    const c = SOUND_CLASS[ch] ?? ""
    if (c && c !== prev) out += c
    prev = c
  }
  return out
}

// Edits between two words; two swapped letters ("Beiber") count as one.
function editDistance(a: string, b: string): number {
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, x) => [x, ...Array(b.length).fill(0)])
  for (let y = 1; y <= b.length; y++) d[0][y] = y
  for (let x = 1; x <= a.length; x++)
    for (let y = 1; y <= b.length; y++) {
      d[x][y] = Math.min(d[x - 1][y] + 1, d[x][y - 1] + 1, d[x - 1][y - 1] + (a[x - 1] === b[y - 1] ? 0 : 1))
      if (x > 1 && y > 1 && a[x - 1] === b[y - 2] && a[x - 2] === b[y - 1]) d[x][y] = Math.min(d[x][y], d[x - 2][y - 2] + 1)
    }
  return d[a.length][b.length]
}

/** How alike two words are: `spelling` by letters, `sound` also counting the consonant skeleton. Both 0–1. */
export function soundAlike(a: unknown, b: unknown): { spelling: number; sound: number } {
  const x = normText(a).replace(/\s+/g, "")
  const y = normText(b).replace(/\s+/g, "")
  if (!x || !y) return { spelling: 0, sound: 0 }
  if (x === y) return { spelling: 1, sound: 1 }
  // "24TH" vs "25TH" are different streets however close they look.
  if (/\d/.test(x) || /\d/.test(y)) return { spelling: 0, sound: 0 }
  const spelling = 1 - editDistance(x, y) / Math.max(x.length, y.length)
  const kx = soundKey(x)
  const ky = soundKey(y)
  const key = kx.length >= 2 && ky.length >= 2 ? 1 - editDistance(kx, ky) / Math.max(kx.length, ky.length) : 0
  return { spelling, sound: Math.max(spelling, key * 0.9) }
}

const STREET_SUFFIXES = new Set([...Object.values(SUFFIX), "WAY", "TRL", "EXPY", "SQ", "ALY", "PLZ", "XING", "LOOP", "ROW", "WALK"])
const LEADING_DIR = new Set(["N", "S", "E", "W", "NORTH", "SOUTH", "EAST", "WEST"])

/** "314 N CREEK DR" → { num: "314", name: "CREEK" }; multi-word names are joined. */
export function streetParts(streetNorm: string): { num: string; name: string } {
  const w = streetNorm.split(" ").filter(Boolean)
  const num = /^\d+[A-Z]?$/.test(w[0] ?? "") ? w.shift()! : ""
  if (w.length > 1 && LEADING_DIR.has(w[0])) w.shift()
  if (w.length > 1 && STREET_SUFFIXES.has(w[w.length - 1])) w.pop()
  return { num, name: w.join("") }
}

/** Best sound-alike between a heard name's words and the owner-name tokens. 0–1. */
function nameSupport(heardName: string | null, ownerName: string | null): number {
  const heard = normName(heardName).split(" ").filter(t => t.length >= 3)
  const owner = ownerNameTokens(ownerName)
  let best = 0
  for (const h of heard) for (const o of owner) best = Math.max(best, soundAlike(h, o).sound)
  return best
}

export interface SoundAlikeRow {
  site_street_norm: string | null
  site_city_norm: string | null
  owner_name: string | null
}

/**
 * Among the list's records at the heard house number, the one the caller
 * meant — or none. A wrong correction is worse than an unmatched card, so a
 * record qualifies only with two witnesses: the street sounds alike AND the
 * owner's name does, or the street is nearly the same spelling in the same
 * city. Exactly one qualifier wins; otherwise the near ones come back as
 * candidates for the card picker (closest first).
 */
export function soundAlikeMatch<T extends SoundAlikeRow>(
  heard: { street: string; city: string; name: string | null },
  rows: T[]
): { winner: T | null; near: T[] } {
  const h = streetParts(heard.street)
  if (!h.num || !h.name) return { winner: null, near: [] }
  const scored = rows
    .map(r => {
      const p = streetParts(r.site_street_norm ?? "")
      if (p.num !== h.num || !p.name) return null
      const st = soundAlike(h.name, p.name)
      const name = nameSupport(heard.name, r.owner_name)
      const cityOk = !heard.city || !r.site_city_norm || r.site_city_norm === heard.city
      const qualified = (st.sound >= 0.6 && name >= 0.75) || (st.spelling >= 0.75 && cityOk)
      const near = st.sound >= 0.5 || name >= 0.75
      return { r, qualified, near, score: st.sound + name * 0.5 + (cityOk ? 0.1 : 0) }
    })
    .filter((x): x is NonNullable<typeof x> => !!x && x.near)
    .sort((a, b) => b.score - a.score)
  const qualified = scored.filter(x => x.qualified)
  return { winner: qualified.length === 1 ? qualified[0].r : null, near: scored.map(x => x.r) }
}

/**
 * The surname as the list spells it, when the heard one only sounds like
 * it: ("Carol Fardell", "Carol Vardell & The … Trust") → "Carol
 * Vardell". Null when the surname already matches or nothing sounds alike —
 * a relative calling for the owner keeps their own name.
 */
export function soundAlikeName(heardName: string | null, ownerName: string | null): string | null {
  const words = String(heardName ?? "").trim().split(/\s+/).filter(Boolean)
  if (words.length < 2) return null
  const surname = normText(words[words.length - 1])
  if (surname.length < 3) return null
  const first = normText(words[0])
  const owner = ownerNameTokens(ownerName)
  if (owner.includes(surname)) return null
  let best: { token: string; sim: number } | null = null
  for (const o of owner) {
    if (o === first) continue
    const sim = soundAlike(surname, o).sound
    if (sim >= 0.75 && (!best || sim > best.sim)) best = { token: o, sim }
  }
  if (!best) return null
  const proper = best.token.charAt(0) + best.token.slice(1).toLowerCase()
  return [...words.slice(0, -1), proper].join(" ")
}

// ── The name the letter was addressed to (2026-11-20) ──────────────────────
// A co-owner or relative calls under their own name and says who the letter
// went to: "you keep sending this to Krishna Singh and Family Trust" (the
// list: "Kushma Singh & Singh Family Trust", 279 Chestnut St). The caller's
// surname found four unrelated Richardsons; the addressee's name is the
// house. Same two-witness spirit as soundAlikeMatch: one word of the heard
// name on the record exactly, every other word sounding alike.

export interface LetterNameRow {
  owner_name: string | null
  arm?: string | null
  piece?: string | null
}

/** The record the letter's addressee names, or none; near ones (best first) for the card picker. */
export function letterNameMatch<T extends LetterNameRow>(
  heardName: string,
  rows: T[],
  campaignPiece: string | null = null
): { winner: T | null; near: T[] } {
  const heard = ownerNameTokens(heardName).filter(t => t.length >= 3)
  if (heard.length < 2) return { winner: null, near: [] }
  const saidTrust = /\bTRUST\b/.test(normText(heardName))
  // The surname carries it (exact, or a near-certain mishearing); a first
  // name may be misheard but keeps its first letter — KRISHNA ~ KUSHMA,
  // never BOB ~ PHILIP or a Jon Richardson ~ Jon Erickson. A record that has
  // every word as said beats the sound-alikes (KUSHMA, not JASON).
  const surname = heard[heard.length - 1]
  const scored = rows
    .map(r => {
      const owner = ownerNameTokens(r.owner_name)
      const sur = Math.max(0, ...owner.map(o => soundAlike(surname, o).sound))
      if (sur < 0.75 || !owner.includes(surname) && sur < 0.9) return null
      const given = heard.slice(0, -1).map(h =>
        Math.max(0, ...owner.filter(o => o.charAt(0) === h.charAt(0)).map(o => soundAlike(h, o).sound)))
      if (given.some(s => s < 0.65)) return null
      const sims = [sur, ...given]
      if (isPieceMismatch(campaignPiece, r.piece)) return null
      const trustOk = !saidTrust || /\bTRUST\b/.test(normText(r.owner_name))
      return { r, trustOk, exact: sims.every(x => x === 1), mailed: r.arm != null && r.arm !== "none", score: sims.reduce((a, b) => a + b, 0) + (trustOk ? 0.2 : 0) }
    })
    .filter((x): x is NonNullable<typeof x> => !!x)
    .sort((a, b) => b.score - a.score)
  // A record that was actually mailed beats one that's only on the list.
  const pool = scored.some(x => x.mailed) ? scored.filter(x => x.mailed) : scored
  const fits = pool.filter(x => x.trustOk)
  const top = fits.some(x => x.exact) ? fits.filter(x => x.exact) : fits
  return { winner: top.length === 1 ? top[0].r : null, near: scored.map(x => x.r) }
}

/** Search one list for the letter's addressee: rows carrying any heard name word, then letterNameMatch. */
export async function suggestByLetterName(
  sb: SupabaseClient,
  input: { campaignId: string; letterName: string; campaignPiece: string | null }
): Promise<{ record: MailRecordLite | null; candidates: MailRecordLite[] }> {
  const words = ownerNameTokens(input.letterName).filter(t => t.length >= 3)
  if (words.length < 2) return { record: null, candidates: [] }
  const byId = new Map<string, MatchRow>()
  for (const w of words) {
    const { data } = await sb
      .from("mail_records")
      .select(MAIL_RECORD_LITE_COLUMNS)
      .eq("campaign_id", input.campaignId)
      .ilike("owner_name_norm", `%${w}%`)
      .limit(300)
    for (const r of (data ?? []) as unknown as MatchRow[]) byId.set(r.id, r)
  }
  const m = letterNameMatch(input.letterName, Array.from(byId.values()), input.campaignPiece)
  return { record: m.winner ? strip([m.winner])[0] : null, candidates: strip(m.near).slice(0, CANDIDATE_CAP) }
}

/**
 * Find the mailed record a caller is talking about. `campaignId` scopes the
 * search (null = every campaign with records). Never throws on "no match".
 */
export async function suggestMailRecord(
  sb: SupabaseClient,
  input: {
    campaignId: string | null
    propertyAddress: string | null
    name: string | null
    /**
     * With campaignId null: search only these lists (the started ones,
     * newest first — see startedLists). Undefined = every list (the card's
     * manual search). Exact matches only, as with a null campaignId; a house
     * found on several of these lists goes to the newest (pickHouseAcrossLists).
     */
    lists?: StartedList[]
  }
): Promise<MailMatchResult> {
  const cols = `${MAIL_RECORD_LITE_COLUMNS}, site_city_norm, mail_city_norm`
  const lists = input.campaignId ? undefined : input.lists
  if (lists && !lists.length) return { record: null, method: null, candidates: [] }
  const listIds = lists?.map(l => l.id)
  const rank = new Map((lists ?? []).map((l, i) => [l.id, i] as [string, number]))
  const scoped = <Q extends { eq: (c: string, v: string) => Q; in: (c: string, v: string[]) => Q }>(q: Q): Q =>
    input.campaignId ? q.eq("campaign_id", input.campaignId) : listIds ? q.in("campaign_id", listIds) : q
  const fetchBy = async (col: string, value: string): Promise<MatchRow[]> => {
    const { data } = await scoped(sb.from("mail_records").select(cols).eq(col, value).limit(50))
    return (data ?? []) as unknown as MatchRow[]
  }

  const addr = parseFreeAddress(input.propertyAddress)
  if (addr.hasNumber) {
    for (const [col, side, method] of [
      ["site_street_norm", "site", "auto_address"],
      ["mail_line_norm", "mail", "auto_mail_address"],
    ] as const) {
      const all = await fetchBy(col, addr.street)
      const rows = cityFilter(all, addr.city, side)
      if (rows.length === 1) return { record: strip(rows)[0], method, candidates: [] }
      if (rows.length > 1) {
        // The same house on two started lists: the newest list's letter.
        const pick = lists ? pickHouseAcrossLists(rows, rank) : null
        if (pick) return { record: strip([pick])[0], method, candidates: [] }
        return { record: null, method: null, candidates: strip(rows).slice(0, CANDIDATE_CAP) }
      }
      // Transcription mishears city names (2026-11-03: "Los Gatos" → "Las
      // Vegas"; we don't buy outside the Bay Area). Within one mailed list,
      // a street number + name that hits exactly one house is that house.
      if (side === "site" && input.campaignId && addr.city && all.length === 1) {
        return { record: strip(all)[0], method, candidates: [], cityCorrected: true }
      }
    }
  }

  // A multi-parcel owner's other houses live only in the `parcels` text
  // ("342-39-031 1257 Woodview Ter, Los Altos | …"); 1,567 mailed records
  // carry 2+ parcels (2026-11-09). Exact street (+ city) only.
  if (addr.hasNumber) {
    const parcelHit = await parcelMatch(sb, input.campaignId, addr, lists)
    if (parcelHit) return { record: parcelHit, method: "auto_parcel", candidates: [] }
  }

  // Nothing at that exact street: same house number on this list, then the
  // street that sounds like what was heard (soundAlikeMatch).
  let near: MatchRow[] = []
  const num = streetParts(addr.street).num
  if (addr.hasNumber && input.campaignId && num) {
    const { data } = await sb
      .from("mail_records")
      .select(`${cols}, site_street_norm`)
      .eq("campaign_id", input.campaignId)
      .like("site_street_norm", `${num} %`)
      .limit(200)
    const rows = (data ?? []) as unknown as (MatchRow & { site_street_norm: string | null })[]
    const m = soundAlikeMatch({ street: addr.street, city: addr.city, name: input.name }, rows)
    const lite = (r: MatchRow & { site_street_norm: string | null }): MatchRow => {
      const { site_street_norm: _n, ...rest } = r
      return rest
    }
    if (m.winner) return { record: strip([lite(m.winner)])[0], method: "auto_soundalike", candidates: [], soundCorrected: true }
    near = m.near.map(lite)
  }

  const surname = normSurname(input.name)

  // A street with no house number ("my property at Marlowe Court",
  // 2026-11-25): the mailed houses on that street. When the caller's surname
  // is one of an owner's names there, on either side of the "&", that house
  // is the house. Otherwise the street's houses are offered on the card.
  let onStreet: MatchRow[] = []
  const streetWords = addr.street.split(" ").filter(Boolean)
  if (!addr.hasNumber && streetWords.length && addr.street.length >= 4 && /[A-Z]/.test(addr.street)) {
    // "MARLOWE CT" ends the stored "1555 MARLOWE CT"; a bare "MARLOWE" sits in the middle.
    const patterns = streetWords.length >= 2 ? [`% ${addr.street}`] : [`% ${addr.street} %`, `% ${addr.street}`]
    const seen = new Set<string>()
    for (const pattern of patterns) {
      const { data } = await scoped(sb.from("mail_records").select(cols).like("site_street_norm", pattern).limit(50))
      for (const r of (data ?? []) as unknown as MatchRow[]) if (!seen.has(r.id)) { seen.add(r.id); onStreet.push(r) }
    }
    onStreet = cityFilter(onStreet, addr.city, "site")
    if (surname && surname.length >= 3) {
      const named = onStreet.filter(r => ownerNameTokens(r.owner_name).includes(surname))
      if (named.length === 1) return { record: strip(named)[0], method: "auto_surname", candidates: [] }
    }
  }

  if (surname && surname.length >= 3) {
    // owner_surname_norm holds the first owner's surname only. A letter to
    // "Ana Solis & Ricardo Avelar" files under SOLIS, so a caller named
    // Avelar was offered a different Avelar (2026-11-25): read every name
    // on the letter.
    const first = await fetchBy("owner_surname_norm", surname)
    const { data: more } = await scoped(sb.from("mail_records").select(`${cols}, owner_name_norm`).like("owner_name_norm", `% ${surname}%`).limit(50))
    const have = new Set(first.map(r => r.id))
    const others = ((more ?? []) as unknown as (MatchRow & { owner_name_norm?: string | null })[])
      .filter(r => !have.has(r.id) && ownerNameTokens(r.owner_name).includes(surname))
      .map(({ owner_name_norm: _n, ...rest }) => rest as MatchRow)
    const rows = cityFilter([...first, ...others], addr.city, "either")
    if (rows.length === 1 && addr.city) return { record: strip(rows)[0], method: "auto_surname", candidates: [] }
    if (rows.length >= 1) {
      const ids = new Set(rows.map(r => r.id))
      return { record: null, method: null, candidates: strip([...rows, ...onStreet.filter(r => !ids.has(r.id))]).slice(0, CANDIDATE_CAP) }
    }
  }
  return { record: null, method: null, candidates: strip(near.length ? near : onStreet).slice(0, SOUND_CANDIDATE_CAP) }
}

/** Split a `parcels` entry ("342-39-031 1257 Woodview Ter, Los Altos") into street / city. */
export function parseParcelEntry(entry: string): { street: string; city: string } | null {
  const t = entry.trim().replace(/^[0-9A-Z]+(?:-[0-9A-Z]+)+\s+/i, "")
  const p = parseFreeAddress(t)
  return p.hasNumber ? { street: p.street, city: p.city } : null
}

async function parcelMatch(
  sb: SupabaseClient,
  campaignId: string | null,
  addr: { street: string; city: string },
  lists?: StartedList[]
): Promise<MailRecordLite | null> {
  const { num } = streetParts(addr.street)
  const word = addr.street.split(" ").slice(1).filter(w => w.length >= 3 && !STREET_SUFFIXES.has(w)).sort((a, b) => b.length - a.length)[0]
  if (!num || !word) return null
  let q = sb.from("mail_records").select(`${MAIL_RECORD_LITE_COLUMNS}, parcels`).ilike("parcels", `%${num} %${word}%`).limit(50)
  if (campaignId) q = q.eq("campaign_id", campaignId)
  else if (lists) q = q.in("campaign_id", lists.map(l => l.id))
  const { data } = await q
  const hits = ((data ?? []) as (MailRecordLite & { parcels: string | null })[]).filter(r =>
    String(r.parcels ?? "").split("|").some(e => {
      const pe = parseParcelEntry(e)
      return !!pe && pe.street === addr.street && (!addr.city || !pe.city || pe.city === addr.city)
    }))
  if (hits.length !== 1) {
    // One owner's other building on two started lists: group by the letter's
    // owner + mailing address (the parcels text is the owner's, not a house).
    if (hits.length > 1 && !campaignId && lists) {
      const rank = new Map(lists.map((l, i) => [l.id, i] as [string, number]))
      const pick = pickAcrossLists(hits, rank, r => `${normName(r.owner_name)}|${normStreet(r.mail_address)}`)
      if (pick) { const { parcels: _p, ...rest } = pick; return rest }
    }
    return null
  }
  const { parcels: _p, ...rest } = hits[0]
  return rest
}

// ── Several lists (2026-12-03) ─────────────────────────────────────────────

export interface StartedList {
  /** The list's (parent) campaign id — mail_records.campaign_id. */
  id: string
  first_drop_date: string
}

/**
 * Lists whose mailing has started (first_drop_date on or before `today`,
 * Pacific), newest first. Top-level campaigns only: a list lives on its
 * parent. Empty on a query error — callers then search nothing rather than a
 * list that hasn't started.
 */
export async function startedLists(sb: SupabaseClient, today: string = pacificDate(new Date())): Promise<StartedList[]> {
  const { data, error } = await sb
    .from("campaigns")
    .select("id, first_drop_date")
    .is("parent_campaign_id", null)
    .not("first_drop_date", "is", null)
    .lte("first_drop_date", today)
    .order("first_drop_date", { ascending: false })
    .limit(20)
  if (error || !Array.isArray(data)) return []
  return (data as { id: string; first_drop_date: string | null }[])
    .filter((r): r is StartedList => !!r.first_drop_date && r.first_drop_date <= today)
    .sort((a, b) => b.first_drop_date.localeCompare(a.first_drop_date))
}

function isMailedLite(r: { arm?: string | null; is_seed?: boolean | null }): boolean {
  return !r.is_seed && (r.arm === "A" || r.arm === "B" || r.arm === "C")
}

/**
 * Several hits that may be the same thing on different lists. When they span
 * two or more lists and all share one `key`, the winner is a mailed record
 * over arm 'none' / a seed, then the newest list (lowest rank) — and only if
 * that list holds exactly one of them. Anything else (one list, two keys, an
 * unknown list) → null: the caller keeps today's "candidates" answer.
 */
export function pickAcrossLists<T extends { campaign_id: string; arm?: string | null; is_seed?: boolean | null }>(
  rows: T[],
  rank: Map<string, number>,
  key: (r: T) => string
): T | null {
  if (rows.length < 2) return null
  if (new Set(rows.map(r => r.campaign_id)).size < 2) return null
  if (rows.some(r => !rank.has(r.campaign_id))) return null
  if (new Set(rows.map(key)).size !== 1) return null
  const pool = rows.some(isMailedLite) ? rows.filter(isMailedLite) : rows
  const best = Math.min(...pool.map(r => rank.get(r.campaign_id) as number))
  const top = pool.filter(r => rank.get(r.campaign_id) === best)
  return top.length === 1 ? top[0] : null
}

/** The same house = the same site street + city on the letter. */
export function houseKey(r: { site_address?: string | null; site_city?: string | null }): string {
  return `${normStreet(r.site_address)}|${normCity(r.site_city)}`
}

export function pickHouseAcrossLists<T extends MailRecordLite>(rows: T[], rank: Map<string, number>): T | null {
  return pickAcrossLists(rows, rank, houseKey)
}

interface HouseRow extends MailRecordLite {
  parcel_number?: string | null
  site_street_norm?: string | null
  site_city_norm?: string | null
  parcels?: string | null
}

/**
 * Pure: the newer list's record for the house an older record names, in the
 * brief's order — parcel number, then street + city, then a newer letter
 * whose `parcels` (the owner's other buildings) carries this street + city.
 * Within a step a mailed record outranks arm 'none'; more than one left →
 * no move (never a guess). `via` says which step found it.
 */
export function findHouseOnList(
  old: Pick<HouseRow, "parcel_number" | "site_address" | "site_city">,
  rows: HouseRow[]
): { record: HouseRow; via: "parcel" | "street" | "parcels" } | null {
  const one = (hits: HouseRow[]): HouseRow | null => {
    const pool = hits.some(isMailedLite) ? hits.filter(isMailedLite) : hits
    return pool.length === 1 ? pool[0] : null
  }
  const apn = normApn(old.parcel_number)
  if (apn) {
    const hit = one(rows.filter(r => normApn(r.parcel_number) === apn))
    if (hit) return { record: hit, via: "parcel" }
  }
  const street = normStreet(old.site_address)
  const city = normCity(old.site_city)
  if (!street) return null
  const sameStreet = rows.filter(r => (r.site_street_norm ?? normStreet(r.site_address)) === street && (r.site_city_norm ?? normCity(r.site_city)) === city)
  const hit = one(sameStreet)
  if (hit) return { record: hit, via: "street" }
  if (sameStreet.length) return null
  const inParcels = rows.filter(r => String(r.parcels ?? "").split("|").some(e => {
    const pe = parseParcelEntry(e)
    return !!pe && pe.street === street && (!city || !pe.city || pe.city === city)
  }))
  const viaParcels = one(inParcels)
  return viaParcels ? { record: viaParcels, via: "parcels" } : null
}

/**
 * A person linked to an older list's record came in again after a newer
 * list containing their house started: the person-wide link moves to the
 * newer record (the credit step then gives the newer mailing the rows from
 * its start on; older rows keep theirs through credit_record_id). Manual /
 * rejected links never move; a record on a list that hasn't started (a manual
 * or scanned link) never moves. Returns the new record, or null.
 */
async function moveToNewerList(
  sb: SupabaseClient,
  lead: ClusterIdentityLite,
  current: { recordId: string; method: MailMatchMethod | null }
): Promise<MailRecordLite | null> {
  if (!current.method || current.method === "manual" || current.method === "rejected") return null
  const lists = await startedLists(sb)
  if (lists.length < 2) return null
  const { data: oldRaw } = await sb
    .from("mail_records")
    .select(`${MAIL_RECORD_LITE_COLUMNS}, parcel_number`)
    .eq("id", current.recordId)
    .maybeSingle()
  const old = oldRaw as (MailRecordLite & { parcel_number: string | null }) | null
  if (!old) return null
  const oldList = lists.find(l => l.id === old.campaign_id)
  if (!oldList) return null
  const newer = lists.filter(l => l.first_drop_date > oldList.first_drop_date)
  const street = normStreet(old.site_address)
  for (const list of newer) {
    const cols = `${MAIL_RECORD_LITE_COLUMNS}, parcel_number, site_street_norm, site_city_norm, parcels`
    const rows: HouseRow[] = []
    const apn = old.parcel_number?.trim()
    if (apn) {
      const { data } = await sb.from("mail_records").select(cols).eq("campaign_id", list.id).eq("parcel_number", apn).limit(20)
      rows.push(...((data ?? []) as unknown as HouseRow[]))
    }
    if (street) {
      const { data } = await sb.from("mail_records").select(cols).eq("campaign_id", list.id).eq("site_street_norm", street).limit(20)
      rows.push(...((data ?? []) as unknown as HouseRow[]).filter(r => !rows.some(x => x.id === r.id)))
      const { num } = streetParts(street)
      const word = street.split(" ").slice(1).filter(w => w.length >= 3 && !STREET_SUFFIXES.has(w)).sort((a, b) => b.length - a.length)[0]
      if (num && word) {
        const { data: p } = await sb.from("mail_records").select(cols).eq("campaign_id", list.id).ilike("parcels", `%${num} %${word}%`).limit(50)
        rows.push(...((p ?? []) as unknown as HouseRow[]).filter(r => !rows.some(x => x.id === r.id)))
      }
    }
    const hit = findHouseOnList(old, rows)
    if (!hit) continue
    await pinCreditToRecord(sb, lead, old)
    // A weak link stays weak (no credit until Ryan confirms); a strong one is
    // the same house found by its address.
    const strongOld = !(current.method === "auto_mail_address" || current.method === "auto_surname")
    const method: MailMatchMethod = !strongOld ? current.method : hit.via === "parcels" ? "auto_parcel" : "auto_address"
    const { parcel_number: _a, site_street_norm: _b, site_city_norm: _c, parcels: _d, ...rec } = hit.record
    await linkMailRecordToCluster(sb, lead, rec.id, method, null, rec.prior_pieces ?? null)
    console.log(`[mail-match] lead ${lead.id}: moved from record ${old.record_id} to the newer list's ${rec.record_id} (${hit.via})`)
    return rec
  }
  return null
}

/**
 * Before a person's link leaves a record for another list's: their rows
 * credited to that record's mailing family that don't yet name a record get
 * credit_record_id = it (rows credited between the 2026-12-03 migration and
 * this code's deploy), so the old list keeps them. Best-effort.
 */
export async function pinCreditToRecord(sb: SupabaseClient, lead: ClusterIdentityLite, record: { id: string; campaign_id: string }): Promise<void> {
  const { data: fam } = await sb.from("campaigns").select("id").or(`id.eq.${record.campaign_id},parent_campaign_id.eq.${record.campaign_id}`)
  const famIds = Array.isArray(fam) ? fam.map(c => (c as { id: string }).id) : []
  if (!famIds.length) return
  const { error } = await sb
    .from("leads")
    .update({ credit_record_id: record.id })
    .or(clusterOrs(lead, true).join(","))
    .in("campaign_id", famIds)
    .is("credit_record_id", null)
  if (error) console.warn(`[mail-match] pin to record ${record.id} failed for ${lead.id}: ${error.message}`)
}

function clusterOrs(lead: ClusterIdentityLite, withId = false): string[] {
  const ors: string[] = withId ? [`id.eq.${lead.id}`] : []
  if (lead.caller_phone && !isAnonymousCaller(lead.caller_phone)) ors.push(`caller_phone.eq.${lead.caller_phone}`)
  if (lead.gmail_thread_id) ors.push(`gmail_thread_id.eq.${lead.gmail_thread_id}`)
  if (lead.email) ors.push(`email.eq.${lead.email.toLowerCase()}`)
  return ors
}

export interface ClusterIdentityLite {
  id: string
  caller_phone: string | null
  email: string | null
  gmail_thread_id?: string | null
}


/** Write the link (or clear it) on every row that shares the lead's cluster key. Returns rows updated. */
export async function linkMailRecordToCluster(
  sb: SupabaseClient,
  lead: ClusterIdentityLite,
  recordId: string | null,
  method: MailMatchMethod | null,
  candidates: string[] | null = null,
  // The linked record's prior_pieces, when the caller has the record: the
  // lead's touch count = prior drops + the letter being answered.
  priorPieces: number | null = null
): Promise<number> {
  const ors: string[] = []
  if (lead.caller_phone && !isAnonymousCaller(lead.caller_phone)) ors.push(`caller_phone.eq.${lead.caller_phone}`)
  if (lead.gmail_thread_id) ors.push(`gmail_thread_id.eq.${lead.gmail_thread_id}`)
  if (lead.email) ors.push(`email.eq.${lead.email.toLowerCase()}`)
  const patch: Record<string, unknown> = {
    mail_record_id: recordId,
    mail_match_method: recordId ? method : method === "rejected" ? "rejected" : null,
    mail_match_candidates: recordId ? null : candidates && candidates.length ? candidates : null,
  }
  if (recordId && typeof priorPieces === "number") patch.mail_pieces_before = priorPieces + 1
  let q = sb.from("leads").update(patch).select("id")
  q = ors.length ? q.or(`id.eq.${lead.id},${ors.join(",")}`) : q.eq("id", lead.id)
  const { data, error } = await q
  if (error) throw new Error(`mail-record link failed: ${error.message}`)
  return (data ?? []).length
}

export interface CampaignScopeLite {
  id: string
  parent_campaign_id: string | null
  piece: string | null
}

/**
 * Which campaign's mail_records to search for a lead attributed to
 * `campaign`. A/B piece children (NOO Q4 2026 — A / — B) own no records: the
 * one list lives on the parent, so a child scopes to its parent. A parent
 * (or a campaign that is nobody's child) scopes to itself. Unknown campaign
 * → the lead's own campaign_id, as before.
 */
export function mailSearchCampaignId(campaign: CampaignScopeLite | null, leadCampaignId: string | null): string | null {
  if (!campaign) return leadCampaignId
  return campaign.parent_campaign_id ?? campaign.id
}

/**
 * True when the lead's campaign says one creative (the dialed line / emailed
 * alias) but the matched record was mailed the other. Null on either side =
 * nothing to compare (pre-split rows, lists without a piece split).
 */
export function isPieceMismatch(campaignPiece: string | null | undefined, recordPiece: string | null | undefined): boolean {
  if (!campaignPiece || !recordPiece) return false
  return campaignPiece.trim().toUpperCase() !== recordPiece.trim().toUpperCase()
}

/**
 * Lead-card chip text for a piece mismatch — "⚠ piece mismatch (record B,
 * line A)" — or null when the two agree / either side is unknown. "line" is
 * the campaign the lead is attributed to (the dialed line or emailed alias
 * decides the piece); "record" is the mailed record the cluster is linked to.
 */
export function pieceMismatchLabel(campaignPiece: string | null | undefined, recordPiece: string | null | undefined): string | null {
  if (!isPieceMismatch(campaignPiece, recordPiece)) return null
  return `⚠ piece mismatch (record ${String(recordPiece).trim().toUpperCase()}, line ${String(campaignPiece).trim().toUpperCase()})`
}

/**
 * Auto-suggest after triage or a manual edit fills name / property_address,
 * and at every intake. Best-effort: callers wrap it in try/catch. Skips
 * manual links, rejected links (Ryan unlinked it on the card) and already
 * linked clusters — and on every path ends with the mailer-credit step
 * (lib/mailCredit), so a link that landed on any row of the person credits
 * their inbound rows to the mailing.
 *
 * Search scope: the lead's campaign, or its parent when the campaign is an
 * A/B piece child (the records are on the parent). When the matched
 * record's `piece` disagrees with the child campaign's `piece`, the link is
 * kept as-is (the line/alias decides attribution; the record is the
 * cross-check) and a `[mail-match] piece mismatch` warning is logged.
 *
 * Other doors (2026-11-09 — the website number, the callback number, Legacy
 * DM, or a campaign whose list was never loaded such as MFM): every list is
 * searched with exact matches only. A sound-alike / wrong-city guess, a
 * mailing-address-only or surname-only hit becomes a candidate for Ryan's
 * pick on the card, never a link, and the card's address is never rewritten.
 * The address the card already carries is used when the new row has none,
 * so a known caller on an old line meets the newest list.
 */
export async function autoLinkMailRecord(
  sb: SupabaseClient,
  leadId: string,
  // `alert: false` — the opt-out path runs its own looser match right after
  // and must not announce a miss it is about to resolve: an unlinked result
  // comes back with `held` and nothing is written or sent until the caller
  // passes it to releaseHeldMailMatch (2026-11-24: "Couldn't place 1952 Big
  // Ben" went out seconds before the opt-out match placed it). `creditAlert: false`
  // — the caller's own alert already names the mailing (website form).
  // `letterName` — who the caller said the letter was addressed to, when
  // that isn't them (the call/text analyzer's letter_name).
  opts: { alert?: boolean; creditAlert?: boolean; letterName?: string | null } = {}
): Promise<MailMatchResult | null> {
  const result = await autoLinkInner(sb, leadId, opts)
  try {
    await creditMailPerson(sb, leadId, { alert: opts.creditAlert !== false && opts.alert !== false })
  } catch (e) {
    console.warn("[mail-credit] credit failed:", e instanceof Error ? e.message : String(e))
  }
  // The letter's scan-only card (lib/scanCard, 2026-12-06) takes this
  // person's phone / email, so it and this row are one card from now on.
  try {
    const { adoptScanCards } = await import("./scanCard")
    await adoptScanCards(sb, leadId)
  } catch (e) {
    console.warn("[scan-card] adopt failed:", e instanceof Error ? e.message : String(e))
  }
  return result
}

async function autoLinkInner(sb: SupabaseClient, leadId: string, opts: { alert?: boolean; letterName?: string | null }): Promise<MailMatchResult | null> {
  const { data: lead } = await sb
    .from("leads")
    .select("id, caller_phone, email, gmail_thread_id, name, property_address, campaign_id, mail_record_id, mail_match_method, mail_match_candidates, source, source_type, twilio_number, lead_type")
    .eq("id", leadId)
    .maybeSingle()
  if (!lead) return null
  if (lead.mail_record_id || lead.mail_match_method === "manual" || lead.mail_match_method === "rejected") return null
  // Any sibling already linked (manual or auto) → inherit instead of re-matching.
  // Runs before the name/address check so a fresh event row from a returning
  // caller picks up the cluster's link at intake, like source/status do.
  const ors: string[] = []
  if (lead.caller_phone && !isAnonymousCaller(String(lead.caller_phone))) ors.push(`caller_phone.eq.${lead.caller_phone}`)
  if (lead.gmail_thread_id) ors.push(`gmail_thread_id.eq.${lead.gmail_thread_id}`)
  if (lead.email) ors.push(`email.eq.${String(lead.email).toLowerCase()}`)
  if (ors.length) {
    const { data: sib } = await sb
      .from("leads")
      .select("mail_record_id, mail_match_method")
      .or(ors.join(","))
      .not("mail_record_id", "is", null)
      .limit(1)
    if (sib && sib.length) {
      await linkMailRecordToCluster(sb, lead, sib[0].mail_record_id, (sib[0].mail_match_method as MailMatchMethod) ?? "manual")
      // A newer list with their house has started since they were linked:
      // the person moves to the newer letter (2026-12-03).
      try {
        const moved = await moveToNewerList(sb, lead, { recordId: sib[0].mail_record_id, method: (sib[0].mail_match_method as MailMatchMethod) ?? null })
        if (moved) return { record: moved, method: null, candidates: [] }
      } catch (e) {
        console.warn("[mail-match] newer-list check failed:", e instanceof Error ? e.message : String(e))
      }
      // A returning caller's new row can mishear the street all over again;
      // same house number as the linked record = the same house.
      if (lead.property_address) {
        const { data: rec } = await sb.from("mail_records").select(MAIL_RECORD_LITE_COLUMNS).eq("id", sib[0].mail_record_id).maybeSingle()
        const record = rec as MailRecordLite | null
        const heardNum = streetParts(parseFreeAddress(lead.property_address).street).num
        if (record && heardNum && heardNum === streetParts(normStreet(record.site_address)).num) {
          await correctLeadFromRecord(sb, lead, ors, record, false)
        }
      }
      return null
    }
    // Ryan unlinked this person by hand: don't match them again.
    const { data: rejected } = await sb.from("leads").select("id").or(ors.join(",")).eq("mail_match_method", "rejected").limit(1)
    if (rejected && rejected.length) return null
  }
  // A returning caller's new row usually has no address yet — use the one
  // the card already carries (newest first).
  let address: string | null = lead.property_address
  if (!address && ors.length) {
    const { data: known } = await sb
      .from("leads")
      .select("property_address")
      .or(ors.join(","))
      .not("property_address", "is", null)
      .order("created_at", { ascending: false })
      .limit(1)
    address = (known?.[0]?.property_address as string | undefined) ?? null
  }
  const letterName = opts.letterName?.trim() || null
  if (!address && !lead.name && !letterName) return null
  let campaign: CampaignScopeLite | null = null
  if (lead.campaign_id) {
    const { data: c } = await sb
      .from("campaigns")
      .select("id, parent_campaign_id, piece")
      .eq("id", lead.campaign_id)
      .maybeSingle()
    campaign = (c as CampaignScopeLite | null) ?? null
  }
  const ownScope = mailSearchCampaignId(campaign, lead.campaign_id ?? null)
  // A campaign whose list was never loaded (MFM, older drops) can't place the
  // house: search the started lists instead, exact matches only. A list whose
  // mailing hasn't started is never searched (2026-12-03), not even from its
  // own campaign.
  let scope = ownScope
  if (ownScope) {
    const { data: any } = await sb.from("mail_records").select("id").eq("campaign_id", ownScope).limit(1)
    if (!any?.length) scope = null
  }
  const lists = await startedLists(sb)
  if (scope && !lists.some(l => l.id === scope)) scope = null
  const letterDoor = scope !== null
  let raw = await suggestMailRecord(sb, { campaignId: scope, propertyAddress: address, name: lead.name, lists: scope ? undefined : lists })
  // No house from the address: the name the letter went to, on the letter's
  // own list. A hit there is the house — it replaces the caller-surname
  // candidates, and the card gets the address when it has none.
  if (!raw.record && letterName && scope) {
    const byName = await suggestByLetterName(sb, { campaignId: scope, letterName, campaignPiece: campaign?.piece ?? null })
    if (byName.record) {
      await linkMailRecordToCluster(sb, lead, byName.record.id, "auto_letter_name", null, byName.record.prior_pieces ?? null)
      const site = mailRecordSiteLine(byName.record)
      if (site && !address) {
        const { error } = await sb.from("leads").update({ property_address: site }).eq("id", lead.id).is("property_address", null)
        if (error) console.error(`[mail-match] letter-name address write failed for ${lead.id}: ${error.message}`)
      }
      console.log(`[mail-match] lead ${lead.id}: letter addressed to "${letterName}" → ${byName.record.record_id} ${site ?? ""}`)
      return { record: byName.record, method: "auto_letter_name", candidates: [] }
    }
    if (byName.candidates.length) raw = { ...raw, candidates: byName.candidates }
  }
  const strongOpen = raw.method === "auto_address" || raw.method === "auto_parcel"
  if (raw.record && (letterDoor || strongOpen)) {
    if (isPieceMismatch(campaign?.piece, raw.record.piece)) {
      console.warn(
        `[mail-match] piece mismatch: lead ${lead.id} campaign ${campaign?.id} piece ${campaign?.piece} ` +
          `matched record ${raw.record.record_id} (${raw.record.id}) piece ${raw.record.piece} via ${raw.method}`
      )
    }
    await linkMailRecordToCluster(sb, lead, raw.record.id, raw.method, null, raw.record.prior_pieces ?? null)
    // The card shows the list's spelling of the house, not the transcript's
    // (Jackie heard "Conchatel" for Concerto Dr, 2026-11-08). An exact
    // site-address hit is the house whatever door they used; a city or
    // sound-alike correction only on the letter's own door. A match on the
    // owner's mailing address or surname says nothing about which house.
    if (raw.method === "auto_address" || (letterDoor && (raw.cityCorrected || raw.soundCorrected))) {
      await correctLeadFromRecord(sb, { ...lead, property_address: address }, ors, raw.record, !!raw.soundCorrected)
    }
    return raw
  }

  // Not linked. A weak hit on another door, or a guess against the lists,
  // becomes a candidate for the card's picker.
  const hasNumber = parseFreeAddress(address).hasNumber
  let candidates = raw.record ? [raw.record] : raw.candidates
  if (!letterDoor && !candidates.length && hasNumber && address) candidates = await guessAcrossLists(sb, address, lead.name, lists)
  const result: MailMatchResult = { record: null, method: null, candidates }

  // Ryan clears it up from Telegram (2026-11-04): a mailer caller on a letter
  // line, or a caller on the website number (2026-11-09), gave an address the
  // lists can't place. Once per contact: the candidates column doubles as the
  // "already told him" mark ([] when nothing came close). Website form rows
  // are left to the form's own alert.
  const unplaced = hasNumber && (
    (letterDoor && lead.source_type === "direct_mail" && !!lead.campaign_id) ||
    (lead.twilio_number === WEBSITE_LINE && lead.lead_type !== "form")
  )
  let told = lead.mail_match_candidates != null
  if (unplaced && !told && ors.length) {
    const { data: sib } = await sb.from("leads").select("id").or(ors.join(",")).not("mail_match_candidates", "is", null).limit(1)
    told = !!sib?.length
  }
  const held: HeldMailMatch = { identity: lead, ors, candidates, tell: unplaced && !told, alertLead: { ...lead, property_address: address } }
  if (opts.alert === false) return { ...result, held }
  await releaseHeldMailMatch(sb, held)
  return result
}

/**
 * The not-linked step: candidates onto the card's picker, and the "couldn't
 * place" alert once per contact (the candidates column doubles as the
 * "already told him" mark — [] when nothing came close).
 */
export async function releaseHeldMailMatch(sb: SupabaseClient, held: HeldMailMatch): Promise<void> {
  const { identity, ors, candidates, tell } = held
  const leadId = identity.id
  if (candidates.length) {
    await linkMailRecordToCluster(sb, identity, null, null, candidates.map(c => c.id))
  } else if (tell) {
    const q = sb.from("leads").update({ mail_match_candidates: [] })
    await (ors.length ? q.or(`id.eq.${leadId},${ors.join(",")}`) : q.eq("id", leadId))
  }
  if (tell) await alertUnplacedAddress(held.alertLead, candidates)
}

/**
 * The guesses (wrong city, sound-alike street, surname) need one list to
 * search. For a door that isn't a letter line, try each list whose mailing
 * has started, newest first; anything found is a candidate, never a link.
 */
async function guessAcrossLists(sb: SupabaseClient, address: string, name: string | null, lists: StartedList[]): Promise<MailRecordLite[]> {
  for (const l of lists.slice(0, 5)) {
    const r = await suggestMailRecord(sb, { campaignId: l.id, propertyAddress: address, name })
    if (r.record) return [r.record]
    if (r.candidates.length) return r.candidates
  }
  return []
}

/**
 * Telegram: a mailer caller's address isn't on the list as heard.
 * Best-effort. Posts straight to the lead-alert bot (same token + chat as
 * lib/leads sendTelegramAlert) instead of importing lib/leads: the Leads
 * tab imports this file, and even a dynamic import of lib/leads drags
 * googleapis into the browser bundle and fails the build.
 */
async function alertUnplacedAddress(
  lead: { name: string | null; caller_phone: string | null; email: string | null; property_address: string | null; source: string | null },
  candidates: MailRecordLite[]
): Promise<void> {
  try {
    const token = process.env.CAMPAIGN_BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN
    const chatId = process.env.TELEGRAM_CHAT_ID
    if (!token || !chatId) { console.warn("[mail-match] unplaced-address alert skipped: no Telegram bot token / chat id"); return }
    const esc = (v: unknown) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    const who = [lead.name, lead.caller_phone ?? lead.email].filter(Boolean).join(" — ") || "Unknown caller"
    const lines = [
      `📬 Couldn't place this address on the mailing list${lead.source ? ` — <b>${esc(lead.source)}</b>` : ""}`,
      `<b>${esc(who)}</b>`,
      `Heard: "${esc(lead.property_address)}"`,
      "",
    ]
    if (candidates.length) {
      lines.push("Closest on the list:")
      for (const c of candidates) lines.push(`• ${esc(mailRecordSiteLine(c) ?? "?")} — ${esc(c.owner_name ?? "owner unknown")}`)
      lines.push("", "Pick the right one with “Link mailed record” on the card.")
    } else {
      lines.push("Nothing close at that house number. Search for it with “Link mailed record” on the card.")
    }
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: lines.join("\n"), parse_mode: "HTML" }),
    })
    if (!res.ok) console.error(`[mail-match] unplaced-address alert failed ${res.status}: ${(await res.text()).slice(0, 200)}`)
  } catch (e) {
    console.warn("[mail-match] unplaced-address alert failed:", e instanceof Error ? e.message : String(e))
  }
}

/** "140 Johnson Ave, Los Gatos, CA 95030" from the mailed record. */
export function mailRecordSiteLine(r: Pick<MailRecordLite, "site_address" | "site_city" | "site_zip">): string | null {
  if (!r.site_address) return null
  if (!r.site_city && !r.site_zip) return r.site_address
  return [r.site_address, r.site_city, ["CA", r.site_zip].filter(Boolean).join(" ")].filter(Boolean).join(", ")
}

/**
 * The card heard it wrong: rewrite the lead's address (and the matching
 * property chip) from the mailed record. On a sound-alike match the street
 * itself was misheard, so the chip's notes keep what was heard, and a
 * surname that only sounds like the owner's is respelled on every row of
 * the contact that carries it. Best-effort.
 */
async function correctLeadFromRecord(
  sb: SupabaseClient,
  lead: { id: string; name: string | null; property_address: string | null },
  clusterOrs: string[],
  record: MailRecordLite,
  sound: boolean
): Promise<void> {
  const heard = lead.property_address
  const fixed = mailRecordSiteLine(record)
  if (!fixed || !heard || fixed === heard) return
  const fixedName = sound ? soundAlikeName(lead.name, record.owner_name) : null
  const note = sound
    ? `Heard as "${[fixedName ? lead.name : null, heard].filter(Boolean).join(", ")}"; corrected from the mailing list.`
    : null
  const { data } = await sb.from("leads").select("property_details").eq("id", lead.id).maybeSingle()
  const details = Array.isArray(data?.property_details) ? (data.property_details as Array<{ label?: string | null; notes?: string | null }>) : null
  const patch: Record<string, unknown> = { property_address: fixed }
  if (details?.some(d => d.label === heard)) {
    patch.property_details = details.map(d =>
      d.label === heard ? { ...d, label: fixed, notes: note ? [d.notes, note].filter(Boolean).join(" ") : d.notes } : d)
  } else if (note) {
    patch.property_details = [...(details ?? []), { label: fixed, notes: note }]
  }
  if (fixedName) patch.name = fixedName
  const { error } = await sb.from("leads").update(patch).eq("id", lead.id).eq("property_address", heard)
  if (error) { console.error(`[mail-match] correction failed for ${lead.id}: ${error.message}`); return }
  console.log(`[mail-match] lead ${lead.id}: heard "${heard}", mailed record ${record.record_id} says "${fixed}"${fixedName ? `; name "${lead.name}" → "${fixedName}"` : ""}`)
  if (fixedName && lead.name && clusterOrs.length) {
    const { error: nameErr } = await sb.from("leads").update({ name: fixedName }).or(clusterOrs.join(",")).eq("name", lead.name)
    if (nameErr) console.error(`[mail-match] name correction failed for ${lead.id}: ${nameErr.message}`)
  }
}

// Website form credit moved to lib/mailCredit (creditMailPerson, 2026-11-09):
// every door, every row of the person, mailed records only.

