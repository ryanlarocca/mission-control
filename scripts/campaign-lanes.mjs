// Lanes: the Relationships card decides who the agent email campaign may
// write to (Ryan 2026-12-06). Before this, the card and the campaign list
// were not connected: 104 do-not-contact cards and 19 let-go agents were
// still active on the cold list.
//
// One rule, checked at draft time AND again at send time:
//   no card                → cold  (the list-only pool; emailed by the burner)
//   card, ladder D         → cold  (agents and investors; any other type on D → none)
//   card, ladder C         → warm  (the warm sender; never the cold sequence)
//   card, ladder A or B    → none  (his calls and texts only)
//   card, ladder E         → none  (let go: no contact at all)
//   card, do_not_contact   → none  (asked to be removed)
//   card, not sorted       → none  (safe default until he sorts them)
//
// A campaign contact matches a card by its relationship_id link, else by
// email (primary or alternates), else by phone (last 10 digits).

export const LANES = ["cold", "warm", "none"]
const COLD_CATEGORIES = ["Agent", "Investor"]
/** An investor card on the cold lane gets INVESTOR_TOUCHES instead of the agent copy. */
export const isInvestorCard = (card) => String(card?.category ?? "").trim() === "Investor"

const lc = (s) => String(s ?? "").trim().toLowerCase()
export const last10 = (p) => {
  const d = String(p ?? "").replace(/\D/g, "").slice(-10)
  return d.length === 10 ? d : ""
}

/** The lane one card puts its person in. Pure. */
export function laneOfCard(card) {
  if (!card) return { lane: "cold", why: "no card" }
  if (card.status === "do_not_contact") return { lane: "none", why: "do not contact" }
  switch (card.ladder) {
    // Agents and investors on D get the cold email (investors their own
    // wording, 2026-12-10); any other type on D never gets it.
    case "D": return card.category && !COLD_CATEGORIES.includes(card.category) ? { lane: "none", why: `ladder D but ${card.category} (cold email is agents and investors only)` } : { lane: "cold", why: "ladder D" }
    case "C": return { lane: "warm", why: "ladder C (warm)" }
    case "A": case "B": return { lane: "none", why: `ladder ${card.ladder} (calls only)` }
    case "E": return { lane: "none", why: "let go" }
    default: return { lane: "none", why: "card not sorted" }
  }
}

/** Build the lookup from Relationships rows. Pure. A blocked card always wins a tie. */
export function buildLaneIndex(cards) {
  const byId = new Map()
  const byEmail = new Map()
  const byPhone = new Map()
  const rank = (c) => ({ none: 0, warm: 1, cold: 2 })[laneOfCard(c).lane]
  const put = (map, key, card) => {
    if (!key) return
    const prev = map.get(key)
    if (!prev || rank(card) < rank(prev)) map.set(key, card)
  }
  for (const c of cards ?? []) {
    byId.set(c.id, c)
    put(byEmail, lc(c.email), c)
    put(byPhone, last10(c.phone), c)
    for (const p of Array.isArray(c.alt_phones) ? c.alt_phones : []) put(byPhone, last10(p), c)
  }
  return { byId, byEmail, byPhone }
}

/** The card a campaign contact belongs to (or null). Pure. */
export function cardFor(contact, idx) {
  if (!contact || !idx) return null
  const linked = contact.relationship_id ? idx.byId.get(contact.relationship_id) : null
  // Every route is checked and the most restrictive card wins, so a stale
  // link can never out-vote a do-not-contact card on the same email or phone.
  const hits = [linked]
  for (const e of [contact.email, ...(Array.isArray(contact.alt_emails) ? contact.alt_emails : [])]) hits.push(idx.byEmail.get(lc(e)))
  for (const p of [contact.phone, ...(Array.isArray(contact.alt_phones) ? contact.alt_phones : [])]) hits.push(idx.byPhone.get(last10(p)))
  const rank = (c) => ({ none: 0, warm: 1, cold: 2 })[laneOfCard(c).lane]
  let best = null
  for (const h of hits) if (h && (!best || rank(h) < rank(best))) best = h
  return best
}

/** { lane, why, card } for a campaign contact. Pure. */
export function laneOf(contact, idx) {
  const card = cardFor(contact, idx)
  return { ...laneOfCard(card), card }
}

/** Fetch every Relationships card the lane rule needs. */
export async function fetchLaneIndex(sb) {
  const cards = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb
      .from("relationships")
      .select("id, name, email, phone, alt_phones, category, status, ladder")
      .order("id", { ascending: true })
      .range(from, from + 999)
    if (error) throw new Error(`lanes: relationships fetch: ${error.message}`)
    cards.push(...(data ?? []))
    if (!data || data.length < 1000) break
  }
  return buildLaneIndex(cards)
}
